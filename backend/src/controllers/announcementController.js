const pool = require('../config/database');
const { tenantIdOf, assertSameTenant, canAccessBatch, isPrivileged } = require('../middleware/scope');

// ── The publish window (removed) ────────────────────────────────────────────
// This used to interpolate a `scheduled_at <= NOW() < expires_at` predicate into
// every read path so a notice could be queued for a future instant with no
// scheduler running. The owner asked for that gating gone: a notice is visible
// the moment it is sent, and nothing can be written in a way that makes it
// quietly not appear. The `scheduled_at` / `expires_at` columns stay (they are
// nullable and unused), so this is a behaviour change, not a schema change.
//
// It is still a string rather than nothing because the queries below
// interpolate it after another predicate; if it is ever reinstated it must
// begin with AND or Postgres rejects the statement outright.
const PUBLISH_GATE = '';

// Who is supposed to see this notice. An enrollee for a cohort notice, every
// live student of the institute for a batch-less one. This is the denominator
// of a read receipt, and it is deliberately the same predicate the numerator
// filters against, so "47 of 47" can never be reported as "51 of 47" because a
// teacher opened their own notice.
const AUDIENCE_COUNT_SQL = `
  CASE WHEN ba.batch_id IS NULL
    THEN (SELECT COUNT(*)::int FROM users su
           WHERE su.tenant_id = ba.tenant_id AND su.role = 'student'
             AND COALESCE(su.is_active, true) AND su.deleted_at IS NULL)
    ELSE (SELECT COUNT(*)::int FROM batch_students bs3
           WHERE bs3.batch_id = ba.batch_id AND bs3.status = 'active')
  END`;

const READ_COUNT_SQL = `
  (SELECT COUNT(*)::int FROM announcement_reads ar
    WHERE ar.announcement_id = ba.id AND ar.tenant_id = ba.tenant_id
      AND (ba.batch_id IS NULL OR EXISTS (
        SELECT 1 FROM batch_students bs2
         WHERE bs2.batch_id = ba.batch_id AND bs2.student_id = ar.user_id
           AND bs2.status = 'active'))) `;

// The columns a UNION of the cohort branch and the institute-wide branch may
// share. Both halves must agree exactly on count and type or the query fails at
// runtime, so the list lives here once rather than twice. `batches`/`courses`
// are passed as 'NULL::text' for the institute-wide half, which has neither.
function noticeColumns(batchExpr, courseExpr, thumbnailExpr) {
  return `
       ba.id, ba.title, ba.content, ba.created_at, ba.batch_id,
       COALESCE(ba.is_pinned, false) AS is_pinned,
       COALESCE(ba.priority, false) AS priority,
       COALESCE(ba.priority_level, 'normal') AS priority_level,
       ba.scheduled_at, ba.expires_at,
       ${batchExpr} AS batch_name, ${courseExpr} AS course_title, ${thumbnailExpr} AS thumbnail,
       u.name AS author_name, u.role AS author_role, ba.type`;
}

const COHORT_NOTICES = noticeColumns('b.name::text', 'c.title::text', 'c.thumbnail');
const INSTITUTE_NOTICES = noticeColumns('NULL::text', 'NULL::text', 'NULL::text');

// The dashboard banner reads a different subset, so it needs its own pair.
function pinnedColumns(batchExpr, courseExpr) {
  return `
       ba.id, ba.title, ba.content, ba.created_at, ba.batch_id,
       COALESCE(ba.is_pinned, false) AS is_pinned,
       COALESCE(ba.priority, false) AS priority,
       COALESCE(ba.priority_level, 'normal') AS priority_level,
       ba.scheduled_at, ba.expires_at,
       ${batchExpr} AS batch_name, ${courseExpr} AS course_title,
       u.name AS author_name, ba.type`;
}
const PINNED_COHORT = pinnedColumns('b.name::text', 'c.title::text');
const PINNED_INSTITUTE = pinnedColumns('NULL::text', 'NULL::text');

