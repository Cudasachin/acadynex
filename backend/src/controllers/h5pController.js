// h5pController.js — interactive content (H5P) library.
//
// Tenancy: `h5p_contents`, `h5p_content_results` and `h5p_content_access` all
// carry `tenant_id` (011_tenancy.sql), so every read here is pinned to the
// caller's institute and every write stamps it explicitly — the column's
// DEFAULT is 1, which would otherwise file the second institute's content,
// results and access counts under the first. `h5p_content_types` is a platform
// library catalog, not tenant data, so it stays unfiltered by design.

const pool = require('../config/database');
const { isPrivileged, tenantIdOf, tenantClause, assertSameTenant, canAccessBatch } = require('../middleware/scope');

async function checkStudentBatchAccessLock(user, batchId, tenant) {
  if (!batchId || isPrivileged(user) || user.role === 'teacher') return null;
  const lockCheck = await pool.query(
    `SELECT bs.access_status, bs.status, b.is_demo_batch
     FROM batch_students bs
     JOIN batches b ON bs.batch_id = b.id
     WHERE bs.batch_id = $1 AND bs.student_id = $2 AND bs.tenant_id = $3 AND b.tenant_id = $3
       AND bs.status IN ('active', 'deactivated', 'completed')`,
    [batchId, user.id, tenant]
  );
  if (lockCheck.rows.length > 0) {
    const { status, access_status, is_demo_batch } = lockCheck.rows[0];
    if (status === 'deactivated') {
      return { status: 403, body: { error: 'You are restricted from this batch. Please Contact Us for Help.', code: 'ACCESS_RESTRICTED' } };
    }
    if (status !== 'completed' && access_status === 'locked' && !is_demo_batch) {
      return { status: 403, body: { error: 'Batch on hold. Please make a payment to access interactive content.', code: 'ACCESS_LOCKED' } };
    }
  }
  return null;
}

