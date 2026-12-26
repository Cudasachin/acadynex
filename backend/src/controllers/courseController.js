const pool = require('../config/database');
const cache = require('../utils/cache');
const { tenantIdOf } = require('../middleware/scope');

// Get all courses (public - for landing page, only published)
exports.getPublicCourses = async (req, res) => {
  try {
    const { level, language, search } = req.query;

    // An anonymous landing page has no tenant of its own yet (no subdomain →
    // tenant resolver), so it serves the deployment default instead of every
    // institute's catalogue merged together.
    const tenant = tenantIdOf(req.user);

    // Cache only unfiltered requests — filtered results vary too much
    const isUnfiltered = !level && !language && !search;
    const cacheKey = 'courses:public';

    if (isUnfiltered) {
      const hit = cache.getFor(tenant, cacheKey);
      if (hit) return res.json(hit);
    }

    let query = `
      SELECT c.*, u.name as instructor_name,
      (SELECT COUNT(*) FROM enrollments WHERE course_id = c.id AND tenant_id = c.tenant_id) as enrolled_count
      FROM courses c
      LEFT JOIN users u ON c.instructor_id = u.id
      WHERE c.is_published = true AND (c.status IS NULL OR c.status = 'published')
    `;
    const params = [];

    params.push(tenant);
    query += ` AND c.tenant_id = $${params.length}`;

    if (level) {
      params.push(level);
      query += ` AND c.level = $${params.length}`;
    }

    if (language) {
      params.push(language);
      query += ` AND c.language = $${params.length}`;
    }

    if (search) {
      params.push(`%${search}%`);
      query += ` AND (c.title ILIKE $${params.length} OR c.description ILIKE $${params.length})`;
    }

    query += ' ORDER BY c.created_at DESC';

    const result = await pool.query(query, params);
    const payload = { courses: result.rows };

    if (isUnfiltered) cache.setFor(tenant, cacheKey, payload, 120); // 2-minute TTL

    res.json(payload);
  } catch (error) {
    console.error('Get public courses error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get all courses
exports.getAllCourses = async (req, res) => {
  try {
    const { level, language, search } = req.query;
    const userId = req.user.id;
    const tenant = tenantIdOf(req.user);

    let query = `
      SELECT c.*, u.name as instructor_name,
      (SELECT COUNT(*) FROM enrollments WHERE course_id = c.id AND tenant_id = c.tenant_id) as enrolled_count,
      (SELECT COUNT(*) FROM batches WHERE course_id = c.id AND tenant_id = c.tenant_id) as batch_count,
      EXISTS(SELECT 1 FROM enrollments WHERE course_id = c.id AND user_id = $1 AND tenant_id = c.tenant_id) as is_enrolled,
      COALESCE((SELECT progress FROM enrollments WHERE course_id = c.id AND user_id = $1 AND tenant_id = c.tenant_id), 0) as progress
      FROM courses c
      LEFT JOIN users u ON c.instructor_id = u.id
      WHERE c.is_published = true
    `;
    const params = [userId];

    params.push(tenant);
    query += ` AND c.tenant_id = $${params.length}`;

    if (level) {
      params.push(level);
      query += ` AND c.level = $${params.length}`;
    }

    if (language) {
      params.push(language);
      query += ` AND c.language = $${params.length}`;
    }

    if (search) {
      params.push(`%${search}%`);
      query += ` AND (c.title ILIKE $${params.length} OR c.description ILIKE $${params.length})`;
    }

    query += ' ORDER BY c.created_at DESC';

    const result = await pool.query(query, params);
    res.json({ courses: result.rows });
  } catch (error) {
    console.error('Get courses error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get single course
exports.getCourse = async (req, res) => {
  try {
    const { id } = req.params;
    const tenant = tenantIdOf(req.user);

    const cacheKey = `courses:single:${id}`;
    const hit = cache.getFor(tenant, cacheKey);
    if (hit) return res.json(hit);

    const result = await pool.query(
      `SELECT c.*, u.name as instructor_name, u.bio as instructor_bio,
      (SELECT COUNT(*) FROM enrollments WHERE course_id = c.id AND tenant_id = c.tenant_id) as enrolled_count
      FROM courses c
      LEFT JOIN users u ON c.instructor_id = u.id
      WHERE c.id = $1 AND c.tenant_id = $2`,
      [id, tenant]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Course not found' });
    }

    const payload = { course: result.rows[0] };
    cache.setFor(tenant, cacheKey, payload, 120);
    res.json(payload);
  } catch (error) {
    console.error('Get course error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get my enrolled courses (students) or my teaching courses (teachers)
exports.getMyEnrolledCourses = async (req, res) => {
  try {
    const tenant = tenantIdOf(req.user);
    // If user is a teacher, get courses they teach
    if (req.user.role === 'teacher' || req.user.role === 'admin') {
      const result = await pool.query(
        `SELECT c.*, u.name as instructor_name,
        (SELECT COUNT(*) FROM enrollments WHERE course_id = c.id AND tenant_id = c.tenant_id) as enrolled_count,
        (SELECT scheduled_at FROM live_classes WHERE course_id = c.id AND status = 'scheduled' AND tenant_id = c.tenant_id ORDER BY scheduled_at ASC LIMIT 1) as next_class
        FROM courses c
        LEFT JOIN users u ON c.instructor_id = u.id
        WHERE c.instructor_id = $1 AND c.tenant_id = $2
        ORDER BY c.created_at DESC`,
        [req.user.id, tenant]
      );

      return res.json({ courses: result.rows });
    }

    // For students, get enrolled courses
    const result = await pool.query(
      `SELECT c.*, u.name as instructor_name, e.progress, e.enrolled_at,
      (SELECT scheduled_at FROM live_classes WHERE course_id = c.id AND status = 'scheduled' AND tenant_id = c.tenant_id ORDER BY scheduled_at ASC LIMIT 1) as next_class
      FROM enrollments e
      JOIN courses c ON e.course_id = c.id
      LEFT JOIN users u ON c.instructor_id = u.id
      WHERE e.user_id = $1 AND e.tenant_id = $2
      ORDER BY e.enrolled_at DESC`,
      [req.user.id, tenant]
    );

    res.json({ courses: result.rows });
  } catch (error) {
    console.error('Get enrolled courses error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Create course (teacher/admin only)
exports.createCourse = async (req, res) => {
  try {
    const { title, description, level, duration, thumbnail, language, price } = req.body;
    
    const normalizedLanguage = language ? language.trim().replace(/^[a-z]/, c => c.toUpperCase()) : null;

    const result = await pool.query(
      `INSERT INTO courses (title, description, instructor_id, level, duration, thumbnail, language, price, is_published, tenant_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, $9)
      RETURNING *`,
      [title, description, req.user.id, level, duration, thumbnail, normalizedLanguage, price || 0, tenantIdOf(req.user)]
    );

    // Invalidate public course cache so new course appears immediately
    cache.invalidateTenant(tenantIdOf(req.user), 'courses:');

    res.status(201).json({ course: result.rows[0] });
  } catch (error) {
    console.error('Create course error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Update course (teacher/admin only)
exports.updateCourse = async (req, res) => {
  try {
    const { id } = req.params;
    const { title, description, level, duration, thumbnail, language, price, is_published } = req.body;

    const normalizedLanguage = language ? language.trim().replace(/^[a-z]/, c => c.toUpperCase()) : null;

    const result = await pool.query(
      `UPDATE courses SET
      title = COALESCE($1, title),
      description = COALESCE($2, description),
      level = COALESCE($3, level),
      duration = COALESCE($4, duration),
      thumbnail = COALESCE($5, thumbnail),
      language = COALESCE($6, language),
      price = COALESCE($7, price),
      is_published = COALESCE($8, is_published),
      updated_at = CURRENT_TIMESTAMP
      WHERE id = $9 AND instructor_id = $10 AND tenant_id = $11
      RETURNING *`,
      [title, description, level, duration, thumbnail, normalizedLanguage, price, is_published, id, req.user.id, tenantIdOf(req.user)]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Course not found or unauthorized' });
    }

    // Invalidate cache for this course and the public list
    cache.invalidateTenant(tenantIdOf(req.user), 'courses:');

    res.json({ course: result.rows[0] });
  } catch (error) {
    console.error('Update course error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Delete course (teacher/admin only)
exports.deleteCourse = async (req, res) => {
  try {
    const { id } = req.params;

    const result = await pool.query(
      'DELETE FROM courses WHERE id = $1 AND instructor_id = $2 AND tenant_id = $3 RETURNING id',
      [id, req.user.id, tenantIdOf(req.user)]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Course not found or unauthorized' });
    }

    cache.invalidateTenant(tenantIdOf(req.user), 'courses:');

    res.json({ message: 'Course deleted successfully' });
  } catch (error) {
    console.error('Delete course error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Update course status (Admin only) — draft / published
exports.updateCourseStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!['draft', 'published'].includes(status)) {
      return res.status(400).json({ error: 'Status must be "draft" or "published"' });
    }

    const result = await pool.query(
      `UPDATE courses
       SET status = $1, is_published = $2, updated_at = CURRENT_TIMESTAMP
       WHERE id = $3 AND tenant_id = $4
       RETURNING id, title, status, is_published`,
      [status, status === 'published', id, tenantIdOf(req.user)]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Course not found' });
    }

    cache.invalidateTenant(tenantIdOf(req.user), 'courses:');

    res.json({ message: `Course ${status}`, course: result.rows[0] });
  } catch (error) {
    console.error('Update course status error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};
