'use strict';

/**
 * inboxController — the two "what needs me now" surfaces.
 *
 *   GET /assignments/teacher/inbox  → a teacher's after-class queue
 *   GET /admin/exceptions           → a director's daily exceptions
 *
 * Both are READ-ONLY. Acting on an item deep-links to the screen that already
 * owns the action, so no second write path is introduced and nothing here can
 * change money, attendance or grades.
 *
 * Scoping is in the query, never in the UI: a teacher is confined to the cohorts
 * they instruct or are assigned to, and every query is tenant-bounded. An admin
 * queue for a sub_admin is the same tenant-wide read they already have — the
 * client hides buckets their permission set cannot open, so a tile never bounces.
 */

const pool = require('../config/database');
const { tenantIdOf, isPrivileged } = require('../middleware/scope');

function isTeacher(user) {
  return user.role === 'teacher';
}

/** Assignments alias `a`: only the rows a teacher may act on. */
function assignmentScope(user, params) {
  if (!isTeacher(user)) return '';
  params.push(user.id);
  return ' AND (a.instructor_id = $' + params.length +
    ' OR a.batch_id IN (SELECT batch_id FROM batch_teachers WHERE teacher_id = $' + params.length + '))';
}

/** Batch-id scope for tables that carry `batch_id` directly (alias `d`). */
function batchScope(user, alias, params) {
  if (!isTeacher(user)) return '';
  params.push(user.id);
  return ' AND ' + alias + '.batch_id IN (SELECT batch_id FROM batch_teachers WHERE teacher_id = $' + params.length + ')';
}

function toNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

// ── GET /assignments/teacher/inbox ───────────────────────────────────────────
exports.teacherInbox = async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);

    const gradeParams = [tenantId];
    const gradeWhere = assignmentScope(req.user, gradeParams);
    const missingParams = [tenantId];
    const missingWhere = assignmentScope(req.user, missingParams);
    const doubtParams = [tenantId];
    const doubtWhere = batchScope(req.user, 'd', doubtParams);

    const [grading, missing, doubts] = await Promise.all([
      pool.query(
        `SELECT s.id AS submission_id,
                s.assignment_id,
                s.student_id,
                s.submitted_at,
                u.name AS student_name,
                u.roll_number,
                a.title AS assignment_title,
                a.max_score,
                a.batch_id,
                b.name AS batch_name
           FROM assignment_submissions s
           JOIN assignments a ON a.id = s.assignment_id
           JOIN batches b ON b.id = a.batch_id
           JOIN users u ON u.id = s.student_id
          WHERE s.tenant_id = $1
            AND s.grade IS NULL
            ${gradeWhere}
          ORDER BY s.submitted_at ASC
          LIMIT 60`,
        gradeParams
      ),
      pool.query(
        `SELECT a.id AS assignment_id,
                a.title,
                a.due_date,
                a.batch_id,
                b.name AS batch_name,
                COUNT(bs.student_id)::int AS expected,
                COUNT(s.id)::int AS submitted,
                ARRAY_AGG(u.name ORDER BY u.name) FILTER (WHERE s.id IS NULL) AS missing_names
           FROM assignments a
           JOIN batches b ON b.id = a.batch_id
           JOIN batch_students bs
             ON bs.batch_id = a.batch_id AND bs.status = 'active' AND bs.tenant_id = a.tenant_id
           JOIN users u ON u.id = bs.student_id
           LEFT JOIN assignment_submissions s
             ON s.assignment_id = a.id AND s.student_id = bs.student_id
          WHERE a.tenant_id = $1
            AND a.due_date IS NOT NULL
            AND a.due_date < NOW()
            AND a.due_date > NOW() - INTERVAL '21 days'
            ${missingWhere}
          GROUP BY a.id, a.title, a.due_date, a.batch_id, b.name
         HAVING COUNT(s.id) < COUNT(bs.student_id)
          ORDER BY a.due_date DESC
          LIMIT 20`,
        missingParams
      ),
      pool.query(
        `SELECT d.id,
                d.title,
                d.created_at,
                d.batch_id,
                b.name AS batch_name,
                u.name AS student_name
           FROM batch_doubts d
           JOIN batches b ON b.id = d.batch_id
           JOIN users u ON u.id = d.student_id
          WHERE d.tenant_id = $1
            AND d.status = 'open'
            ${doubtWhere}
          ORDER BY d.created_at ASC
          LIMIT 40`,
        doubtParams
      ),
    ]);

    const missingRows = missing.rows.map((row) => {
      const names = Array.isArray(row.missing_names) ? row.missing_names : [];
      return {
        assignment_id: row.assignment_id,
        title: row.title,
        due_date: row.due_date,
        batch_id: row.batch_id,
        batch_name: row.batch_name,
        expected: row.expected,
        submitted: row.submitted,
        missing_count: Math.max(0, row.expected - row.submitted),
        missing_names: names.slice(0, 6),
      };
    });

    res.json({
      to_grade: grading.rows,
      to_grade_count: grading.rows.length,
      missing: missingRows,
      missing_count: missingRows.reduce((sum, row) => sum + row.missing_count, 0),
      doubts: doubts.rows,
      doubts_count: doubts.rows.length,
      total: grading.rows.length + missingRows.reduce((sum, row) => sum + row.missing_count, 0) + doubts.rows.length,
    });
  } catch (error) {
    console.error('Teacher inbox error:', error);
    res.status(500).json({ error: 'Could not load your after-class inbox' });
  }
};