// Get all H5P content for a course
exports.getCourseH5PContent = async (req, res) => {
  try {
    const { courseId } = req.params;
    const { type, is_quiz, is_lesson } = req.query;
    const tenant = tenantIdOf(req.user);
    const staff = isPrivileged(req.user) || req.user.role === 'teacher';

    if (!staff) {
      const enrolCheck = await pool.query(
        `SELECT bs.status, bs.access_status, b.is_demo_batch
         FROM batch_students bs
         JOIN batches b ON bs.batch_id = b.id
         WHERE b.course_id = $1 AND bs.student_id = $2 AND bs.tenant_id = $3 AND b.tenant_id = $3
           AND bs.status IN ('active', 'deactivated', 'completed')`,
        [courseId, req.user.id, tenant]
      );
      if (enrolCheck.rows.length === 0) {
        return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
      }
      const hasUnlocked = enrolCheck.rows.some(
        (r) => r.status === 'completed' || (r.status === 'active' && (r.access_status !== 'locked' || r.is_demo_batch))
      );
      if (!hasUnlocked) {
        const restricted = enrolCheck.rows.every((r) => r.status === 'deactivated');
        return res.status(403).json(
          restricted
            ? { error: 'You are restricted from this course. Please Contact Us for Help.', code: 'ACCESS_RESTRICTED' }
            : { error: 'Batch on hold. Please make a payment to access interactive content.', code: 'ACCESS_LOCKED' }
        );
      }
    }

    let query = `
      SELECT hc.*, ct.title as content_type_title, ct.machine_name,
      u.name as author_name, u.avatar as author_avatar,
      (SELECT COUNT(*) FROM h5p_content_results WHERE content_id = hc.id AND user_id = $2 AND completed = true) as is_completed,
      (SELECT score FROM h5p_content_results WHERE content_id = hc.id AND user_id = $2 ORDER BY finished DESC LIMIT 1) as user_score
      FROM h5p_contents hc
      LEFT JOIN h5p_content_types ct ON hc.content_type_id = ct.id
      LEFT JOIN users u ON hc.author_id = u.id
    `;

    const params = [courseId, req.user.id];
    const t = tenantClause(req, 'hc', params);
    if (!t) return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });

    query += ` WHERE hc.course_id = $1 AND ${t}`;
    if (!staff) {
      query += ' AND hc.is_published = true';
    }
    
    if (type) {
      params.push(type);
      query += ` AND ct.machine_name = $${params.length}`;
    }
    
    if (is_quiz === 'true') {
      query += ` AND hc.is_quiz = true`;
    }
    
    if (is_lesson === 'true') {
      query += ` AND hc.is_lesson = true`;
    }
    
    query += ' ORDER BY hc.created_at DESC';
    
    const result = await pool.query(query, params);
    res.json({ h5pContent: result.rows });
  } catch (error) {
    console.error('Get H5P content error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get all H5P content for a batch
exports.getBatchH5PContent = async (req, res) => {
  try {
    const { batchId } = req.params;
    const { type, is_quiz, is_lesson } = req.query;

    // Block students whose batch is on hold or restricted (bypass for demo batches)
    if (req.user.role === 'student') {
      const lockCheck = await pool.query(
        `SELECT bs.access_status, bs.status, b.is_demo_batch 
         FROM batch_students bs
         JOIN batches b ON bs.batch_id = b.id
         WHERE bs.batch_id = $1 AND bs.student_id = $2 AND bs.tenant_id = $3 AND b.tenant_id = $3
           AND bs.status IN ('active', 'deactivated', 'completed')`,
        [batchId, req.user.id, tenantIdOf(req.user)]
      );
      if (lockCheck.rows.length > 0) {
        const { status, access_status, is_demo_batch } = lockCheck.rows[0];
        if (status === 'deactivated') {
          return res.status(403).json({ error: 'You are restricted from this batch. Please Contact Us for Help.', code: 'ACCESS_RESTRICTED' });
        }
        if (status !== 'completed' && access_status === 'locked' && !is_demo_batch) {
          return res.status(403).json({ error: 'Batch on hold. Please make a payment to access interactive content.', code: 'ACCESS_LOCKED' });
        }
      }
    }

    // A student with no enrolment used to fall through and read the whole
    // batch library; a teacher could read any batch. One membership check
    // covers both (admins still pass through the privileged branch).
    if (!(await canAccessBatch(req.user, batchId))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    
    let query = `
      SELECT hc.*, ct.title as content_type_title, ct.machine_name,
      u.name as author_name, u.avatar as author_avatar,
      (SELECT COUNT(*) FROM h5p_content_results WHERE content_id = hc.id AND user_id = $2 AND completed = true) as is_completed,
      (SELECT score FROM h5p_content_results WHERE content_id = hc.id AND user_id = $2 ORDER BY finished DESC LIMIT 1) as user_score
      FROM h5p_contents hc
      LEFT JOIN h5p_content_types ct ON hc.content_type_id = ct.id
      LEFT JOIN users u ON hc.author_id = u.id
    `;
    
    const params = [batchId, req.user.id];
    const t = tenantClause(req, 'hc', params);
    if (!t) return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });

    const staff = isPrivileged(req.user) || req.user.role === 'teacher';
    query += ` WHERE hc.batch_id = $1 AND ${t}`;
    if (!staff) {
      query += ' AND hc.is_published = true';
    }
    
    if (type) {
      params.push(type);
      query += ` AND ct.machine_name = $${params.length}`;
    }
    
    if (is_quiz === 'true') {
      query += ` AND hc.is_quiz = true`;
    }
    
    if (is_lesson === 'true') {
      query += ` AND hc.is_lesson = true`;
    }
    
    query += ' ORDER BY hc.created_at DESC';
    
    const result = await pool.query(query, params);
    res.json({ h5pContent: result.rows });
  } catch (error) {
    console.error('Get batch H5P content error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get single H5P content
exports.getH5PContent = async (req, res) => {
  try {
    const { id } = req.params;
    const tenant = tenantIdOf(req.user);
    const staff = isPrivileged(req.user) || req.user.role === 'teacher';

    const result = await pool.query(
      `SELECT hc.*, ct.title as content_type_title, ct.machine_name,
      u.name as author_name, u.avatar as author_avatar,
      c.title as course_title, b.name as batch_name,
      (SELECT COUNT(*) FROM h5p_content_results WHERE content_id = hc.id AND user_id = $2 AND completed = true) as is_completed,
      (SELECT score FROM h5p_content_results WHERE content_id = hc.id AND user_id = $2 ORDER BY finished DESC LIMIT 1) as user_score,
      (SELECT result_data FROM h5p_content_results WHERE content_id = hc.id AND user_id = $2 ORDER BY finished DESC LIMIT 1) as user_result_data
      FROM h5p_contents hc
      LEFT JOIN h5p_content_types ct ON hc.content_type_id = ct.id
      LEFT JOIN users u ON hc.author_id = u.id
      LEFT JOIN courses c ON hc.course_id = c.id
      LEFT JOIN batches b ON hc.batch_id = b.id
      WHERE hc.id = $1 AND hc.tenant_id = $3`,
      [id, req.user.id, tenant]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'H5P content not found' });
    }

    const content = result.rows[0];
    if (!staff && !content.is_published) {
      return res.status(404).json({ error: 'H5P content not found' });
    }
    if (content.batch_id && !(await canAccessBatch(req.user, content.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    const lockErr = await checkStudentBatchAccessLock(req.user, content.batch_id, tenant);
    if (lockErr) {
      return res.status(lockErr.status).json(lockErr.body);
    }
    
    // Record access. Written as an explicit find-then-upsert because
    // h5p_content_access has NO unique index on (content_id, user_id, batch_id)
    // in 000_complete_schema.sql — the ON CONFLICT form this replaced threw
    // "no unique or exclusion constraint matching" on every content open, i.e.
    // the endpoint 500ed. A follow-up migration should add the index (flagged in
    // the report); the shape below is correct either way and stays inside the
    // caller's institute on both branches.
    const prior = await pool.query(
      `SELECT id FROM h5p_content_access
        WHERE content_id = $1 AND user_id = $2
          AND batch_id IS NOT DISTINCT FROM $3
          AND tenant_id = $4
        LIMIT 1`,
      [id, req.user.id, content.batch_id, tenant]
    );
    if (prior.rows.length > 0) {
      await pool.query(
        `UPDATE h5p_content_access
            SET last_accessed = CURRENT_TIMESTAMP,
                access_count = COALESCE(access_count, 1) + 1
          WHERE id = $1 AND tenant_id = $2`,
        [prior.rows[0].id, tenant]
      );
    } else {
      await pool.query(
        `INSERT INTO h5p_content_access (content_id, user_id, batch_id, accessed_at, last_accessed, access_count, tenant_id)
         VALUES ($1, $2, $3, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP, 1, $4)`,
        [id, req.user.id, content.batch_id, tenant]
      );
    }
    
    res.json({ h5pContent: result.rows[0] });
  } catch (error) {
    console.error('Get H5P content error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Create H5P content (teacher/admin only)
exports.createH5PContent = async (req, res) => {
  try {
    const {
      course_id,
      batch_id,
      title,
      description,
      content_type_id,
      content_json,
      parameters,
      metadata,
      library_name,
      library_major_version,
      library_minor_version,
      embed_type,
      max_score,
      is_quiz,
      is_lesson,
      tags
    } = req.body;

    const tenant = tenantIdOf(req.user);
    
    // Verify user is teacher or admin of the course/batch. `role !== 'admin'`
    // was not a tenancy proof: an admin of institute B could publish into
    // institute A's batch. canAccessBatch() covers assignment AND tenancy.
    if (batch_id && !(await canAccessBatch(req.user, batch_id))) {
      return res.status(403).json({ error: 'You are not assigned to this batch', code: 'OUT_OF_SCOPE' });
    }
    
    if (course_id) {
      // One load, two facts: the row must belong to this institute, and a
      // non-privileged author must also be the course's instructor. Doing the
      // role test in JS keeps the SQL free of boolean-parameter type guessing.
      const courseCheck = await pool.query(
        'SELECT id, tenant_id, instructor_id FROM courses WHERE id = $1',
        [course_id]
      );
      const guard = assertSameTenant(req, courseCheck.rows[0]);
      if (!guard.ok) {
        return res.status(403).json({ error: 'You are not the instructor of this course', code: 'OUT_OF_SCOPE' });
      }
      if (!isPrivileged(req.user) && Number(courseCheck.rows[0].instructor_id) !== Number(req.user.id)) {
        return res.status(403).json({ error: 'You are not the instructor of this course', code: 'OUT_OF_SCOPE' });
      }
    }

    // Refuse to birth unplayable rows: if the payload names an H5P library,
    // that library must be installed, or the content fails at a student's
    // desk instead of here at the author's.
    const playability = await assertLibraryPlayable({ libraryName: req.body.library_name, contentJson: req.body.content_json });
    if (playability) return res.status(playability.status).json(playability.body);
    
    const result = await pool.query(
      `INSERT INTO h5p_contents (
        course_id, batch_id, title, description, content_type_id,
        content_json, parameters, metadata, library_name,
        library_major_version, library_minor_version, embed_type,
        max_score, author_id, is_published, is_quiz, is_lesson, tags, tenant_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
      RETURNING *`,
      [
        course_id, batch_id, title, description, content_type_id,
        content_json, parameters, metadata, library_name,
        library_major_version, library_minor_version, embed_type,
        max_score, req.user.id, true, is_quiz || false, is_lesson || false,
        tags || [], tenant
      ]
    );

    // In-app + automatic email for the cohort when interactive content lands.
    if (batch_id) {
      const { notifyBatchStudents } = require('../utils/notifications');
      await notifyBatchStudents(batch_id, {
        title: 'New Interactive Content',
        message: `${req.user.name} added "${title}" to your batch`,
        type: 'h5p_content',
        referenceId: result.rows[0].id,
        referenceType: 'h5p_content',
        tenantId: tenant,
      });
    }

    res.status(201).json({ h5pContent: result.rows[0] });
  } catch (error) {
    console.error('Create H5P content error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Update H5P content (teacher/admin only)
exports.updateH5PContent = async (req, res) => {
  try {
    const { id } = req.params;
    const {
      title,
      description,
      content_json,
      parameters,
      metadata,
      is_published,
      is_quiz,
      is_lesson,
      tags
    } = req.body;
    
    // Verify user is author or admin — and inside the same institute.
    const contentCheck = await pool.query(
      'SELECT author_id, tenant_id FROM h5p_contents WHERE id = $1',
      [id]
    );
    
    if (contentCheck.rows.length === 0) {
      return res.status(404).json({ error: 'H5P content not found' });
    }

    const guard = assertSameTenant(req, contentCheck.rows[0]);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    
    if (contentCheck.rows[0].author_id !== req.user.id && !isPrivileged(req.user)) {
      return res.status(403).json({ error: 'You are not the author of this content' });
    }

    // Same birth rule as create, but only when the edit touches the payload:
    // a title-only edit must never fail on library state.
    if (content_json !== undefined) {
      const playability = await assertLibraryPlayable({ contentJson: content_json });
      if (playability) return res.status(playability.status).json(playability.body);
    }
    
    const result = await pool.query(
      `UPDATE h5p_contents SET
      title = COALESCE($1, title),
      description = COALESCE($2, description),
      content_json = COALESCE($3, content_json),
      parameters = COALESCE($4, parameters),
      metadata = COALESCE($5, metadata),
      is_published = COALESCE($6, is_published),
      is_quiz = COALESCE($7, is_quiz),
      is_lesson = COALESCE($8, is_lesson),
      tags = COALESCE($9, tags),
      updated_at = CURRENT_TIMESTAMP
      WHERE id = $10 AND tenant_id = $11
      RETURNING *`,
      [
        title, description, content_json, parameters, metadata,
        is_published, is_quiz, is_lesson, tags, id, tenantIdOf(req.user)
      ]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'H5P content not found' });
    }

    res.json({ h5pContent: result.rows[0] });
  } catch (error) {
    console.error('Update H5P content error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Delete H5P content (teacher/admin only)
exports.deleteH5PContent = async (req, res) => {
  try {
    const { id } = req.params;

    // h5p_contents.id is an INTEGER, and the render-cache directory below is
    // built from this value. Reject non-numeric ids up front so `..` can never
    // reach the path.join()/rmSync() pair (defence in depth: the SELECT below
    // would fail on a non-integer anyway).
    if (!/^\d+$/.test(String(id))) {
      return res.status(400).json({ error: 'Invalid content id' });
    }

    // Verify user is author or admin
    const contentCheck = await pool.query(
      'SELECT author_id, tenant_id FROM h5p_contents WHERE id = $1',
      [id]
    );
    
    if (contentCheck.rows.length === 0) {
      return res.status(404).json({ error: 'H5P content not found' });
    }

    const guard = assertSameTenant(req, contentCheck.rows[0]);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    
    if (contentCheck.rows[0].author_id !== req.user.id && !isPrivileged(req.user)) {
      return res.status(403).json({ error: 'You are not the author of this content' });
    }
    
    await pool.query('DELETE FROM h5p_contents WHERE id = $1 AND tenant_id = $2',
      [id, tenantIdOf(req.user)]);

    // Drop the render cache too, so a deleted activity cannot keep playing
    // from the runtime directory. Best-effort: the row is already gone, which
    // is what actually gates playback.
    try {
      const h5pRuntime = require('../h5p/runtime');
      const fs = require('fs');
      const path = require('path');
      const dir = path.join(h5pRuntime.paths.contentDir(), String(id));
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* render cache is disposable; the row delete above is the authority */
    }
    
    res.json({ message: 'H5P content deleted successfully' });
  } catch (error) {
    console.error('Delete H5P content error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Submit H5P result
exports.submitH5PResult = async (req, res) => {
  try {
    const { id } = req.params;
    const { score, max_score, time_spent, result_data } = req.body;

    if (score !== undefined) {
      const s = Number(score);
      if (!Number.isFinite(s) || s < 0) {
        return res.status(400).json({ error: 'score must be a non-negative number' });
      }
    }
    // Check if content exists — in this institute. Without the tenant predicate
    // any account could write a score onto another institute's quiz.
    const tenant = tenantIdOf(req.user);
    const staff = isPrivileged(req.user) || req.user.role === 'teacher';
    const contentCheck = await pool.query(
      'SELECT id, title, max_score as content_max_score, author_id, batch_id, tenant_id, is_published FROM h5p_contents WHERE id = $1 AND tenant_id = $2',
      [id, tenant]
    );
    
    if (contentCheck.rows.length === 0) {
      return res.status(404).json({ error: 'H5P content not found' });
    }

    // Batch-attached content is only attempted by people in that batch.
    const content = contentCheck.rows[0];
    if (!staff && !content.is_published) {
      return res.status(404).json({ error: 'H5P content not found' });
    }
    if (content.batch_id && !(await canAccessBatch(req.user, content.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    const lockErr = await checkStudentBatchAccessLock(req.user, content.batch_id, tenant);
    if (lockErr) {
      return res.status(lockErr.status).json(lockErr.body);
    }
    
    // The score and the pass mark are SERVER-SIDE facts.
    //
    // The client used to supply `max_score`, and `completed` was derived from
    // it: `POST /h5p/42/result {"score":100,"max_score":100}` wrote a perfect
    // result and marked the module complete, whatever the real
    // `h5p_contents.max_score` was. A student could therefore pass any quiz
    // without answering it, and the batch's completion statistics were whatever
    // the browser said.
    //
    // The content's own max_score is authoritative. A client-supplied
    // max_score is accepted ONLY when the content has none configured (older
    // content), and the score is then capped at it.
    const contentMax = Number(content.content_max_score);
    const clientMax = Number(max_score);
    const effectiveMax = Number.isFinite(contentMax) && contentMax > 0
      ? contentMax
      : (Number.isFinite(clientMax) && clientMax > 0 ? clientMax : 100);

    const rawScore = Number(score);
    const finalScore = Number.isFinite(rawScore) ? rawScore : 0;
    const finalMaxScore = effectiveMax;
    if (finalScore > finalMaxScore) {
      return res.status(400).json({ error: 'score cannot exceed max_score' });
    }
    const completed = finalScore >= (finalMaxScore * 0.7); // 70% to pass
    
    const result = await pool.query(
      `INSERT INTO h5p_content_results (
        content_id, user_id, score, max_score, time_spent, result_data, completed, finished, tenant_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP, $8)
      ON CONFLICT (content_id, user_id) 
      DO UPDATE SET 
        score = EXCLUDED.score,
        max_score = EXCLUDED.max_score,
        time_spent = EXCLUDED.time_spent,
        result_data = EXCLUDED.result_data,
        completed = EXCLUDED.completed,
        finished = EXCLUDED.finished
      RETURNING *`,
      [id, req.user.id, finalScore, finalMaxScore, time_spent, result_data, completed, tenant]
    );
    
    // Create notification for teacher if content has author
    if (content.author_id) {
      await pool.query(
        `INSERT INTO notifications (user_id, title, message, type, reference_id, reference_type, tenant_id)
        VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          content.author_id,
          'H5P Content Completed',
          `${req.user.name} completed "${content.title || 'H5P Content'}" with score ${finalScore}/${finalMaxScore}`,
          'h5p_completed',
          id,
          'h5p_content',
          tenant
        ]
      );
    }
    
    res.json({ 
      message: 'Result submitted successfully',
      result: result.rows[0],
      completed 
    });
  } catch (error) {
    console.error('Submit H5P result error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get H5P content types
exports.getH5PContentTypes = async (req, res) => {
  try {
    // Platform library catalog — not tenant-owned (absent from 011_tenancy.sql),
    // so no tenant predicate here by design.
    const result = await pool.query(
      'SELECT * FROM h5p_content_types ORDER BY title'
    );
    
    res.json({ contentTypes: result.rows });
  } catch (error) {
    console.error('Get H5P content types error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get user H5P progress
exports.getUserH5PProgress = async (req, res) => {
  try {
    const { courseId } = req.params;
    
    const result = await pool.query(
      `SELECT 
        COUNT(hc.id) as total_h5p_content,
        COUNT(CASE WHEN hcr.completed = true THEN 1 END) as completed_h5p_content,
        COALESCE(AVG(CASE WHEN hcr.completed = true AND NULLIF(hcr.max_score, 0) IS NOT NULL THEN hcr.score * 100.0 / NULLIF(hcr.max_score, 0) END), 0) as average_score
      FROM h5p_contents hc
      LEFT JOIN h5p_content_results hcr
        ON hc.id = hcr.content_id AND hcr.user_id = $1 AND hcr.tenant_id = hc.tenant_id
      WHERE hc.course_id = $2 AND hc.is_published = true AND hc.tenant_id = $3`,
      [req.user.id, courseId, tenantIdOf(req.user)]
    );
    
    res.json({ progress: result.rows[0] });
  } catch (error) {
    console.error('Get user H5P progress error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get H5P content statistics
exports.getH5PStatistics = async (req, res) => {
  try {
    const { id } = req.params;
    const tenant = tenantIdOf(req.user);

    // Ownership first: stats describe one content row, so a foreign id answers
    // 404 rather than leaking that it exists.
    const ownerRes = await pool.query(
      'SELECT id, tenant_id FROM h5p_contents WHERE id = $1',
      [id]
    );
    if (ownerRes.rows.length === 0) {
      return res.status(404).json({ error: 'H5P content not found' });
    }
    const guard = assertSameTenant(req, ownerRes.rows[0]);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    
    const stats = await pool.query(
      `SELECT 
        COUNT(DISTINCT hcr.user_id) as total_participants,
        COUNT(CASE WHEN hcr.completed = true THEN 1 END) as total_completions,
        AVG(CASE WHEN NULLIF(hcr.max_score, 0) IS NOT NULL THEN hcr.score * 100.0 / NULLIF(hcr.max_score, 0) END) as average_score,
        MIN(CASE WHEN NULLIF(hcr.max_score, 0) IS NOT NULL THEN hcr.score * 100.0 / NULLIF(hcr.max_score, 0) END) as min_score,
        MAX(CASE WHEN NULLIF(hcr.max_score, 0) IS NOT NULL THEN hcr.score * 100.0 / NULLIF(hcr.max_score, 0) END) as max_score,
        AVG(hcr.time_spent) as average_time_spent
      FROM h5p_content_results hcr
      WHERE hcr.content_id = $1 AND hcr.tenant_id = $2`,
      [id, tenant]
    );
    
    const accessStats = await pool.query(
      `SELECT 
        COUNT(*) as total_accesses,
        COUNT(DISTINCT user_id) as unique_users,
        AVG(access_count) as avg_access_per_user
      FROM h5p_content_access
      WHERE content_id = $1 AND tenant_id = $2`,
      [id, tenant]
    );
    
    res.json({
      statistics: stats.rows[0],
      accessStatistics: accessStats.rows[0]
    });
  } catch (error) {
    console.error('Get H5P statistics error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// ─── Official player surface ───────────────────────────────────────────────
// Everything below serves the real H5P player (h5p-webcomponents +
// @lumieducation/h5p-server) instead of the hand-written per-type renderers
// the SPA used to carry. Postgres stays the source of truth; the Lumi file
// tree under H5P_DATA_DIR is a render cache synced on play (see h5p/bridge).

const h5pRuntime = require('../h5p/runtime');
const h5pBridge = require('../h5p/bridge');

function lmsUserForH5P(user) {
  // The full session shape, not just the Lumi IUser fields: the permission
  // system reads role + tenant_id to decide, and a stripped user would fail
  // every check it should pass.
  return {
    id: String(user.id),
    name: user.name || `User ${user.id}`,
    email: user.email || '',
    type: 'local',
    role: user.role,
    tenant_id: user.tenant_id,
  };
}

async function loadPlayableRow(id, user) {
  const tenant = tenantIdOf(user);
  const staff = isPrivileged(user) || user.role === 'teacher';
  const result = await pool.query(
    `SELECT hc.* FROM h5p_contents hc WHERE hc.id = $1 AND hc.tenant_id = $2`,
    [id, tenant]
  );
  const row = result.rows[0];
  if (!row) return { error: { status: 404, body: { error: 'H5P content not found' } } };
  if (!staff && !row.is_published) {
    return { error: { status: 404, body: { error: 'H5P content not found' } } };
  }
  if (row.batch_id && !(await canAccessBatch(user, row.batch_id))) {
    return { error: { status: 403, body: { error: 'Access denied', code: 'OUT_OF_SCOPE' } } };
  }
  const lockErr = await checkStudentBatchAccessLock(user, row.batch_id, tenant);
  if (lockErr) return { error: lockErr };
  return { row };
}

/**
 * GET /player/:id/model — the IPlayerModel the <h5p-player> webcomponent
 * consumes via loadContentCallback. Auth + membership first (mirroring
 * getH5PContent), then bridge-sync, then render with every chrome button
 * disabled: our UI owns download/share/copy affordances, not the frame.
 */
exports.playerModel = async (req, res) => {
  try {
    const { id } = req.params;
    const { row, error } = await loadPlayableRow(id, req.user);
    if (error) return res.status(error.status).json(error.body);

    const runtime = await h5pRuntime.getRuntime().catch((err) => {
      console.error('H5P runtime unavailable for playerModel:', err.message);
      return null;
    });
    if (!runtime) {
      return res.status(503).json({
        error: 'Interactive playback is temporarily unavailable.',
        code: 'H5P_RUNTIME_UNAVAILABLE',
      });
    }

    const synced = await h5pBridge.ensureRuntimeContent(runtime, row);
    if (!synced.ok) {
      return res.status(422).json({ error: synced.error, code: synced.code });
    }

    const model = await runtime.player.render(String(row.id), lmsUserForH5P(req.user), req.query.language || 'en', {
      showDownloadButton: false,
      showEmbedButton: false,
      showFrame: false,
      showH5PIcon: false,
      showLicenseButton: false,
      showCopyButton: false,
    });
    res.json({ model });
  } catch (error) {
    console.error('Player model error:', error && error.message ? error.message : error);
    // Only package-authored errors (H5pError carries an http status by design)
    // may reach the browser verbatim. Anything else — a Postgres cast
    // complaint, a filesystem error — is logged above and answered
    // generically: raw database text in the player UI is useless and leaks schema.
    if (error && error.code === 'URL_SIGNING_SECRET_MISSING') {
      return res.status(503).json({
        error: 'Interactive playback is not configured on this server.',
        code: 'URL_SIGNING_SECRET_MISSING',
      });
    }
    if (error && Number.isInteger(error.httpStatusCode)) {
      return res.status(error.httpStatusCode).json({ error: error.message, code: error.code || null });
    }
    res.status(500).json({ error: 'This activity could not be loaded.' });
  }
};

// Media extensions the player serves, with the MIME the browser must see.
// Deliberately a closed list, not the mime-types package: content files are
// images, audio, video, subtitles and documents, and anything outside that
// serves as an opaque download rather than executing in place.
const H5P_MEDIA_MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  svg: 'image/svg+xml', webp: 'image/webp', bmp: 'image/bmp', ico: 'image/x-icon',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', oga: 'audio/ogg', wav: 'audio/wav',
  m4a: 'audio/mp4', weba: 'audio/webm', mid: 'audio/midi', midi: 'audio/midi',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg',
  mov: 'video/quicktime', vtt: 'text/vtt', srt: 'application/x-subrip',
  pdf: 'application/pdf', json: 'application/json', csv: 'text/csv',
  txt: 'text/plain', woff: 'font/woff', woff2: 'font/woff2',
  ttf: 'font/ttf', otf: 'font/otf',
};

function h5pMediaMime(filename) {
  const ext = String(filename || '').split('.').pop().toLowerCase();
  return H5P_MEDIA_MIME[ext] || 'application/octet-stream';
}

function parseRangeHeader(header, size) {
  if (!header || typeof header !== 'string') return null;
  const match = header.match(/^bytes=(\d*)-(\d*)$/);
  if (!match) return null;
  let start = match[1] === '' ? null : Number(match[1]);
  let end = match[2] === '' ? null : Number(match[2]);
  if (start === null && end === null) return null;
  if (start === null) {
    // Suffix range: the last N bytes.
    start = Math.max(0, size - end);
    end = size - 1;
  } else if (end === null || end >= size) {
    end = size - 1;
  }
  if (start >= size || start > end) return { invalid: true };
  return { start, end };
}

/**
 * GET /content/:id/:sig/<file...> — a content media file behind a signed URL.
 * The player model hands these URLs out; tags and media elements fetch them
 * with no Authorization header, so the signature in the path IS the
 * authorization (content-scoped, 2h expiry — see h5p/signedUrls). Serves
 * Range requests properly, because video without 206 is unseekable.
 */
exports.serveContentFile = async (req, res) => {
  try {
    const { id, sig } = req.params;
    // Express 5 named splats arrive as segment arrays; older shapes arrive as
    // strings. Normalize before anything else touches the path.
    const restRaw = req.params.rest;
    const rest = Array.isArray(restRaw) ? restRaw.join('/') : (restRaw || '');
    const { verifyFileToken } = require('../h5p/signedUrls');
    if (!verifyFileToken(sig, id)) {
      return res.status(403).json({ error: 'This link has expired. Reopen the activity to get a fresh one.' });
    }
    const filename = String(rest).replace(/^\/+/, '');
    if (!filename || filename.includes('..')) {
      return res.status(400).json({ error: 'Invalid file path.' });
    }
    const h5pRuntime = require('../h5p/runtime');
    const runtime = await h5pRuntime.getRuntime().catch(() => null);
    if (!runtime) {
      return res.status(503).json({ error: 'Interactive playback is temporarily unavailable.' });
    }
    const systemUser = { id: 'h5p-file-server', name: 'File server', email: '' };
    let stats;
    try {
      stats = await runtime.contentStorage.getFileStats(String(id), filename, systemUser);
    } catch {
      return res.status(404).json({ error: 'File not found.' });
    }
    const size = Number(stats.size);
    if (!Number.isFinite(size)) {
      return res.status(404).json({ error: 'File not found.' });
    }
    const range = parseRangeHeader(req.headers.range, size);
    if (range && range.invalid) {
      res.set('Content-Range', `bytes */${size}`);
      return res.status(416).end();
    }
    const start = range ? range.start : 0;
    const end = range ? range.end : size - 1;
    const stream = await runtime.contentStorage.getFileStream(String(id), filename, systemUser, start, end);
    res.set('Content-Type', h5pMediaMime(filename));
    res.set('Accept-Ranges', 'bytes');
    res.set('Cache-Control', 'private, max-age=3600');
    res.set('X-Content-Type-Options', 'nosniff');
    if (range) {
      res.status(206);
      res.set('Content-Range', `bytes ${start}-${end}/${size}`);
      res.set('Content-Length', String(end - start + 1));
    } else {
      res.set('Content-Length', String(size));
    }
    stream.on('error', () => {
      try { res.destroy(); } catch { /* already gone */ }
    });
    stream.pipe(res);
  } catch (error) {
    console.error('Serve H5P content file error:', error && error.message ? error.message : error);
    if (!res.headersSent) res.status(500).json({ error: 'Server error' });
  }
};

/**
 * POST /upload — teacher-imported `.h5p` bundle. Installs libraries + content
 * through the validated importer, then writes the canonical LMS row from the
 * package's own h5p.json/content.json (title, library, params, metadata), so
 * the row and the runtime copy describe the same object from birth.
 */
exports.uploadPackage = async (req, res) => {
  const fs = require('fs');
  const cleanup = () => {
    if (req.file && req.file.path) {
      fs.unlink(req.file.path, () => {});
    }
  };
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No .h5p file uploaded.', code: 'NO_FILE' });
    }
    const { batch_id, course_id, title, description, is_quiz, is_lesson } = req.body || {};
    const tenant = tenantIdOf(req.user);

    if (batch_id && !(await canAccessBatch(req.user, batch_id))) {
      cleanup();
      return res.status(403).json({ error: 'You are not assigned to this batch', code: 'OUT_OF_SCOPE' });
    }
    if (course_id) {
      const courseCheck = await pool.query(
        'SELECT id, tenant_id, instructor_id FROM courses WHERE id = $1',
        [course_id]
      );
      const guard = assertSameTenant(req, courseCheck.rows[0]);
      if (!guard.ok || (!isPrivileged(req.user) && Number(courseCheck.rows[0].instructor_id) !== Number(req.user.id))) {
        cleanup();
        return res.status(403).json({ error: 'You are not the instructor of this course', code: 'OUT_OF_SCOPE' });
      }
    }

    const runtime = await h5pRuntime.getRuntime().catch(() => null);
    if (!runtime) {
      cleanup();
      return res.status(503).json({ error: 'Interactive playback is temporarily unavailable.', code: 'H5P_RUNTIME_UNAVAILABLE' });
    }

    // The placeholder reserves the DB id first, because the runtime content id
    // IS the row id (1:1 by design) — files the package carries land in the
    // directory playback will read, not in a parallel tree.
    const placeholder = await pool.query(
      `INSERT INTO h5p_contents (course_id, batch_id, title, description, author_id, is_published, is_quiz, is_lesson, tags, tenant_id)
       VALUES ($1, $2, $3, $4, $5, true, $6, $7, $8, $9) RETURNING *`,
      [
        course_id || null, batch_id || null,
        title || req.file.originalname.replace(/\.h5p$/i, ''),
        description || null, req.user.id,
        is_quiz === true || is_quiz === 'true',
        is_lesson !== false && is_lesson !== 'false',
        [], tenant,
      ]
    );
    const row = placeholder.rows[0];

    let installed;
    try {
      installed = await h5pRuntime.installPackage(req.file.path, lmsUserForH5P(req.user), String(row.id));
    } finally {
      cleanup();
    }
    if (!installed.ok) {
      await pool.query('DELETE FROM h5p_contents WHERE id = $1 AND tenant_id = $2', [row.id, tenant]);
      return res.status(422).json({ error: installed.error || 'Could not read that .h5p file.', code: installed.code || 'H5P_IMPORT_FAILED' });
    }

    const metadata = (installed.raw && installed.raw.metadata) || {};
    const parameters = (installed.raw && installed.raw.parameters) || {};
    const mainLibrary = typeof metadata.mainLibrary === 'string' ? metadata.mainLibrary : '';
    const parsed = h5pBridge.parseLibraryString(mainLibrary);
    const updated = await pool.query(
      `UPDATE h5p_contents SET title = $1, content_json = $2, parameters = $3, metadata = $4,
        library_name = $5, library_major_version = $6, library_minor_version = $7,
        updated_at = CURRENT_TIMESTAMP
       WHERE id = $8 AND tenant_id = $9 RETURNING *`,
      [
        title || metadata.title || row.title,
        { library: mainLibrary, params: parameters, metadata },
        parameters,
        { ...metadata, imported_from_package: true },
        parsed ? parsed.machineName : null,
        parsed ? parsed.majorVersion : null,
        parsed ? parsed.minorVersion : null,
        row.id, tenant,
      ]
    );

    res.status(201).json({
      h5pContent: updated.rows[0],
      installedLibraries: installed.raw.installedLibraries || [],
    });
  } catch (error) {
    console.error('Upload H5P package error:', error);
    try { cleanup(); } catch { /* already gone */ }
    res.status(500).json({ error: 'Server error' });
  }
};

/** GET /libraries/installed — staff-only live truth for the authoring picker. */
exports.listInstalledLibraries = async (req, res) => {
  const result = await h5pRuntime.listInstalledLibraries();
  if (!result.ok) return res.status(503).json({ error: result.error || 'H5P runtime unavailable' });
  res.json(result);
};

/** GET /runtime-health — staff-only operational truth. */
exports.runtimeHealth = async (req, res) => {
  res.json(await h5pRuntime.health());
};

/** GET /theme/player.css — the activity theme. Static, public, versioned. */
exports.serveThemeCss = async (req, res) => {
  const path = require('path');
  res.set('Content-Type', 'text/css; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.sendFile(path.join(__dirname, '..', '..', 'h5p', 'player-theme.css'), (err) => {
    if (err && !res.headersSent) res.status(404).end();
  });
};

/**
 * Shared authoring guard: content that names an H5P library may only be saved
 * when that library is actually installed — otherwise the row is born
 * unplayable and fails at a student's desk instead of at the author's.
 * Returns a `res`-ready error object, or null when the write may proceed.
 * A runtime that cannot even build degrades to allow-with-warning: blocking
 * all authoring because the player is down would be the worse failure.
 */
async function assertLibraryPlayable({ libraryName, contentJson }) {
  const probe = { library_name: libraryName || null, content_json: contentJson || null };
  // JSON arrives as text from the teacher form; parse leniently for the check.
  if (typeof probe.content_json === 'string') {
    try {
      probe.content_json = JSON.parse(probe.content_json);
    } catch {
      return { status: 400, body: { error: 'Content JSON is not valid JSON.', code: 'INVALID_CONTENT_JSON' } };
    }
  }
  const ref = h5pBridge.resolveLibrary(probe);
  if (!ref) return null; // Untyped legacy rows stay playable-as-before; the player reports them.
  let runtime = null;
  try {
    runtime = await h5pRuntime.getRuntime();
  } catch (error) {
    console.warn('H5P library check skipped, runtime unavailable:', error.message);
    return null;
  }
  let installed = null;
  try {
    installed = await runtime.editor.libraryManager.getLibrary(ref);
  } catch {
    installed = null;
  }
  if (!installed) {
    return {
      status: 422,
      body: {
        error: `The content type ${ref.machineName} is not installed on this server. Upload its .h5p package or pick an installed type.`,
        code: 'LIBRARY_MISSING',
        library: ref,
      },
    };
  }
  return null;
}
