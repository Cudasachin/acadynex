const pool = require('../config/database');
const { isPrivileged, tenantIdOf, tenantClause, sameTenant, canAccessBatch } = require('../middleware/scope');

/**
 * Teachers may only touch assignments belonging to a batch they are assigned
 * to. Four endpoints used to trust the URL id alone, so any teacher could read
 * another batch's submissions with student names, edit or delete another
 * teacher's assignment, and grade any submission on the platform.
 *
 * Tenancy: the privileged branch previously returned ok on role alone, so an
 * admin of institute B could grade institute A's submissions. `assignments`
 * carries `tenant_id` (011_tenancy.sql), so the row itself is the authority —
 * and a foreign row answers with the same 404 as a missing one.
 */
async function staffOwnsAssignment(user, assignmentId) {
  const res = await pool.query(
    'SELECT batch_id, tenant_id FROM assignments WHERE id = $1',
    [assignmentId]
  );
  if (res.rows.length === 0) return { ok: false, status: 404, error: 'Assignment not found' };
  const row = res.rows[0];

  if (!sameTenant(user, row)) {
    return { ok: false, status: 404, error: 'Assignment not found' };
  }
  if (isPrivileged(user)) return { ok: true };
  if (user.role !== 'teacher' && user.role !== 'channel_partner') {
    return { ok: false, status: 403, error: 'Access denied' };
  }

  // Staff / student reach an assignment only through batch membership, which
  // cannot cross tenants by construction — canonical check lives in scope.js.
  return (await canAccessBatch(user, row.batch_id))
    ? { ok: true }
    : { ok: false, status: 403, error: 'You are not assigned to this batch' };
}

/** Rejects a 403/404 scope result by writing the response; returns true to continue. */
function deny(res, scope) {
  if (scope.ok) return true;
  res.status(scope.status || 403).json({ error: scope.error || 'Access denied', code: 'OUT_OF_SCOPE' });
  return false;
}

