const pool = require('../config/database');
const { tenantIdOf, sameTenant, assertSameTenant } = require('../middleware/scope');

/**
 * doubtController.js — Interactive Batch Doubt & Discussion Board
 * Provides structured Q&A, subject/chapter categorization, verified answers, and upvoting.
 */

function sanitizeDoubtImageUrls(raw) {
  let list = [];
  if (typeof raw === 'string') {
    try { list = JSON.parse(raw); } catch { list = []; }
  } else if (Array.isArray(raw)) {
    list = raw;
  }
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => (typeof item === 'string' ? item.trim() : ''))
    .filter((u) => u && (/^\/uploads\/[A-Za-z0-9._-]+$/.test(u) || /^https?:\/\//i.test(u)))
    .slice(0, 10);
}

// Helper to verify user access to batch
async function verifyBatchAccess(user, batchId) {
  const tid = tenantIdOf(user);
  if (user.role === 'admin' || user.role === 'sub_admin') {
    // Privileged access is not mediated by a membership row, so the batch's own
    // tenant is the only thing that can bound it.
    const r = await pool.query('SELECT tenant_id FROM batches WHERE id = $1', [batchId]);
    return r.rows.length > 0 && sameTenant(user, r.rows[0]);
  }
  if (user.role === 'teacher') {
    const check = await pool.query(
      `SELECT 1 FROM batch_teachers bt
         JOIN batches b ON b.id = bt.batch_id
        WHERE bt.batch_id = $1 AND bt.teacher_id = $2 AND b.tenant_id = $3`,
      [batchId, user.id, tid]
    );
    return check.rows.length > 0;
  }
  const studentCheck = await pool.query(
    `SELECT 1 FROM batch_students bs
       JOIN batches b ON b.id = bs.batch_id
      WHERE bs.batch_id = $1 AND bs.student_id = $2 AND bs.tenant_id = $3 AND b.tenant_id = $3
        AND (bs.status = 'completed' OR (bs.status = 'active' AND (COALESCE(bs.access_status, 'active') <> 'locked' OR COALESCE(b.is_demo_batch, false) = true)))`,
    [batchId, user.id, tid]
  );
  return studentCheck.rows.length > 0;
}

// 1. Get all doubts for a batch
exports.getBatchDoubts = async (req, res) => {
  try {
    const { batchId } = req.params;
    const { status, search, subject } = req.query;
    const userId = req.user.id;

    const hasAccess = await verifyBatchAccess(req.user, batchId);
    if (!hasAccess) {
      return res.status(403).json({ error: 'You do not have access to this batch' });
    }

    let query = `
      SELECT bd.id, bd.batch_id, bd.student_id, bd.title, bd.description,
             bd.subject, bd.chapter, bd.image_urls, bd.status, bd.upvotes,
             bd.resolved_answer_id, bd.resolved_at, bd.created_at,
             u.name as author_name, u.role as author_role,
             (SELECT COUNT(*) FROM batch_doubt_answers WHERE doubt_id = bd.id
                AND tenant_id = bd.tenant_id) as answer_count,
             EXISTS(SELECT 1 FROM batch_doubt_upvotes WHERE doubt_id = bd.id AND user_id = $2
                AND tenant_id = bd.tenant_id) as has_upvoted
      FROM batch_doubts bd
      JOIN users u ON bd.student_id = u.id
      WHERE bd.batch_id = $1 AND bd.tenant_id = $3
    `;
    const params = [batchId, userId, tenantIdOf(req.user)];

    if (status && status !== 'all') {
      params.push(status);
      query += ` AND bd.status = $${params.length}`;
    }

    if (subject && subject !== 'all') {
      params.push(subject);
      query += ` AND bd.subject = $${params.length}`;
    }

    if (search && search.trim()) {
      params.push(`%${search.trim()}%`);
      query += ` AND (bd.title ILIKE $${params.length} OR bd.description ILIKE $${params.length} OR bd.chapter ILIKE $${params.length})`;
    }

    query += ` ORDER BY (bd.status = 'open') DESC, bd.upvotes DESC, bd.created_at DESC`;

    const result = await pool.query(query, params);

    // Get list of unique subjects used in this batch for filter chips
    const subjectsRes = await pool.query(
      `SELECT DISTINCT subject FROM batch_doubts
        WHERE batch_id = $1 AND tenant_id = $2 AND subject IS NOT NULL AND subject != ''`,
      [batchId, tenantIdOf(req.user)]
    );

    res.json({
      doubts: result.rows,
      subjects: subjectsRes.rows.map(r => r.subject)
    });
  } catch (error) {
    console.error('Get batch doubts error:', error);
    res.status(500).json({ error: 'Server error loading doubts' });
  }
};

// 2. Get single doubt thread with all answers
exports.getDoubtThread = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;

    const doubtRes = await pool.query(
      `SELECT bd.*, u.name as author_name, u.role as author_role,
              EXISTS(SELECT 1 FROM batch_doubt_upvotes WHERE doubt_id = bd.id AND user_id = $2 AND tenant_id = bd.tenant_id) as has_upvoted
       FROM batch_doubts bd
       JOIN users u ON bd.student_id = u.id
       WHERE bd.id = $1`,
      [id, userId]
    );

    if (doubtRes.rows.length === 0) {
      return res.status(404).json({ error: 'Doubt question not found' });
    }
    // Another institute's doubt id reads as missing, not as forbidden.
    const threadGuard = assertSameTenant(req, doubtRes.rows[0]);
    if (!threadGuard.ok) return res.status(threadGuard.status).json({ error: threadGuard.error });

    const doubt = doubtRes.rows[0];

    const hasAccess = await verifyBatchAccess(req.user, doubt.batch_id);
    if (!hasAccess) {
      return res.status(403).json({ error: 'You do not have access to this doubt' });
    }

    const answersRes = await pool.query(
      `SELECT bda.*, u.name as author_name, u.role as author_role,
              vb.name as verified_by_name
       FROM batch_doubt_answers bda
       JOIN users u ON bda.user_id = u.id
       LEFT JOIN users vb ON bda.verified_by = vb.id
       WHERE bda.doubt_id = $1 AND bda.tenant_id = $2
       ORDER BY bda.is_verified_answer DESC, bda.created_at ASC`,
      [id, tenantIdOf(req.user)]
    );

    res.json({
      doubt,
      answers: answersRes.rows
    });
  } catch (error) {
    console.error('Get doubt thread error:', error);
    res.status(500).json({ error: 'Server error loading doubt thread' });
  }
};