// ── GET /admin/exceptions ────────────────────────────────────────────────────
exports.adminExceptions = async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    if (!isPrivileged(req.user)) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    const [demos, locked, noTeacher, staleDoubts, lowCredits] = await Promise.all([
      pool.query(
        `SELECT id, full_name, phone, created_at, COUNT(*) OVER() AS total_count
           FROM demo_requests
          WHERE tenant_id = $1
            AND status = 'pending'
            AND deleted_at IS NULL
            AND created_at < NOW() - INTERVAL '24 hours'
          ORDER BY created_at ASC
          LIMIT 8`,
        [tenantId]
      ),
      pool.query(
        `SELECT bs.id,
                bs.student_id,
                bs.pending_amount,
                COUNT(*) OVER() AS total_count,
                u.name AS student_name,
                u.phone,
                b.name AS batch_name
           FROM batch_students bs
           JOIN users u ON u.id = bs.student_id
           JOIN batches b ON b.id = bs.batch_id
          WHERE bs.tenant_id = $1
            AND bs.access_status = 'locked'
            AND COALESCE(bs.pending_amount, 0) > 0
          ORDER BY bs.pending_amount DESC
          LIMIT 8`,
        [tenantId]
      ),
      pool.query(
        `SELECT lc.id, lc.title, lc.scheduled_at, b.name AS batch_name, COUNT(*) OVER() AS total_count
           FROM live_classes lc
           JOIN batches b ON b.id = lc.batch_id
          WHERE lc.tenant_id = $1
            AND lc.status = 'scheduled'
            AND lc.instructor_id IS NULL
            AND lc.scheduled_at BETWEEN NOW() AND NOW() + INTERVAL '7 days'
          ORDER BY lc.scheduled_at ASC
          LIMIT 8`,
        [tenantId]
      ),
      pool.query(
        `SELECT d.id, d.title, d.created_at, b.name AS batch_name, u.name AS student_name, COUNT(*) OVER() AS total_count
           FROM batch_doubts d
           JOIN batches b ON b.id = d.batch_id
           JOIN users u ON u.id = d.student_id
          WHERE d.tenant_id = $1
            AND d.status = 'open'
            AND d.created_at < NOW() - INTERVAL '24 hours'
          ORDER BY d.created_at ASC
          LIMIT 8`,
        [tenantId]
      ),
      pool.query(
        `SELECT bs.id,
                bs.student_id,
                bs.remaining_units,
                COUNT(*) OVER() AS total_count,
                u.name AS student_name,
                b.name AS batch_name
           FROM batch_students bs
           JOIN users u ON u.id = bs.student_id
           JOIN batches b ON b.id = bs.batch_id
          WHERE bs.tenant_id = $1
            AND bs.status = 'active'
            AND bs.access_status <> 'locked'
            AND bs.remaining_units <= 1
          ORDER BY bs.remaining_units ASC
          LIMIT 8`,
        [tenantId]
      ),
    ]);

    const moneyAtRisk = locked.rows.reduce((sum, row) => sum + toNumber(row.pending_amount), 0);

    const buckets = [
      {
        key: 'demos',
        label: 'Demos waiting over a day',
        helper: 'A lead that waits a day is a lost admission.',
        href: '/dashboard/demo-requests',
        count: toNumber(demos.rows[0] && demos.rows[0].total_count) || demos.rows.length,
        severity: 'warn',
        items: demos.rows.map((row) => ({
          title: row.full_name,
          subtitle: row.phone || 'No phone on file',
          meta: new Date(row.created_at).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short' }),
        })),
      },
      {
        key: 'locked_dues',
        label: 'Locked out on dues',
        helper: 'These students cannot enter class until the fee is settled.',
        href: '/dashboard/payments',
        count: toNumber(locked.rows[0] && locked.rows[0].total_count) || locked.rows.length,
        severity: 'bad',
        amount: moneyAtRisk,
        items: locked.rows.map((row) => ({
          title: row.student_name,
          subtitle: row.batch_name,
          meta: '₹' + toNumber(row.pending_amount).toLocaleString('en-IN'),
        })),
      },
      {
        key: 'no_teacher',
        label: 'Classes with no teacher',
        helper: 'Scheduled in the next 7 days with nobody assigned.',
        href: '/dashboard/classes',
        count: toNumber(noTeacher.rows[0] && noTeacher.rows[0].total_count) || noTeacher.rows.length,
        severity: 'warn',
        items: noTeacher.rows.map((row) => ({
          title: row.title,
          subtitle: row.batch_name,
          meta: new Date(row.scheduled_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }),
        })),
      },
      {
        key: 'doubts',
        label: 'Doubts unanswered for a day',
        helper: 'The student is stuck until someone replies.',
        href: '/dashboard/doubts',
        count: toNumber(staleDoubts.rows[0] && staleDoubts.rows[0].total_count) || staleDoubts.rows.length,
        severity: 'warn',
        items: staleDoubts.rows.map((row) => ({
          title: row.title,
          subtitle: row.student_name + ' · ' + row.batch_name,
          meta: new Date(row.created_at).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short' }),
        })),
      },
      {
        key: 'low_credits',
        label: 'About to run out of credits',
        helper: 'One class or fewer left — they lock out next session.',
        href: '/dashboard/users',
        count: toNumber(lowCredits.rows[0] && lowCredits.rows[0].total_count) || lowCredits.rows.length,
        severity: 'neutral',
        items: lowCredits.rows.map((row) => ({
          title: row.student_name,
          subtitle: row.batch_name,
          meta: toNumber(row.remaining_units).toFixed(0) + ' left',
        })),
      },
    ];

    res.json({
      buckets: buckets.filter((bucket) => bucket.count > 0),
      total: buckets.reduce((sum, bucket) => sum + bucket.count, 0),
      money_at_risk: moneyAtRisk,
    });
  } catch (error) {
    console.error('Admin exceptions error:', error);
    res.status(500).json({ error: "Could not load today's exceptions" });
  }
};