// Get all assignments for a batch
exports.getCourseAssignments = async (req, res) => {
  try {
    const { courseId } = req.params;
    const { batchId } = req.query;

    let query = `
      SELECT a.*, a.max_score as points,
      b.name as batch_name,
      (SELECT COUNT(*) FROM assignment_submissions WHERE assignment_id = a.id) as submission_count,
      s.id as submission_id, s.submitted_at, s.grade, s.feedback
      FROM assignments a
      JOIN batches b ON a.batch_id = b.id
      LEFT JOIN assignment_submissions s ON a.id = s.assignment_id AND s.student_id = $1
    `;

    const params = [req.user.id];
    // Neither the batch id nor the course id is a tenancy proof — both are global
    // serials, so a caller in institute B could enumerate institute A's batches by
    // id. The predicate is on `assignments` and the join to `batches` is by
    // primary key, so one clause covers the row set.
    const t = tenantClause(req, 'a', params);
    if (!t) return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });

    const clauses = [t];

    if (batchId) {
      // Block students whose batch is on hold or restricted
      if (req.user.role === 'student') {
        const lockCheck = await pool.query(
          `SELECT access_status, status FROM batch_students
            WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3
              AND status IN ('active', 'deactivated', 'completed')`,
          [batchId, req.user.id, tenantIdOf(req.user)]
        );
        if (lockCheck.rows.length > 0) {
          if (lockCheck.rows[0].status === 'deactivated') {
            return res.status(403).json({ error: 'You are restricted from this batch. Please Contact Us for Help.', code: 'ACCESS_RESTRICTED' });
          }
          if (lockCheck.rows[0].status !== 'completed' && lockCheck.rows[0].access_status === 'locked') {
            return res.status(403).json({ error: 'Batch on hold. Please make a payment to access assignments.', code: 'ACCESS_LOCKED' });
          }
        }
      }
      if (!(await canAccessBatch(req.user, batchId))) {
        return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
      }
      params.push(batchId);
      clauses.push(`a.batch_id = $${params.length}`);
    } else if (courseId) {
      params.push(courseId);
      clauses.push(`b.course_id = $${params.length}`);
    }

    query += ` WHERE ${clauses.join(' AND ')}`;
    query += ' ORDER BY a.due_date ASC';

    const result = await pool.query(query, params);
    res.json({ assignments: result.rows });
  } catch (error) {
    console.error('Get assignments error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get my assignments (student - from batches)
exports.getMyAssignments = async (req, res) => {
  try {
    const { status } = req.query;

    // The batch_students join on the caller's own id already keeps a student
    // inside their own enrollments; the tenant predicate is what additionally
    // keeps bad membership data (a batch_students row tagged to another
    // institute) from surfacing foreign assignments.
    let query = `
      SELECT a.*, a.max_score as points,
      a.file_url as attachment_url,
      b.name as batch_name, b.id as batch_id, b.is_demo_batch as batch_is_demo, b.end_date as batch_end_date,
      c.title as course_title, c.thumbnail,
      bs.access_status as batch_access_status,
      bs.status as batch_status,
      bs.used_units as batch_used_units,
      bs.total_units as batch_total_units,
      s.id as submission_id, s.submitted_at, s.grade, s.feedback, s.file_url,
      COALESCE(s.files, '[]'::jsonb) as files
      FROM assignments a
      JOIN batches b ON a.batch_id = b.id
      JOIN courses c ON b.course_id = c.id
      JOIN batch_students bs ON b.id = bs.batch_id AND bs.student_id = $1 AND bs.status IN ('active', 'deactivated', 'completed')
      LEFT JOIN assignment_submissions s ON a.id = s.assignment_id AND s.student_id = $1
      WHERE a.tenant_id = $2 AND bs.tenant_id = $2 AND b.tenant_id = $2
    `;

    if (status === 'pending') {
      query += ' AND s.id IS NULL';
    } else if (status === 'submitted') {
      query += ' AND s.id IS NOT NULL AND s.grade IS NULL';
    } else if (status === 'graded') {
      query += ' AND s.grade IS NOT NULL';
    }

    query += ' ORDER BY a.due_date ASC';

    const result = await pool.query(query, [req.user.id, tenantIdOf(req.user)]);
    res.json({ assignments: result.rows });
  } catch (error) {
    console.error('Get my assignments error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get teacher assignments (teacher only - from batches)
exports.getTeacherAssignments = async (req, res) => {
  try {
    // batch_teachers membership is the scope; $2 pins it to the caller's
    // institute so a teacher row left pointing at another tenant's batch cannot
    // widen the list.
    const query = `
      SELECT a.*, a.max_score as points,
      b.name as batch_name, b.id as batch_id,
      c.title as course_title, c.language, c.level,
      (SELECT COUNT(*) FROM assignment_submissions WHERE assignment_id = a.id) as submission_count,
      (SELECT COUNT(*) FROM assignment_submissions WHERE assignment_id = a.id AND grade IS NULL) as pending_count
      FROM assignments a
      JOIN batches b ON a.batch_id = b.id
      JOIN courses c ON b.course_id = c.id
      JOIN batch_teachers bt ON b.id = bt.batch_id AND bt.teacher_id = $1
      WHERE a.tenant_id = $2 AND bt.tenant_id = $2
      ORDER BY a.due_date DESC
    `;

    const result = await pool.query(query, [req.user.id, tenantIdOf(req.user)]);
    res.json({ assignments: result.rows });
  } catch (error) {
    console.error('Get teacher assignments error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Submit assignment
exports.submitAssignment = async (req, res) => {
  try {
    const { id } = req.params;
    const { comments } = req.body;

    // Collect all uploaded files from multipart or json payload
    const filesList = [];
    if (req.files && Array.isArray(req.files) && req.files.length > 0) {
      req.files.forEach(f => {
        filesList.push({
          url: `/uploads/${f.filename}`,
          name: f.originalname,
          size: f.size,
          type: f.mimetype
        });
      });
    } else if (req.file) {
      filesList.push({
        url: `/uploads/${req.file.filename}`,
        name: req.file.originalname,
        size: req.file.size,
        type: req.file.mimetype
      });
    }

    if (req.body.files) {
      try {
        const bodyFiles = typeof req.body.files === 'string' ? JSON.parse(req.body.files) : req.body.files;
        if (Array.isArray(bodyFiles)) {
          bodyFiles.forEach(bf => {
            if (bf && bf.url && !filesList.some(fl => fl.url === bf.url)) {
              filesList.push(bf);
            }
          });
        }
      } catch (e) {
        // ignore json parse error
      }
    }

    const file_url = filesList.length > 0 ? filesList[0].url : (req.file ? `/uploads/${req.file.filename}` : null);
    const filesJson = JSON.stringify(filesList);

    // Verify student is enrolled in the batch for this assignment. The tenant
    // predicate is what makes "my batch" mean my *institute's* batch: batch ids
    // and assignment ids are global serials, so without it a student of institute
    // B could submit into institute A's assignment by guessing its id.
    const tenant = tenantIdOf(req.user);
    const assignmentCheck = await pool.query(
      `SELECT a.id, a.batch_id, bs.access_status, bs.status FROM assignments a
       JOIN batch_students bs ON a.batch_id = bs.batch_id
       WHERE a.id = $1 AND bs.student_id = $2 AND a.tenant_id = $3 AND bs.tenant_id = $3
         AND bs.status IN ('active', 'completed')`,
      [id, req.user.id, tenant]
    );

    if (assignmentCheck.rows.length === 0) {
      return res.status(403).json({ error: 'Not enrolled in this batch or assignment not found' });
    }

    // Block submission if batch is on hold
    if (assignmentCheck.rows[0].status !== 'completed' && assignmentCheck.rows[0].access_status === 'locked') {
      return res.status(403).json({ error: 'Your batch is on hold due to exhausted credits. Please make a payment to continue submitting assignments.' });
    }

    // Check if already submitted
    const existing = await pool.query(
      'SELECT id FROM assignment_submissions WHERE assignment_id = $1 AND student_id = $2 AND tenant_id = $3',
      [id, req.user.id, tenant]
    );

    if (existing.rows.length > 0) {
      const result = await pool.query(
        `UPDATE assignment_submissions
        SET file_url = COALESCE($1, file_url),
            files = CASE WHEN $2::jsonb IS NOT NULL AND jsonb_array_length($2::jsonb) > 0 THEN $2::jsonb ELSE files END,
            content = $3,
            submitted_at = CURRENT_TIMESTAMP
        WHERE assignment_id = $4 AND student_id = $5 AND tenant_id = $6
        RETURNING *`,
        [file_url, filesJson, comments, id, req.user.id, tenant]
      );
      return res.json({ submission: result.rows[0] });
    }

    // Create new submission. tenant_id is written explicitly: the column's
    // DEFAULT is 1, so an implicit insert would file every tenant-2 submission
    // under the first institute.
    const result = await pool.query(
      `INSERT INTO assignment_submissions (assignment_id, student_id, file_url, files, content, tenant_id)
      VALUES ($1, $2, $3, $4::jsonb, $5, $6)
      RETURNING *`,
      [id, req.user.id, file_url, filesJson, comments, tenant]
    );

    // Notify teacher (non-fatal)
    try {
      const assignmentRes = await pool.query(
        `SELECT a.title, bt.teacher_id
         FROM assignments a
         JOIN batch_teachers bt ON a.batch_id = bt.batch_id
         WHERE a.id = $1 AND a.tenant_id = $2`,
        [id, tenant]
      );
      const studentRes = await pool.query('SELECT name FROM users WHERE id = $1 AND tenant_id = $2', [req.user.id, tenant]);
      const studentName = studentRes.rows[0]?.name || 'A student';
      for (const row of assignmentRes.rows) {
        await pool.query(
          `INSERT INTO notifications (user_id, type, title, message, reference_id, reference_type, tenant_id)
           VALUES ($1, 'assignment_submission', 'New Assignment Submission', $2, $3, 'assignment', $4)`,
          [row.teacher_id, `${studentName} submitted "${row.title}"`, parseInt(id), tenant]
        );
      }
    } catch (notifErr) {
      console.error('Notification error (non-fatal):', notifErr.message);
    }

    res.status(201).json({ submission: result.rows[0] });
  } catch (error) {
    console.error('Submit assignment error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Grade assignment (teacher only)
exports.gradeAssignment = async (req, res) => {
  try {
    const { id } = req.params;
    const { grade, feedback, letter_grade } = req.body;
    const tenant = tenantIdOf(req.user);

    const existing = await pool.query(
      `SELECT s.assignment_id, a.max_score
         FROM assignment_submissions s
         JOIN assignments a ON a.id = s.assignment_id
        WHERE s.id = $1 AND s.tenant_id = $2 AND a.tenant_id = $2`,
      [id, tenant]
    );
    if (existing.rows.length === 0) {
      return res.status(404).json({ error: 'Submission not found' });
    }

    const ownership = await staffOwnsAssignment(req.user, existing.rows[0].assignment_id);
    if (!deny(res, ownership)) return;

    const maxScore = parseInt(existing.rows[0].max_score, 10) || 100;
    const numericGrade = Number(grade);
    if (!Number.isFinite(numericGrade) || numericGrade < 0 || numericGrade > maxScore) {
      return res.status(400).json({ error: `Grade must be a number between 0 and ${maxScore}` });
    }

    const result = await pool.query(
      `UPDATE assignment_submissions
      SET grade = $1, feedback = $2, graded_at = CURRENT_TIMESTAMP,
          letter_grade = $3
      WHERE id = $4 AND tenant_id = $5
      RETURNING *`,
      [numericGrade, feedback, letter_grade || null, id, tenant]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Submission not found' });
    }

    // Notify student (non-fatal)
    try {
      const submission = result.rows[0];
      const assignmentRes = await pool.query(
        'SELECT title FROM assignments WHERE id = $1 AND tenant_id = $2',
        [submission.assignment_id, tenant]
      );
      if (assignmentRes.rows.length > 0) {
        await pool.query(
          `INSERT INTO notifications (user_id, type, title, message, reference_id, reference_type, tenant_id)
           VALUES ($1, 'assignment_feedback', 'Assignment Graded', $2, $3, 'assignment_submission', $4)`,
          [
            submission.student_id,
            `Your assignment "${assignmentRes.rows[0].title}" has been graded. Marks: ${grade}`,
            submission.id,
            tenant
          ]
        );
      }
    } catch (notifErr) {
      console.error('Notification error (non-fatal):', notifErr.message);
    }

    res.json({ submission: result.rows[0] });
  } catch (error) {
    console.error('Grade assignment error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Create assignment (teacher only)
exports.createAssignment = async (req, res) => {
  try {
    const { batch_id, title, description, due_date, points, total_marks } = req.body;
    const file_url = req.file ? `/uploads/${req.file.filename}` : null;

    if (!batch_id) {
      return res.status(400).json({ error: 'Batch ID is required' });
    }

    const max_score = parseInt(total_marks || points || 100, 10);
    // gradeAssignment reads this column as the upper bound, so a 0/negative/NaN
    // value here makes every later grade unsolvable.
    if (!Number.isInteger(max_score) || max_score <= 0 || max_score > 1000) {
      return res.status(400).json({ error: 'total_marks must be a whole number between 1 and 1000' });
    }

    // Canonical scope check: teachers only post to a batch they are assigned to
    // (batch_teachers), staff pass. The previous inline query let any role that
    // authorize() maps to 'admin' through without a batch link at all.
    // canAccessBatch()'s privileged branch is the one that verifies the BATCH
    // belongs to the caller's tenant, so this single call covers both axes.
    if (!(await canAccessBatch(req.user, batch_id))) {
      return res.status(403).json({ error: 'You are not assigned to this batch', code: 'OUT_OF_SCOPE' });
    }

    // The row is stamped with the caller's tenant rather than left to the
    // column's DEFAULT 1, otherwise every institute but the first files its
    // homework under tenant 1.
    const result = await pool.query(
      `INSERT INTO assignments (batch_id, title, description, due_date, max_score, file_url, tenant_id)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      RETURNING *`,
      [batch_id, title, description, due_date, max_score, file_url, tenantIdOf(req.user)]
    );

    const { notifyBatchStudents } = require('../utils/notifications');
    await notifyBatchStudents(batch_id, {
      title: 'New Assignment',
      message: `"${title}" is posted${due_date ? ` and due ${new Date(due_date).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })} IST` : ''}. Submit from your assignments page.`,
      type: 'assignment',
      referenceId: result.rows[0].id,
      referenceType: 'assignment',
      tenantId: tenantIdOf(req.user),
    });

    res.status(201).json({ assignment: result.rows[0] });
  } catch (error) {
    console.error('Create assignment error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Update assignment (teacher only)
exports.updateAssignment = async (req, res) => {
  try {
    const { id } = req.params;

    const ownership = await staffOwnsAssignment(req.user, id);
    if (!deny(res, ownership)) return;

    const { title, description, due_date, points, total_marks } = req.body;
    const max_score = points || total_marks ? parseInt(total_marks || points, 10) : null;
    // Same bound as create: this column is gradeAssignment's upper limit.
    if (max_score !== null && (!Number.isInteger(max_score) || max_score <= 0 || max_score > 1000)) {
      return res.status(400).json({ error: 'total_marks must be a whole number between 1 and 1000' });
    }
    const file_url = req.file ? `/uploads/${req.file.filename}` : null;

    const result = await pool.query(
      `UPDATE assignments SET
      title = COALESCE($1, title),
      description = COALESCE($2, description),
      due_date = COALESCE($3, due_date),
      max_score = COALESCE($4, max_score),
      file_url = COALESCE($5, file_url)
      WHERE id = $6 AND tenant_id = $7
      RETURNING *`,
      [title, description, due_date, max_score, file_url, id, tenantIdOf(req.user)]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Assignment not found' });
    }

    res.json({ assignment: result.rows[0] });
  } catch (error) {
    console.error('Update assignment error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Delete assignment (teacher only)
exports.deleteAssignment = async (req, res) => {
  try {
    const { id } = req.params;

    const ownership = await staffOwnsAssignment(req.user, id);
    if (!deny(res, ownership)) return;

    const deleted = await pool.query(
      'DELETE FROM assignments WHERE id = $1 AND tenant_id = $2 RETURNING id',
      [id, tenantIdOf(req.user)]
    );
    if (deleted.rows.length === 0) {
      return res.status(404).json({ error: 'Assignment not found' });
    }
    res.json({ message: 'Assignment deleted successfully' });
  } catch (error) {
    console.error('Delete assignment error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get submissions for an assignment (teacher only)
exports.getAssignmentSubmissions = async (req, res) => {
  try {
    const { id } = req.params;

    const ownership = await staffOwnsAssignment(req.user, id);
    if (!deny(res, ownership)) return;

    // Submissions are only ever read through an assignment the caller has
    // already cleared, but the student join is a `users` read, so both sides are
    // pinned to the caller's institute — a submission row mis-tagged to another
    // tenant must not surface that student's name.
    const result = await pool.query(
      `SELECT
        s.id, s.assignment_id, s.student_id, s.file_url, COALESCE(s.files, '[]'::jsonb) as files, s.content as comments,
        s.submitted_at, s.grade, s.letter_grade, s.feedback, s.graded_at,
        u.name as student_name
      FROM assignment_submissions s
      JOIN users u ON s.student_id = u.id AND u.tenant_id = s.tenant_id
      WHERE s.assignment_id = $1 AND s.tenant_id = $2
      ORDER BY s.submitted_at DESC`,
      [id, tenantIdOf(req.user)]
    );

    res.json({ submissions: result.rows });
  } catch (error) {
    console.error('Get assignment submissions error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};