// 3. Create a new doubt question
exports.createDoubt = async (req, res) => {
  try {
    const { batchId } = req.params;
    const { title, description, subject, chapter } = req.body;
    const userId = req.user.id;

    if (!title || !description) {
      return res.status(400).json({ error: 'Title and description are required' });
    }

    const hasAccess = await verifyBatchAccess(req.user, batchId);
    if (!hasAccess) {
      return res.status(403).json({ error: 'You do not have access to this batch' });
    }

    // Process attached images
    let imageUrls = [];
    if (req.files && Array.isArray(req.files) && req.files.length > 0) {
      imageUrls = sanitizeDoubtImageUrls(req.files.map(f => `/uploads/${f.filename}`));
    } else if (req.body.image_urls) {
      imageUrls = sanitizeDoubtImageUrls(req.body.image_urls);
    }

    const result = await pool.query(
      `INSERT INTO batch_doubts
       (batch_id, student_id, title, description, subject, chapter, image_urls, status, tenant_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'open', $8)
       RETURNING *`,
      [batchId, userId, title.trim(), description.trim(), subject || 'General', chapter || '', JSON.stringify(imageUrls), tenantIdOf(req.user)]
    );

    res.status(201).json({ doubt: result.rows[0] });
  } catch (error) {
    console.error('Create doubt error:', error);
    res.status(500).json({ error: 'Server error creating doubt' });
  }
};