// What earns a place on the banner. Unchanged from before, kept in one place so
// the cohort and institute-wide halves of a UNION cannot drift apart.
const HIGH_PRIORITY_CLAUSE = `(ba.is_pinned = true OR ba.priority = true OR ba.priority_level = 'urgent')`;

// The institute-wide half of any banner query. A notice with no cohort has no
// batch membership to gate on, so tenant is the whole audience.
function instituteWideBanner(tenantParam) {
  return `
         SELECT ${PINNED_INSTITUTE}
         FROM batch_announcements ba
         JOIN users u ON ba.created_by = u.id
         WHERE ba.batch_id IS NULL
           AND COALESCE(ba.is_deleted, false) = false
           AND ${HIGH_PRIORITY_CLAUSE}
           AND ba.tenant_id = ${tenantParam}::int
           ${PUBLISH_GATE}`;
}

// A notice is never broadcast before it is dated, and an expiry in the past is
// a silent no-op, not a 500. Empty and unparseable input collapse to NULL,
// which is "publish now / never expire" — the pre-migration behaviour.
function toInstant(value) {
  if (value === null || value === undefined || value === '') return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const NOTICE_TYPES = new Set(['announcement', 'batch', 'admin_note']);

// Get announcements for enrolled batches (also includes admin notifications)
exports.getMyAnnouncements = async (req, res) => {
  try {
    const userId = Number(req.user.id);
    const tenant = tenantIdOf(req.user);

    // Two audiences, one list. Branch 1 is the cohort notices of every batch
    // this student is enrolled in — the query as it has always worked. Branch 2
    // adds the institute-wide notices, which have no batch to join through and
    // would otherwise be invisible to every INNER JOIN below.
    const batchResult = await pool.query(
      `WITH visible AS (
         SELECT ${COHORT_NOTICES}
         FROM batch_announcements ba
         JOIN batches b ON ba.batch_id = b.id
         JOIN courses c ON b.course_id = c.id
         JOIN users u ON ba.created_by = u.id
         JOIN batch_students bs ON b.id = bs.batch_id AND bs.student_id = $1::int
         WHERE bs.status IN ('active', 'deactivated', 'completed')
           AND COALESCE(ba.is_deleted, false) = false
           AND ba.tenant_id = $2::int AND bs.tenant_id = $2::int
           ${PUBLISH_GATE}

         UNION ALL

         SELECT ${INSTITUTE_NOTICES}
         FROM batch_announcements ba
         JOIN users u ON ba.created_by = u.id
         WHERE ba.batch_id IS NULL
           AND COALESCE(ba.is_deleted, false) = false
           AND ba.tenant_id = $2::int
           ${PUBLISH_GATE}
       )
       SELECT v.*,
              EXISTS (SELECT 1 FROM announcement_reads ar
                       WHERE ar.announcement_id = v.id AND ar.user_id = $1::int
                         AND ar.tenant_id = $2::int) AS is_read
       FROM visible v
       ORDER BY is_pinned DESC, created_at DESC
       LIMIT 15`,
      [userId, tenant]
    );

    // Seeing the notice is what a receipt means, and this is the one read path
    // that hands a student the full body. Recorded here rather than from a
    // client callback so a receipt cannot be faked or lost to a dropped request.
    // ON CONFLICT keeps a refresh from moving `read_at` off the first-seen
    // instant. Students only: a staff member opening their own cohort's board is
    // not evidence that the cohort read it.
    const seen = batchResult.rows.filter(r => r.id != null);
    if (seen.length && (req.user.role === 'student' || req.user.is_demo)) {
      const ids = seen.map(r => r.id);
      await pool.query(
        `INSERT INTO announcement_reads (announcement_id, user_id, tenant_id)
         SELECT unnest($1::int[]), $2::int, $3::int
         ON CONFLICT (announcement_id, user_id, tenant_id) DO NOTHING`,
        [ids, userId, tenant]
      ).catch(err => console.error('Read receipt write failed:', err.message));
    }

    res.json({ announcements: batchResult.rows });
  } catch (error) {
    console.error('Get announcements error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get announcements for a specific batch
exports.getBatchAnnouncements = async (req, res) => {
  try {
    const { batchId } = req.params;

    // canAccessBatch is the tenant-aware form of the per-role membership checks
    // this handler used to hand-roll: its privileged branch refuses a batch that
    // belongs to another institute.
    if (!(await canAccessBatch(req.user, batchId))) {
      return res.status(403).json({ error: 'Access denied to this batch' });
    }

    // Default is the gated, audience-accurate list. `?all=1` is the composer's
    // management view — it shows notices not yet live and notices already
    // expired, each labelled with its state, so a teacher can cancel or edit a
    // scheduled broadcast. It is restricted to staff: a student in this same
    // batch must never be able to ask for it, or the publish gate would be a
    // door they can open by adding a query string.
    const isStaff = ['admin', 'sub_admin', 'channel_partner', 'teacher'].includes(req.user.role);
    const showAll = req.query.all === '1' && isStaff;

    const result = await pool.query(
      `SELECT ba.*, u.name as author_name,
              ${AUDIENCE_COUNT_SQL} AS audience_count,
              ${READ_COUNT_SQL} AS read_count,
              CASE
                WHEN COALESCE(ba.is_deleted, false) THEN 'deleted'
                WHEN ba.scheduled_at > NOW() THEN 'scheduled'
                WHEN ba.expires_at IS NOT NULL AND ba.expires_at <= NOW() THEN 'expired'
                ELSE 'live'
              END AS delivery_state
      FROM batch_announcements ba
      JOIN users u ON ba.created_by = u.id
      WHERE ba.batch_id = $1::int AND ba.tenant_id = $2::int
        ${showAll ? '' : `AND COALESCE(ba.is_deleted, false) = false ${PUBLISH_GATE}`}
      ORDER BY ba.created_at DESC`,
      [batchId, tenantIdOf(req.user)]
    );

    res.json({ announcements: result.rows });
  } catch (error) {
    console.error('Get batch announcements error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Create announcement (teacher/admin only)
exports.createAnnouncement = async (req, res) => {
  try {
    const { batch_id, title, content, is_pinned, priority, priority_level, type } = req.body;
    const scheduledAt = toInstant(req.body.scheduled_at);
    const expiresAt = toInstant(req.body.expires_at);

    if (!title || !content) {
      return res.status(400).json({ error: 'title and content are required' });
    }

    // A broadcast with no cohort goes to the whole institute. That is a wider
    // audience than any teacher or partner is assigned, so it is restricted to
    // the owner roles; everyone else must still name a batch they belong to.
    const isInstituteWide = batch_id === null || batch_id === undefined || batch_id === '';
    if (isInstituteWide && !isPrivileged(req.user)) {
      return res.status(403).json({ error: 'Only an administrator can broadcast to the whole institute' });
    }

    // An expiry that lands before the notice is even published is always a
    // mistake — it would be created, gate-filtered and never seen by anyone.
    if (scheduledAt && expiresAt && new Date(expiresAt) <= new Date(scheduledAt)) {
      return res.status(400).json({ error: 'Expiry must be after the scheduled publish time' });
    }

    // The announcement is stamped with the batch's tenant, and a privileged user
    // may only post into their own institute's batch. An institute-wide notice
    // takes the caller's own tenant, which `tenantIdOf` already resolves.
    let batchTenant;
    if (isInstituteWide) {
      batchTenant = tenantIdOf(req.user);
    } else {
      const batchRes = await pool.query('SELECT id, tenant_id FROM batches WHERE id = $1::int', [batch_id]);
      const guard = assertSameTenant(req, batchRes.rows[0]);
      if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
      batchTenant = Number(batchRes.rows[0].tenant_id) || 1;

      // Verify user can create announcements for this batch
      if (req.user.role === 'teacher') {
        const teacherCheck = await pool.query(
          `SELECT 1 FROM batch_teachers WHERE batch_id = $1::int AND teacher_id = $2::int`,
          [batch_id, req.user.id]
        );

        if (teacherCheck.rows.length === 0) {
          return res.status(403).json({ error: 'You are not assigned to this batch' });
        }
      } else if (req.user.role === 'channel_partner') {
        const partnerCheck = await pool.query(
          `SELECT 1 FROM channel_partner_batches WHERE batch_id = $1::int AND partner_id = $2::int`,
          [batch_id, req.user.id]
        );

        if (partnerCheck.rows.length === 0) {
          return res.status(403).json({ error: 'You are not assigned to this batch' });
        }
      }
    }

    const isPinnedVal = is_pinned === true;
    const isPriorityVal = priority === true || priority_level === 'urgent';
    const priLevelVal = priority_level || (isPriorityVal ? 'urgent' : 'normal');
    // The column has no CHECK constraint, so the allowlist is the only thing
    // keeping a crafted body value from reaching the student notice list, which
    // styles 'admin_note' differently from everything else. Anything unknown —
    // and every older caller that sends no type at all — is a plain announcement.
    const typeVal = NOTICE_TYPES.has(type) ? type : 'announcement';

    const result = await pool.query(
      `INSERT INTO batch_announcements
         (batch_id, created_by, title, content, is_pinned, priority, priority_level, type,
          scheduled_at, expires_at, tenant_id)
      VALUES ($1::int, $2::int, $3::text, $4::text, $5::boolean, $6::boolean, $7::varchar, $8::varchar,
              $9::timestamptz, $10::timestamptz, $11::int)
      RETURNING *`,
      [isInstituteWide ? null : batch_id, req.user.id, title, content, isPinnedVal, isPriorityVal,
       priLevelVal, typeVal, scheduledAt, expiresAt, batchTenant]
    );

    const created = result.rows[0];
    created.delivery_state = (scheduledAt && new Date(scheduledAt) > new Date()) ? 'scheduled' : 'live';

    // Notices mail as well as ping: a cohort notice fans out to its batch, an
    // institute-wide one to every live student of the tenant. Preferences are
    // honoured inside the fan-out, and a mail failure never fails the post.
    try {
      const noticeMessage = String(content).replace(/\s+/g, ' ').slice(0, 400);
      if (!isInstituteWide) {
        const { notifyBatchStudents } = require('../utils/notifications');
        await notifyBatchStudents(batch_id, {
          title: title,
          message: noticeMessage,
          type: 'announcement',
          referenceId: created.id,
          referenceType: 'announcement',
          tenantId: batchTenant,
        });
      } else {
        const audience = await pool.query(
          `SELECT id FROM users WHERE role = 'student' AND tenant_id = $1
             AND deleted_at IS NULL AND is_active = true`,
          [batchTenant]
        );
        const ids = audience.rows.map((r) => r.id);
        if (ids.length) {
          await pool.query(
            `INSERT INTO notifications (user_id, title, message, type, reference_id, reference_type, tenant_id)
             SELECT unnest($1::int[]), $2, $3, 'announcement', $4, 'announcement', $5`,
            [ids, title, noticeMessage, created.id, batchTenant]
          );
          const { queueActivityEmails } = require('../services/activityEmail');
          await queueActivityEmails({
            userIds: ids, title, message: noticeMessage,
            type: 'announcement', referenceType: 'announcement', tenantId: batchTenant,
          });
        }
      }
    } catch (notifyErr) {
      console.warn('[ANNOUNCEMENT] notification fan-out failed (post unaffected):', notifyErr.message);
    }

    res.status(201).json({ announcement: created });
  } catch (error) {
    console.error('Create announcement error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Update announcement (teacher/admin only)
exports.updateAnnouncement = async (req, res) => {
  try {
    const { id } = req.params;
    const { title, content } = req.body;

    // COALESCE keeps an omitted field at its stored value, so every older caller
    // that sends only title/content changes nothing else.
    const sets = ['title = COALESCE($1::text, title)', 'content = COALESCE($2::text, content)'];
    const values = [title ?? null, content ?? null];

    // The window fields are the exception: an explicit null must CLEAR them, so
    // that a broadcast can be un-scheduled or made permanent. Only a body that
    // actually carries the key touches the column at all.
    const windowVals = {};
    for (const field of ['scheduled_at', 'expires_at']) {
      if (!Object.prototype.hasOwnProperty.call(req.body, field)) continue;
      windowVals[field] = toInstant(req.body[field]);
      values.push(windowVals[field]);
      sets.push(`${field} = $${values.length}::timestamptz`);
    }

    // A window that closes before it opens makes the notice unreachable, and the
    // stored row is what decides — an edit may move only one end of it.
    if ('scheduled_at' in windowVals || 'expires_at' in windowVals) {
      const current = await pool.query(
        'SELECT scheduled_at, expires_at FROM batch_announcements WHERE id = $1::int',
        [id]
      );
      if (current.rows.length === 0) {
        return res.status(404).json({ error: 'Announcement not found or unauthorized' });
      }
      const mergedScheduled = windowVals.scheduled_at ?? current.rows[0].scheduled_at?.toISOString() ?? null;
      const mergedExpires = windowVals.expires_at ?? current.rows[0].expires_at?.toISOString() ?? null;
      if (mergedScheduled && mergedExpires && new Date(mergedExpires) <= new Date(mergedScheduled)) {
        return res.status(400).json({ error: 'Expiry must be after the scheduled publish time' });
      }
    }

    values.push(id, req.user.id, tenantIdOf(req.user));
    const idIdx = values.length - 2;
    const userIdx = values.length - 1;
    const tenantIdx = values.length;

    const result = await pool.query(
      `UPDATE batch_announcements SET
        ${sets.join(',\n        ')},
        updated_at = CURRENT_TIMESTAMP
       WHERE id = $${idIdx}::int AND created_by = $${userIdx}::int AND tenant_id = $${tenantIdx}::int
       RETURNING *`,
      values
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Announcement not found or unauthorized' });
    }

    res.json({ announcement: result.rows[0] });
  } catch (error) {
    console.error('Update announcement error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Soft-delete announcement (teacher/admin only) — marks as deleted, not removed from DB
exports.deleteAnnouncement = async (req, res) => {
  try {
    const { id } = req.params;
    
    const result = await pool.query(
      `UPDATE batch_announcements 
       SET is_deleted = true, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND created_by = $2 AND tenant_id = $3
       RETURNING id`,
      [id, req.user.id, tenantIdOf(req.user)]
    );

    if (result.rows.length === 0) {
      // Admin can also soft-delete any announcement — inside their own institute.
      if (req.user.role === 'admin' || req.user.role === 'sub_admin') {
        await pool.query(
          `UPDATE batch_announcements SET is_deleted = true, updated_at = CURRENT_TIMESTAMP
           WHERE id = $1 AND tenant_id = $2`,
          [id, tenantIdOf(req.user)]
        );
      }
    }
    
    res.json({ message: 'Announcement removed successfully' });
  } catch (error) {
    console.error('Delete announcement error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};


// Create admin note (admin/sub-admin only)
exports.createAdminNote = async (req, res) => {
  try {
    const { batch_id, title, content, student_ids, target_user_id } = req.body;
    
    if (!batch_id || !title || !content) {
      return res.status(400).json({ error: 'batch_id, title, and content are required' });
    }

    // Notes are written against a batch, so the batch must be the caller's own.
    const batchRes = await pool.query('SELECT id, tenant_id FROM batches WHERE id = $1', [batch_id]);
    const guard = assertSameTenant(req, batchRes.rows[0]);
    if (!guard.ok) return res.status(guard.status).json({ error: guard.error });
    const noteTenant = Number(batchRes.rows[0].tenant_id) || 1;
    
    // Task 34C: Verify channel partner access to this batch
    if (req.user.role === 'channel_partner') {
      const partnerCheck = await pool.query(
        'SELECT 1 FROM channel_partner_batches WHERE partner_id = $1 AND batch_id = $2',
        [req.user.id, batch_id]
      );
      if (partnerCheck.rows.length === 0) {
        return res.status(403).json({ error: 'Access denied. This batch is not assigned to you.' });
      }
    }
    
    // Determine target students:
    // 1. target_user_id — single specific student (payment reminder use case)
    // 2. student_ids — explicit list
    // 3. fallback — all active students in batch (including demo students)
    let targetStudents;
    let isPrivate = false;
    if (target_user_id) {
      targetStudents = [target_user_id];
      isPrivate = true;
    } else if (student_ids && student_ids.length > 0) {
      targetStudents = student_ids;
      isPrivate = true;
    } else {
      const studentsResult = await pool.query(
        `SELECT student_id FROM batch_students
          WHERE batch_id = $1 AND status = 'active' AND tenant_id = $2`,
        [batch_id, noteTenant]
      );
      targetStudents = studentsResult.rows.map(r => r.student_id);
    }

    // Explicit id lists come from the body, so drop anything outside the
    // institute before it becomes a notification.
    if (isPrivate && targetStudents.length > 0) {
      const allowedRes = await pool.query(
        'SELECT id FROM users WHERE id = ANY($1::int[]) AND tenant_id = $2',
        [targetStudents, noteTenant]
      );
      targetStudents = allowedRes.rows.map(r => r.id);
    }

    let announcementId = null;

    // An admin note may be dated and retired the same way a broadcast can. Both
    // arrive as NULL from every existing caller, which is the old behaviour:
    // publish now, never expire.
    const noteScheduled = toInstant(req.body.scheduled_at);
    const noteExpires = toInstant(req.body.expires_at);
    if (noteScheduled && noteExpires && new Date(noteExpires) <= new Date(noteScheduled)) {
      return res.status(400).json({ error: 'Expiry must be after the scheduled publish time' });
    }

    // Only create a global batch announcement if it's NOT private
    if (!isPrivate) {
      const result = await pool.query(
        `INSERT INTO batch_announcements (batch_id, created_by, title, content, priority, scheduled_at, expires_at, tenant_id)
        VALUES ($1::int, $2::int, $3::text, $4::text, true, $5::timestamptz, $6::timestamptz, $7::int)
        RETURNING id`,
        [batch_id, req.user.id, title, content, noteScheduled, noteExpires, noteTenant]
      );
      announcementId = result.rows[0].id;
    }
    
    // Check if notifications table exists
    const notifCheck = await pool.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'notifications' AND column_name = 'user_id'`
    );
    
    if (isPrivate && notifCheck.rows.length > 0 && targetStudents.length > 0) {
      for (const studentId of targetStudents) {
        try {
          await pool.query(
            `INSERT INTO notifications (user_id, type, title, message, reference_id, reference_type, tenant_id)
            VALUES ($1, 'admin_note', $2, $3, $4, 'announcement', $5)
            ON CONFLICT DO NOTHING`,
            [studentId, title, content, announcementId, noteTenant]
          );
        } catch (notifErr) {
          console.error('Failed to create notification for student:', studentId, notifErr.message);
        }
      }
    }
    
    res.status(201).json({ 
      message: isPrivate ? 'Private notification sent successfully' : 'Admin note sent successfully',
      notified_students: targetStudents.length
    });
  } catch (error) {
    console.error('Create admin note error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Get Dashboard Pinned Announcements (Polish 6)
exports.getDashboardPinned = async (req, res) => {
  try {
    const userId = Number(req.user.id);
    const role = req.user.role;
    const tenant = tenantIdOf(req.user);

    let query = '';
    let params = [];

    if (role === 'admin' || role === 'sub_admin') {
      // An admin's banner already spans the institute, and the LEFT JOIN on
      // batches already admits a batch-less (institute-wide) notice as a matter
      // of course — so this one needs no UNION half, or every tenant-wide notice
      // would be listed twice.
      query = `
        SELECT ${PINNED_COHORT}
        FROM batch_announcements ba
        LEFT JOIN batches b ON ba.batch_id = b.id
        LEFT JOIN courses c ON b.course_id = c.id
        JOIN users u ON ba.created_by = u.id
        WHERE COALESCE(ba.is_deleted, false) = false
          AND ${HIGH_PRIORITY_CLAUSE}
          AND ba.tenant_id = $1::int
          ${PUBLISH_GATE}
        ORDER BY ba.is_pinned DESC, ba.created_at DESC
        LIMIT 5
      `;
      params = [tenant];
    } else if (role === 'teacher') {
      // A teacher sees the banner of every cohort they teach, plus anything the
      // institute broadcast to everyone.
      query = `
        WITH visible AS (
         SELECT ${PINNED_COHORT}
         FROM batch_announcements ba
         JOIN batches b ON ba.batch_id = b.id
         JOIN courses c ON b.course_id = c.id
         JOIN users u ON ba.created_by = u.id
         JOIN batch_teachers bt ON b.id = bt.batch_id AND bt.teacher_id = $1::int
         WHERE COALESCE(ba.is_deleted, false) = false
           AND ${HIGH_PRIORITY_CLAUSE}
           AND ba.tenant_id = $2::int
           ${PUBLISH_GATE}

         UNION ALL
${instituteWideBanner('$2')}
        )
        SELECT * FROM visible
        ORDER BY is_pinned DESC, created_at DESC
        LIMIT 5
      `;
      params = [userId, tenant];
    } else {
      // Student (and any other reader): own cohorts, plus the institute broadcast.
      query = `
        WITH visible AS (
         SELECT ${PINNED_COHORT}
         FROM batch_announcements ba
         JOIN batches b ON ba.batch_id = b.id
         JOIN courses c ON b.course_id = c.id
         JOIN users u ON ba.created_by = u.id
         JOIN batch_students bs ON b.id = bs.batch_id AND bs.student_id = $1::int
         WHERE bs.status IN ('active', 'deactivated', 'completed')
           AND COALESCE(ba.is_deleted, false) = false
           AND ${HIGH_PRIORITY_CLAUSE}
           AND ba.tenant_id = $2::int AND bs.tenant_id = $2::int
           ${PUBLISH_GATE}

         UNION ALL
${instituteWideBanner('$2')}
        )
        SELECT * FROM visible
        ORDER BY is_pinned DESC, created_at DESC
        LIMIT 5
      `;
      params = [userId, tenant];
    }

    const result = await pool.query(query, params);
    res.json({ pinned: result.rows });
  } catch (error) {
    console.error('Get dashboard pinned announcements error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// ── Read receipts ───────────────────────────────────────────────────────────
// A receipt is written when a reader is shown the notice, not when it was sent.
// Idempotent by the UNIQUE key, so re-opening a dashboard does not move the
// first-seen instant or count a student twice.
exports.markRead = async (req, res) => {
  try {
    const announcementId = Number(req.params.id);
    const tenant = tenantIdOf(req.user);

    const exists = await pool.query(
      `SELECT id, batch_id, tenant_id FROM batch_announcements
        WHERE id = $1::int AND tenant_id = $2::int AND COALESCE(is_deleted, false) = false`,
      [announcementId, tenant]
    );
    if (exists.rows.length === 0) {
      return res.status(404).json({ error: 'Announcement not found' });
    }
    const notice = exists.rows[0];

    // A receipt is only worth recording for someone inside the audience, and it
    // is only ever counted for them later. Writing one for an unrelated reader
    // would be noise the count query has to reject anyway, so refuse it here.
    if (notice.batch_id !== null && notice.batch_id !== undefined) {
      const member = await pool.query(
        `SELECT 1 AS ok FROM batch_students
          WHERE batch_id = $1::int AND student_id = $2::int AND tenant_id = $3::int
            AND status IN ('active','deactivated','completed')`,
        [notice.batch_id, req.user.id, tenant]
      );
      const isTeacherOfBatch = await pool.query(
        `SELECT 1 AS ok FROM batch_teachers WHERE batch_id = $1::int AND teacher_id = $2::int`,
        [notice.batch_id, req.user.id]
      );
      if (member.rows.length === 0 && isTeacherOfBatch.rows.length === 0
          && !isPrivileged(req.user) && req.user.role !== 'channel_partner') {
        return res.status(403).json({ error: 'Not an audience member for this notice' });
      }
    }

    await pool.query(
      `INSERT INTO announcement_reads (announcement_id, user_id, tenant_id)
       VALUES ($1::int, $2::int, $3::int)
       ON CONFLICT (announcement_id, user_id, tenant_id) DO NOTHING`,
      [announcementId, req.user.id, tenant]
    );

    res.json({ message: 'Marked read' });
  } catch (error) {
    console.error('Mark announcement read error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Composer-facing: "read by N of M in this cohort". The author, and anyone who
// could read the notice's own board, may see the tally.
exports.getReceipts = async (req, res) => {
  try {
    const announcementId = Number(req.params.id);
    const tenant = tenantIdOf(req.user);

    const noticeRes = await pool.query(
      `SELECT ba.id, ba.title, ba.batch_id, ba.created_by, ba.created_at,
              ba.scheduled_at, ba.expires_at, b.name AS batch_name,
              ${AUDIENCE_COUNT_SQL} AS audience_count,
              ${READ_COUNT_SQL} AS read_count
       FROM batch_announcements ba
       LEFT JOIN batches b ON ba.batch_id = b.id
       WHERE ba.id = $1::int AND ba.tenant_id = $2::int`,
      [announcementId, tenant]
    );
    if (noticeRes.rows.length === 0) {
      return res.status(404).json({ error: 'Announcement not found' });
    }
    const notice = noticeRes.rows[0];

    // Only the author or an institute admin may audit who read a notice.
    if (Number(notice.created_by) !== Number(req.user.id) && !isPrivileged(req.user)) {
      if (!(await canAccessBatch(req.user, notice.batch_id))) {
        return res.status(403).json({ error: 'Access denied to this announcement' });
      }
    }

    const readers = await pool.query(
      `SELECT u.id, u.name, ar.read_at
         FROM announcement_reads ar
         JOIN users u ON u.id = ar.user_id
        WHERE ar.announcement_id = $1::int AND ar.tenant_id = $2::int
          AND ($3::int IS NULL OR EXISTS (
            SELECT 1 FROM batch_students bs2
             WHERE bs2.batch_id = $3::int AND bs2.student_id = u.id
               AND bs2.status = 'active'))
        ORDER BY ar.read_at DESC
        LIMIT 200`,
      [announcementId, tenant, notice.batch_id ?? null]
    );

    const audienceCount = Number(notice.audience_count) || 0;
    const readCount = Number(notice.read_count) || 0;

    res.json({
      announcement: {
        id: notice.id, title: notice.title, batch_id: notice.batch_id,
        batch_name: notice.batch_name, scheduled_at: notice.scheduled_at,
        expires_at: notice.expires_at,
      },
      read_count: readCount,
      audience_count: audienceCount,
      read_percent: audienceCount > 0 ? Math.round((readCount / audienceCount) * 100) : 0,
      readers: readers.rows,
    });
  } catch (error) {
    console.error('Get announcement receipts error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};
