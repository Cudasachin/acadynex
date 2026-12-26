const pool = require('../config/database');
const path = require('path');
const fs = require('fs').promises;
const { isPrivileged, tenantIdOf, tenantClause, assertSameTenant, canAccessBatch } = require('../middleware/scope');

// Get all study materials for a batch
exports.getBatchStudyMaterials = async (req, res) => {
  try {
    const { batchId } = req.params;
    const { type, before_class, after_class } = req.query;

    // Block students whose batch is on hold OR deactivated (bypass for demo batches)
    if (req.user.role === 'student') {
      const lockCheck = await pool.query(
        `SELECT bs.access_status, bs.status, b.is_demo_batch 
         FROM batch_students bs
         JOIN batches b ON bs.batch_id = b.id
         WHERE bs.batch_id = $1 AND bs.student_id = $2 AND bs.tenant_id = $3 AND b.tenant_id = $3`,
        [batchId, req.user.id, tenantIdOf(req.user)]
      );
      // Not enrolled at all
      if (lockCheck.rows.length === 0) {
        return res.status(403).json({ error: 'You are not enrolled in this batch.', code: 'NOT_ENROLLED' });
      }
      
      const { status, access_status, is_demo_batch } = lockCheck.rows[0];

      // Deactivated or dropped
      if (status === 'deactivated' || status === 'dropped') {
        return res.status(403).json({ error: 'You are restricted from this batch. Please Contact Us for Help.', code: 'ACCESS_RESTRICTED' });
      }
      // Batch on hold due to insufficient credits (bypass if demo batch)
      if (status === 'active' && access_status === 'locked' && !is_demo_batch) {
        return res.status(403).json({ error: 'Batch on hold. Please make a payment to access study materials.', code: 'ACCESS_LOCKED' });
      }
    }

    // Teachers and channel partners are not implicitly allowed into every
    // batch's library; membership is the same rule the rest of the product uses.
    if (!(await canAccessBatch(req.user, batchId))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    const params = [batchId, req.user.id];
    // `batchId` is a global serial, so it proves nothing about which institute
    // owns the batch — the predicate is what stops a second institute's
    // handouts being listed to the first.
    const t = tenantClause(req, 'sm', params);
    if (!t) return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    
    let query = `
      SELECT sm.*, u.name as author_name, u.avatar as author_avatar,
      b.name as batch_name,
      (SELECT COUNT(*) FROM study_material_access WHERE material_id = sm.id AND user_id = $2) as access_count,
      (SELECT accessed_at FROM study_material_access WHERE material_id = sm.id AND user_id = $2 ORDER BY accessed_at DESC LIMIT 1) as last_accessed
      FROM study_materials sm
      LEFT JOIN users u ON sm.author_id = u.id
      LEFT JOIN batches b ON sm.batch_id = b.id
      WHERE sm.batch_id = $1 AND sm.is_published = true AND ${t}
    `;
    
    if (type) {
      params.push(type);
      query += ` AND sm.type = $${params.length}`;
    }
    
    if (before_class === 'true') {
      query += ` AND sm.available_before_class = true`;
    }
    
    if (after_class === 'true') {
      query += ` AND sm.available_after_class = true`;
    }
    
    query += ' ORDER BY sm.created_at DESC';
    
    const result = await pool.query(query, params);
    res.json({ materials: result.rows });
  } catch (error) {
    console.error('Get study materials error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get single study material
exports.getStudyMaterial = async (req, res) => {
  try {
    const { id } = req.params;
    
    const result = await pool.query(
      `SELECT sm.*, u.name as author_name, u.avatar as author_avatar,
      b.name as batch_name, c.title as course_title
      FROM study_materials sm
      LEFT JOIN users u ON sm.author_id = u.id
      LEFT JOIN batches b ON sm.batch_id = b.id
      LEFT JOIN courses c ON b.course_id = c.id
      WHERE sm.id = $1 AND sm.tenant_id = $2`,
      [id, tenantIdOf(req.user)]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Study material not found' });
    }

    // A material attached to a batch is only readable by people in that batch —
    // same rule as the batch listing above, and the only thing standing between
    // this endpoint and "any authenticated account enumerates every handout".
    const material = result.rows[0];
    if (material.batch_id && !(await canAccessBatch(req.user, material.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    
    // Record access
    await pool.query(
      `INSERT INTO study_material_access (material_id, user_id, batch_id, accessed_at, tenant_id)
      VALUES ($1, $2, $3, CURRENT_TIMESTAMP, $4)
      ON CONFLICT (material_id, user_id, batch_id) 
      DO UPDATE SET last_accessed = CURRENT_TIMESTAMP, access_count = study_material_access.access_count + 1`,
      [id, req.user.id, material.batch_id, tenantIdOf(req.user)]
    );
    
    res.json({ material: result.rows[0] });
  } catch (error) {
    console.error('Get study material error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Create study material (teacher/admin only)
exports.createStudyMaterial = async (req, res) => {
  try {
    const {
      batch_id,
      title,
      description,
      type,
      file_url,
      file_name,
      file_type,
      file_size,
      external_url,
      thumbnail_url,
      available_before_class,
      available_after_class,
      tags
    } = req.body;
    
    // Verify user is teacher or admin of the batch. `admin` alone was not a
    // tenancy proof — canAccessBatch() covers both axes: staff must own the
    // batch's tenant, teachers must be assigned to the batch.
    if (batch_id && !(await canAccessBatch(req.user, batch_id))) {
      return res.status(403).json({ error: 'You are not assigned to this batch', code: 'OUT_OF_SCOPE' });
    }
    const tenant = tenantIdOf(req.user);
    
    // Handle uploaded file from multer
    let resolvedFileUrl = file_url || null;
    let resolvedFileName = file_name || null;
    let resolvedFileType = file_type || null;
    let resolvedFileSize = file_size || null;

    if (req.file) {
      resolvedFileUrl = `/uploads/${req.file.filename}`;
      resolvedFileName = req.file.originalname;
      resolvedFileType = req.file.originalname.split('.').pop().toLowerCase();
      resolvedFileSize = req.file.size;
    }

    // Validate file type if provided
    const allowedTypes = ['pdf', 'ppt', 'pptx', 'doc', 'docx', 'xls', 'xlsx', 'jpg', 'jpeg', 'png', 'gif', 'mp4', 'mp3', 'zip'];
    if (resolvedFileType && !allowedTypes.includes(resolvedFileType.toLowerCase())) {
      return res.status(400).json({ error: 'File type not allowed' });
    }
    
    // tenant_id is written explicitly: the column defaults to 1, so an implicit
    // insert would file every other institute's handout under the first one.
    const result = await pool.query(
      `INSERT INTO study_materials (
        batch_id, title, description, type, file_url, file_name, file_type, file_size,
        external_url, thumbnail_url, available_before_class, available_after_class,
        author_id, tags, tenant_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
      RETURNING *`,
      [
        batch_id, title, description, type || 'other', resolvedFileUrl, resolvedFileName,
        resolvedFileType, resolvedFileSize, external_url, thumbnail_url,
        available_before_class !== false, available_after_class !== false,
        req.user.id, tags || [], tenant
      ]
    );
    
    // In-app + automatic email for the whole cohort, one insert and one
    // outbox fan-out (utils/notifications -> activityEmail).
    const { notifyBatchStudents } = require('../utils/notifications');
    await notifyBatchStudents(batch_id, {
      title: 'New Study Material',
      message: `${req.user.name} shared "${title}" in your batch`,
      type: 'study_material',
      referenceId: result.rows[0].id,
      referenceType: 'study_material',
      tenantId: tenant,
    });

    res.status(201).json({ material: result.rows[0] });
  } catch (error) {
    console.error('Create study material error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Update study material (teacher/admin only)
exports.updateStudyMaterial = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      title,
      description,
      available_before_class,
      available_after_class,
      is_published,
      tags
    } = req.body;
    
    // Verify user is author or admin — and that the row is in the caller's
    // institute. `author_id` is a global user serial, so the author test alone
    // let another institute's admin rewrite a handout they never created.
    const materialCheck = await pool.query(
      'SELECT author_id, tenant_id FROM study_materials WHERE id = $1',
      [id]
    );
    
    if (materialCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Study material not found' });
    }
    
    const guard = assertSameTenant(req, materialCheck.rows[0]);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });

    if (materialCheck.rows[0].author_id !== req.user.id && !isPrivileged(req.user)) {
      return res.status(403).json({ error: 'You are not the author of this material' });
    }
    
    const result = await pool.query(
      `UPDATE study_materials SET
      title = COALESCE($1, title),
      description = COALESCE($2, description),
      available_before_class = COALESCE($3, available_before_class),
      available_after_class = COALESCE($4, available_after_class),
      is_published = COALESCE($5, is_published),
      tags = COALESCE($6, tags),
      updated_at = CURRENT_TIMESTAMP
      WHERE id = $7 AND tenant_id = $8
      RETURNING *`,
      [
        title, description, available_before_class, available_after_class,
        is_published, tags, id, tenantIdOf(req.user)
      ]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Study material not found' });
    }
    
    res.json({ material: result.rows[0] });
  } catch (error) {
    console.error('Update study material error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Delete study material (teacher/admin only)
exports.deleteStudyMaterial = async (req, res) => {
  try {
    const { id } = req.params;
    
    // Verify user is author or admin
    const materialCheck = await pool.query(
      'SELECT author_id, file_url, tenant_id FROM study_materials WHERE id = $1',
      [id]
    );
    
    if (materialCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Study material not found' });
    }

    const guard = assertSameTenant(req, materialCheck.rows[0]);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    
    if (materialCheck.rows[0].author_id !== req.user.id && !isPrivileged(req.user)) {
      return res.status(403).json({ error: 'You are not the author of this material' });
    }
    
    // Delete file from storage if it exists. file_url is written by the upload
    // path, but clamp the resolved path to the uploads directory anyway: a row
    // whose value was edited (or a future caller that trusts input) must not be
    // able to unlink an arbitrary file through `../` segments.
    const fileUrl = materialCheck.rows[0].file_url;
    if (fileUrl && fileUrl.startsWith('/uploads/')) {
      try {
        const uploadsDir = path.resolve(__dirname, '..', '..', 'uploads');
        const filePath = path.resolve(__dirname, '..', '..', fileUrl);
        if (filePath !== uploadsDir && filePath.startsWith(uploadsDir + path.sep)) {
          await fs.unlink(filePath);
        } else {
          console.warn('[SECURITY] Refused to unlink study material outside uploads:', fileUrl);
        }
      } catch (fileError) {
        console.warn('Could not delete file:', fileError.message);
      }
    }
    
    await pool.query('DELETE FROM study_materials WHERE id = $1 AND tenant_id = $2',
      [id, tenantIdOf(req.user)]);
    
    res.json({ message: 'Study material deleted successfully' });
  } catch (error) {
    console.error('Delete study material error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get study material statistics
exports.getStudyMaterialStatistics = async (req, res) => {
  try {
    const { id } = req.params;
    const tenant = tenantIdOf(req.user);

    // Statistics are an ownership read on one material: resolve it first, refuse
    // anything outside the caller's institute, then keep every count inside that
    // same tenant so a shared user id cannot import another institute's numbers.
    const ownerRes = await pool.query(
      'SELECT id, batch_id, tenant_id FROM study_materials WHERE id = $1',
      [id]
    );
    if (ownerRes.rows.length === 0) {
      return res.status(404).json({ error: 'Study material not found' });
    }
    const guard = assertSameTenant(req, ownerRes.rows[0]);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    
    const stats = await pool.query(
      `SELECT 
        COUNT(DISTINCT sma.user_id) as total_students_accessed,
        COUNT(*) as total_accesses,
        AVG(sma.access_count) as avg_access_per_student,
        MIN(sma.accessed_at) as first_access,
        MAX(sma.last_accessed) as last_access
      FROM study_material_access sma
      WHERE sma.material_id = $1 AND sma.tenant_id = $2`,
      [id, tenant]
    );
    
    const batchStats = await pool.query(
      `SELECT 
        COUNT(DISTINCT bs.student_id) as total_batch_students,
        COUNT(DISTINCT sma.user_id) * 100.0 / NULLIF(COUNT(DISTINCT bs.student_id), 0) as access_percentage
      FROM batch_students bs
      LEFT JOIN study_material_access sma
        ON bs.student_id = sma.user_id AND sma.material_id = $1 AND sma.tenant_id = bs.tenant_id
      WHERE bs.batch_id = $3 AND bs.status = $2 AND bs.tenant_id = $4`,
      [id, 'active', ownerRes.rows[0].batch_id, tenant]
    );
    
    res.json({ 
      statistics: stats.rows[0],
      batchStatistics: batchStats.rows[0]
    });
  } catch (error) {
    console.error('Get study material statistics error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get study material types
exports.getStudyMaterialTypes = async (req, res) => {
  try {
    const types = [
      { id: 'pdf', name: 'PDF Document', icon: '📄', description: 'PDF files for reading' },
      { id: 'ppt', name: 'PowerPoint', icon: '📊', description: 'Presentation slides' },
      { id: 'video', name: 'Video', icon: '🎥', description: 'Video lessons' },
      { id: 'audio', name: 'Audio', icon: '🎵', description: 'Audio recordings' },
      { id: 'image', name: 'Image', icon: '🖼️', description: 'Images and diagrams' },
      { id: 'link', name: 'External Link', icon: '🔗', description: 'Web links and resources' },
      { id: 'document', name: 'Document', icon: '📝', description: 'Word documents' },
      { id: 'spreadsheet', name: 'Spreadsheet', icon: '📈', description: 'Excel sheets' },
      { id: 'zip', name: 'Archive', icon: '📦', description: 'ZIP files containing multiple resources' },
      { id: 'other', name: 'Other', icon: '📎', description: 'Other file types' }
    ];
    
    res.json({ types });
  } catch (error) {
    console.error('Get study material types error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Record study material download
exports.recordDownload = async (req, res) => {
  try {
    const { id } = req.params;
    
    // Tenant-pinned so a caller cannot inflate another institute's download
    // counter (which feeds the storage / engagement metering in 014).
    const result = await pool.query(
      `UPDATE study_materials
          SET download_count = COALESCE(download_count, 0) + 1
        WHERE id = $1 AND tenant_id = $2
        RETURNING id`,
      [id, tenantIdOf(req.user)]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Study material not found' });
    }
    
    res.json({ message: 'Download recorded' });
  } catch (error) {
    console.error('Record download error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};