// 4. Post an answer to a doubt
exports.postAnswer = async (req, res) => {
  try {
    const { id } = req.params;
    const { answer_text } = req.body;
    const userId = req.user.id;

    if (!answer_text || !answer_text.trim()) {
      return res.status(400).json({ error: 'Answer text is required' });
    }

    const doubtRes = await pool.query('SELECT batch_id, student_id, title, tenant_id FROM batch_doubts WHERE id = $1', [id]);
    if (doubtRes.rows.length === 0) {
      return res.status(404).json({ error: 'Doubt question not found' });
    }
    const answerGuard = assertSameTenant(req, doubtRes.rows[0]);
    if (!answerGuard.ok) return res.status(answerGuard.status).json({ error: answerGuard.error });

    const doubt = doubtRes.rows[0];
    const doubtTenant = tenantIdOf(req.user);
    const hasAccess = await verifyBatchAccess(req.user, doubt.batch_id);
    if (!hasAccess) {
      return res.status(403).json({ error: 'You do not have access to this batch' });
    }

    let imageUrls = [];
    if (req.files && Array.isArray(req.files) && req.files.length > 0) {
      imageUrls = sanitizeDoubtImageUrls(req.files.map(f => `/uploads/${f.filename}`));
    } else if (req.body.image_urls) {
      imageUrls = sanitizeDoubtImageUrls(req.body.image_urls);
    }

    const answerRes = await pool.query(
      `INSERT INTO batch_doubt_answers
       (doubt_id, user_id, answer_text, image_urls, tenant_id)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       RETURNING *`,
      [id, userId, answer_text.trim(), JSON.stringify(imageUrls), doubtTenant]
    );

    // Notify question author if respondent is another user
    if (doubt.student_id !== userId) {
      await pool.query(
        `INSERT INTO notifications (user_id, type, title, message, reference_id, reference_type, tenant_id)
         VALUES ($1, 'doubt_reply', 'New Answer on Your Question', $2, $3, 'batch_doubt', $4)`,
        [doubt.student_id, `Someone answered your question: "${doubt.title.substring(0, 40)}..."`, parseInt(id), doubtTenant]
      ).catch(() => {});
    }

    res.status(201).json({ answer: answerRes.rows[0] });
  } catch (error) {
    console.error('Post answer error:', error);
    res.status(500).json({ error: 'Server error posting answer' });
  }
};

// 5. Teacher/Admin: Mark an answer as verified
exports.verifyAnswer = async (req, res) => {
  const { id, answerId } = req.params;
  const userId = req.user.id;
  const userRole = req.user.role;

  if (userRole !== 'teacher' && userRole !== 'admin' && userRole !== 'sub_admin') {
    return res.status(403).json({ error: 'Only teachers and administrators can verify answers' });
  }

  let client;
  let inTx = false;
  try {
    const doubtRes = await pool.query(
      'SELECT batch_id, tenant_id FROM batch_doubts WHERE id = $1',
      [id]
    );
    const verifyGuard = assertSameTenant(req, doubtRes.rows[0]);
    if (!verifyGuard.ok) {
      return res.status(verifyGuard.status).json({ error: verifyGuard.error });
    }
    if (doubtRes.rows[0].batch_id && !(await verifyBatchAccess(req.user, doubtRes.rows[0].batch_id))) {
      return res.status(403).json({ error: 'You do not have access to this batch' });
    }
    const verifyTenant = tenantIdOf(req.user);

    client = await pool.connect();
    await client.query('BEGIN');
    inTx = true;

    // Reset previous verified answers on this doubt
    await client.query(
      `UPDATE batch_doubt_answers SET is_verified_answer = false WHERE doubt_id = $1 AND tenant_id = $2`,
      [id, verifyTenant]
    );

    // Mark target answer as verified
    const updateAns = await client.query(
      `UPDATE batch_doubt_answers
       SET is_verified_answer = true, verified_by = $1, verified_at = NOW()
       WHERE id = $2 AND doubt_id = $3 AND tenant_id = $4
       RETURNING *`,
      [userId, answerId, id, verifyTenant]
    );

    if (updateAns.rows.length === 0) {
      await client.query('ROLLBACK');
      inTx = false;
      return res.status(404).json({ error: 'Answer not found for this doubt' });
    }

    // Mark question as resolved
    await client.query(
      `UPDATE batch_doubts
       SET status = 'resolved', resolved_answer_id = $1, resolved_at = NOW()
       WHERE id = $2 AND tenant_id = $3`,
      [answerId, id, verifyTenant]
    );

    await client.query('COMMIT');
    inTx = false;

    res.json({
      message: 'Answer verified successfully and doubt resolved',
      answer: updateAns.rows[0]
    });
  } catch (error) {
    if (client && inTx) await client.query('ROLLBACK').catch(() => {});
    console.error('Verify answer error:', error);
    res.status(500).json({ error: 'Server error verifying answer' });
  } finally {
    if (client) client.release();
  }
};

// 6. Mark a doubt solved (author, batch teacher or admin)
exports.resolveDoubt = async (req, res) => {
  try {
    const { id } = req.params;

    const doubtRes = await pool.query(
      'SELECT id, batch_id, student_id, tenant_id, status FROM batch_doubts WHERE id = $1',
      [id]
    );
    if (doubtRes.rows.length === 0) {
      return res.status(404).json({ error: 'Doubt question not found' });
    }
    const doubt = doubtRes.rows[0];

    const resolveGuard = assertSameTenant(req, doubt);
    if (!resolveGuard.ok) return res.status(resolveGuard.status).json({ error: resolveGuard.error });

    const hasAccess = await verifyBatchAccess(req.user, doubt.batch_id);
    if (!hasAccess) {
      return res.status(403).json({ error: 'You do not have access to this batch' });
    }

    // Staff who run the batch may close any doubt; a student may only close
    // their own question.
    const isStaff = ['teacher', 'admin', 'sub_admin'].includes(req.user.role);
    if (!isStaff && Number(doubt.student_id) !== Number(req.user.id)) {
      return res.status(403).json({ error: 'You can only mark your own doubt as solved' });
    }

    // Idempotent: resolving an already-resolved doubt keeps its original
    // resolved_at instead of moving the timestamp.
    const result = await pool.query(
      `UPDATE batch_doubts
          SET status = 'resolved',
              resolved_at = COALESCE(resolved_at, NOW())
        WHERE id = $1 AND tenant_id = $2
        RETURNING *`,
      [id, tenantIdOf(req.user)]
    );

    res.json({ doubt: result.rows[0] });
  } catch (error) {
    console.error('Resolve doubt error:', error);
    res.status(500).json({ error: 'Server error resolving doubt' });
  }
};

// 7. Upvote / Downvote toggle
exports.toggleUpvote = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;

    // The doubt must be in the caller's institute, and the caller must be
    // allowed to see the batch it belongs to. The handler had no scope check
    // at all, so any signed-in account could toggle an upvote on any doubt id
    // — including another institute's — and the counter was then recomputed
    // from the whole table.
    const doubtRes = await pool.query(
      'SELECT id, batch_id, tenant_id FROM batch_doubts WHERE id = $1',
      [id]
    );
    if (doubtRes.rows.length === 0) {
      return res.status(404).json({ error: 'Doubt not found' });
    }
    const doubt = doubtRes.rows[0];
    const tenant = tenantIdOf(req.user);
    if (Number(doubt.tenant_id) !== tenant) {
      return res.status(404).json({ error: 'Doubt not found' });
    }
    if (doubt.batch_id && !(await verifyBatchAccess(req.user, doubt.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    const client = await pool.connect();
    let hasUpvoted = false;
    let upvotes = 0;
    try {
      await client.query('BEGIN');
      await client.query('SELECT id FROM batch_doubts WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [id, tenant]);
      const del = await client.query(
        `DELETE FROM batch_doubt_upvotes WHERE doubt_id = $1 AND user_id = $2 AND tenant_id = $3 RETURNING doubt_id`,
        [id, userId, tenant]
      );
      if (del.rows.length > 0) {
        hasUpvoted = false;
      } else {
        await client.query(
          `INSERT INTO batch_doubt_upvotes (doubt_id, user_id, tenant_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
          [id, userId, tenant]
        );
        hasUpvoted = true;
      }
      const countRes = await client.query(
        `UPDATE batch_doubts
         SET upvotes = (SELECT COUNT(*) FROM batch_doubt_upvotes WHERE doubt_id = $1 AND tenant_id = $2)
         WHERE id = $1 AND tenant_id = $2
         RETURNING upvotes`,
        [id, tenant]
      );
      upvotes = countRes.rows[0]?.upvotes || 0;
      await client.query('COMMIT');
    } catch (txErr) {
      await client.query('ROLLBACK').catch(() => {});
      throw txErr;
    } finally {
      client.release();
    }

    res.json({
      upvotes,
      has_upvoted: hasUpvoted
    });
  } catch (error) {
    console.error('Toggle upvote error:', error);
    res.status(500).json({ error: 'Server error updating upvote' });
  }
};

/**
 * 7. GET /doubts/open — the institute-wide backlog, for admin and sub_admin.
 *
 * Every other route on this controller is scoped to one batch, which left an
 * administrator with no way to see the questions nobody has answered: they had
 * to open each cohort in turn. This is the one query that answers "what is
 * still open, in which batch, and whose teacher should be looking at it".
 *
 * One round trip. The correlated subqueries ride the same batch id the row
 * already carries, and the whole thing is bounded by the tenant, so a teacher
 * or student can never reach it (the route gates on role).
 */
exports.getOpenDoubts = async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 100));
    const onlyUnanswered = req.query.unanswered === '1' || req.query.unanswered === 'true';

    const result = await pool.query(
      'SELECT d.id, d.title, d.subject, d.chapter, d.status, d.upvotes, d.created_at, ' +
      '       d.batch_id, b.name AS batch_name, ' +
      '       u.name AS student_name, u.roll_number, ' +
      '       (SELECT COUNT(*) FROM batch_doubt_answers a WHERE a.doubt_id = d.id AND a.tenant_id = d.tenant_id)::int AS answer_count, ' +
      '       (SELECT COUNT(*) FROM batch_teachers bt WHERE bt.batch_id = d.batch_id AND bt.tenant_id = d.tenant_id)::int AS teacher_count, ' +
      '       (SELECT string_agg(t.name, \' · \' ORDER BY t.name) FROM batch_teachers bt JOIN users t ON t.id = bt.teacher_id AND t.tenant_id = d.tenant_id WHERE bt.batch_id = d.batch_id AND bt.tenant_id = d.tenant_id) AS teacher_names ' +
      '  FROM batch_doubts d ' +
      '  LEFT JOIN batches b ON b.id = d.batch_id AND b.tenant_id = d.tenant_id ' +
      '  LEFT JOIN users u ON u.id = d.student_id AND u.tenant_id = d.tenant_id ' +
      ' WHERE d.tenant_id = $1 AND d.status = \'open\' ' +
      (onlyUnanswered ? '  AND NOT EXISTS (SELECT 1 FROM batch_doubt_answers a2 WHERE a2.doubt_id = d.id AND a2.tenant_id = d.tenant_id) ' : '') +
      ' ORDER BY d.created_at ASC LIMIT $2',
      [tenantId, limit]
    );

    const now = Date.now();
    const doubts = result.rows.map((row) => ({
      ...row,
      age_days: Math.max(0, Math.floor((now - new Date(row.created_at).getTime()) / 86400000)),
      unanswered: Number(row.answer_count) === 0,
      // A doubt with no teacher on its cohort is an office problem, not a
      // teaching one — saying so here stops the Notify button offering nothing.
      can_notify: Number(row.teacher_count) > 0 && row.batch_id !== null,
    }));

    res.json({
      doubts,
      total: doubts.length,
      oldest_days: doubts.length ? doubts[doubts.length - 1].age_days : 0,
      unanswered_count: doubts.filter((d) => d.unanswered).length,
    });
  } catch (error) {
    console.error('Get open doubts error:', error);
    res.status(500).json({ error: 'Server error fetching open doubts' });
  }
};

/**
 * 8. POST /doubts/:id/notify — nudge the teachers of that cohort.
 *
 * The administrator is not answering the doubt; they are making sure the
 * teacher who owns the batch sees it. Notification only — no status change, so
 * the doubt stays open until it is genuinely resolved.
 */
exports.notifyDoubtTeachers = async (req, res) => {
  try {
    const { id } = req.params;
    const tenantId = tenantIdOf(req.user);

    const doubt = await pool.query(
      'SELECT d.id, d.title, d.batch_id, b.name AS batch_name ' +
      '  FROM batch_doubts d ' +
      '  LEFT JOIN batches b ON b.id = d.batch_id ' +
      ' WHERE d.id = $1 AND d.tenant_id = $2',
      [id, tenantId]
    );
    const row = doubt.rows[0];
    if (!row) return res.status(404).json({ error: 'Doubt not found' });
    if (!row.batch_id) {
      return res.status(400).json({ error: 'This doubt is not attached to a cohort, so there is no teacher to notify.' });
    }

    const teachers = await pool.query(
      'SELECT bt.teacher_id, u.name FROM batch_teachers bt ' +
      'JOIN users u ON u.id = bt.teacher_id ' +
      'WHERE bt.batch_id = $1',
      [row.batch_id]
    );
    if (teachers.rows.length === 0) {
      return res.status(409).json({ error: 'No teacher is assigned to this cohort yet — assign one before nudging.' });
    }

    const { notify } = require('../services/notificationService');
    let delivered = 0;
    for (const t of teachers.rows) {
      const out = await notify({
        userId: t.teacher_id,
        title: 'Open doubt needs attention',
        message: 'A student question in ' + row.batch_name + ' is still unanswered: ' + row.title,
        type: 'doubt',
        referenceId: row.id,
        referenceType: 'doubt',
        tenantId,
      });
      if (out && out.ok) delivered += 1;
    }

    res.json({
      message: delivered === teachers.rows.length
        ? 'Notified all ' + delivered + ' teacher(s) of this cohort.'
        : 'Notified ' + delivered + ' of ' + teachers.rows.length + ' teacher(s).',
      notified: delivered,
      teacher_count: teachers.rows.length,
    });
  } catch (error) {
    console.error('Notify doubt teachers error:', error);
    res.status(500).json({ error: 'Server error notifying teachers' });
  }
};
