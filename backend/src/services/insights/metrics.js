/**
 * Row metrics for the dashboard grids.
 *
 * A list row used to say who a person is; these functions answer how they are
 * doing, in a handful of set-based queries for a WHOLE page of ids rather than
 * one query per row. Every query is tenant-scoped, and every query is written
 * to tolerate missing history (a new student has no attendance, no snapshots,
 * no results) so a row never fails to render because a metric does not exist.
 */
'use strict';

const ATTENDANCE_WINDOW_DAYS = 60;

function blankStudentMetrics() {
  return {
    attendance_pct: null,
    classes_attended: 0,
    classes_applicable: 0,
    avg_score_pct: null,
    assessments_taken: 0,
    dues: 0,
    pending_amount: 0,
    credits_left: 0,
    risk: null,
    risk_delta: null,
    last_active: null,
    open_doubts: 0,
  };
}

const round1 = (v) => (v === null || v === undefined ? null : Math.round(Number(v) * 10) / 10);
const num = (v) => (v === null || v === undefined ? 0 : Number(v));

/**
 * Timestamps leave this service as ISO strings, never as `Date` objects.
 *
 * `GET /batches/:id/students` is wrapped in `filterContactInfo`, which walks the
 * response and rebuilds every object value with `{ ...value }`. A `Date` is
 * `typeof 'object'`, so it was silently flattened to `{}` — which made every
 * teacher's "Last active" read as never, while an admin (who bypasses that
 * middleware) saw the real date. A string survives the walk untouched, and every
 * consumer here already does `new Date(value)`.
 */
const iso = (v) => {
  if (v === null || v === undefined) return null;
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

/**
 * @param {object} db   pg pool or client
 * @param {number} tenantId
 * @param {Array<number|string>} ids  user ids
 * @param {object} [options]
 * @param {number|string} [options.batchId]  narrow every per-cohort signal to
 *   one batch. A teacher looking at cohort X wants X's attendance and X's dues,
 *   not the blend of every cohort the child has. Still ONE set of queries for
 *   the whole page of ids — the batch is only ever another predicate.
 * @returns {Promise<Map<number, object>>}
 */
async function studentMetrics(db, tenantId, ids, options = {}) {
  const out = new Map();
  const list = (ids || []).map(Number).filter((n) => Number.isFinite(n));
  if (list.length === 0) return out;
  list.forEach((id) => out.set(id, blankStudentMetrics()));

  // The batch predicate is only ever appended as its own placeholder, so a
  // caller that passes nothing keeps the exact SQL (and exact parameter list)
  // it sent before. `$n::int` is spelled out because an unreferenced or
  // type-less placeholder is a hard Postgres error, not a warning.
  const batchId = Number(options.batchId);
  const scoped = Number.isFinite(batchId) && batchId > 0;
  const tail = scoped ? [batchId] : [];

  const [attendance, scores, money, risk, activity, doubts] = await Promise.all([
    // Attendance over the window, per student: applicable classes in their
    // active batches vs classes they actually joined.
    db.query(
      `WITH mine AS (
         SELECT bs.student_id, bs.batch_id
           FROM batch_students bs
          WHERE bs.tenant_id = $1
            AND bs.student_id = ANY($2::bigint[])
            AND bs.status = 'active'
            ${scoped ? 'AND bs.batch_id = $4::int' : ''}
       ),
       applicable AS (
         SELECT m.student_id, COUNT(DISTINCT lc.id)::int AS total
           FROM mine m
           JOIN live_classes lc ON lc.batch_id = m.batch_id
          WHERE lc.tenant_id = $1
            AND lc.status IN ('completed', 'live')
            AND lc.scheduled_at >= NOW() - make_interval(days => $3)
          GROUP BY m.student_id
       ),
       attended AS (
         SELECT cp.user_id AS student_id, COUNT(DISTINCT cp.class_id)::int AS total
           FROM class_participants cp
           JOIN live_classes lc ON lc.id = cp.class_id
          WHERE lc.tenant_id = $1
            AND cp.user_id = ANY($2::bigint[])
            AND lc.scheduled_at >= NOW() - make_interval(days => $3)
            ${scoped ? 'AND lc.batch_id = $4::int' : ''}
          GROUP BY cp.user_id
       )
       SELECT a.student_id,
              a.total AS applicable,
              LEAST(COALESCE(t.total, 0), a.total) AS attended
         FROM applicable a
         LEFT JOIN attended t ON t.student_id = a.student_id`,
      [tenantId, list, ATTENDANCE_WINDOW_DAYS, ...tail]
    ),

    // Assessment average. `student_id` is the tenant boundary here — the ids
    // handed in already come from a tenant-scoped roster, and a student belongs
    // to exactly one institute — so this stays a per-student aggregate with no
    // batch narrowing (a child's scores are their scores).
    db.query(
      `SELECT ar.student_id,
              ROUND(AVG(ar.percentage)::numeric, 1) AS avg_pct,
              COUNT(*)::int AS taken
         FROM assessment_results ar
        WHERE ar.student_id = ANY($1::bigint[])
        GROUP BY ar.student_id`,
      [list]
    ),

    // Money and credits across every active enrolment (or one cohort, scoped).
    db.query(
      `SELECT student_id,
              COALESCE(SUM(due_amount), 0)     AS dues,
              COALESCE(SUM(remaining_units), 0) AS credits_left,
              COALESCE(SUM(pending_amount), 0)  AS pending_amount
         FROM batch_students
        WHERE tenant_id = $1 AND student_id = ANY($2::bigint[]) AND status = 'active'
          ${scoped ? 'AND batch_id = $3::int' : ''}
        GROUP BY student_id`,
      [tenantId, list, ...tail]
    ),

    // Latest risk snapshot plus the one before it, for the delta.
    db.query(
      `WITH latest AS (
         SELECT DISTINCT ON (student_id) student_id, score, captured_on
           FROM student_risk_snapshots
          WHERE tenant_id = $1 AND student_id = ANY($2::bigint[])
          ORDER BY student_id, captured_on DESC
       )
       SELECT l.student_id,
              l.score,
              (SELECT p.score
                 FROM student_risk_snapshots p
                WHERE p.tenant_id = $1
                  AND p.student_id = l.student_id
                  AND p.captured_on < l.captured_on
                ORDER BY p.captured_on DESC
                LIMIT 1) AS prev_score
         FROM latest l`,
      [tenantId, list]
    ),

    // Last activity = the most recent class they joined. (users has no
    // last_login column in this schema.) Deliberately NOT cohort-scoped: a
    // child who is active somewhere else is not "gone".
    db.query(
      `SELECT cp.user_id AS student_id, MAX(cp.joined_at) AS last_join
         FROM class_participants cp
        WHERE cp.user_id = ANY($1::bigint[])
        GROUP BY cp.user_id`,
      [list]
    ),

    db.query(
      `SELECT student_id, COUNT(*)::int AS open_doubts
         FROM batch_doubts
        WHERE tenant_id = $1 AND student_id = ANY($2::bigint[])
          AND status <> 'resolved'
          ${scoped ? 'AND batch_id = $3::int' : ''}
        GROUP BY student_id`,
      [tenantId, list, ...tail]
    ),
  ]);

  attendance.rows.forEach((r) => {
    const m = out.get(Number(r.student_id));
    if (!m) return;
    m.classes_applicable = Number(r.applicable) || 0;
    m.classes_attended = Number(r.attended) || 0;
    m.attendance_pct = m.classes_applicable > 0
      ? Math.round((m.classes_attended / m.classes_applicable) * 100)
      : null;
  });

  scores.rows.forEach((r) => {
    const m = out.get(Number(r.student_id));
    if (!m) return;
    m.avg_score_pct = round1(r.avg_pct);
    m.assessments_taken = Number(r.taken) || 0;
  });

  money.rows.forEach((r) => {
    const m = out.get(Number(r.student_id));
    if (!m) return;
    m.dues = num(r.dues);
    m.pending_amount = num(r.pending_amount);
    m.credits_left = num(r.credits_left);
  });

  risk.rows.forEach((r) => {
    const m = out.get(Number(r.student_id));
    if (!m) return;
    m.risk = round1(r.score);
    if (r.prev_score !== null && r.prev_score !== undefined) {
      m.risk_delta = Math.round((num(r.score) - num(r.prev_score)) * 10) / 10;
    }
  });

  activity.rows.forEach((r) => {
    const m = out.get(Number(r.student_id));
    if (m) m.last_active = iso(r.last_join);
  });

  doubts.rows.forEach((r) => {
    const m = out.get(Number(r.student_id));
    if (m) m.open_doubts = Number(r.open_doubts) || 0;
  });

  return out;
}

/**
 * Batch health for the cohort grid.
 * @returns {Promise<Map<number, object>>}
 */
async function batchMetrics(db, tenantId, ids) {
  const out = new Map();
  const list = (ids || []).map(Number).filter((n) => Number.isFinite(n));
  if (list.length === 0) return out;
  list.forEach((id) => out.set(id, {
    students: 0,
    attendance_pct: null,
    collection_pct: null,
    collected: 0,
    outstanding: 0,
    at_risk: 0,
    dues_students: 0,
    next_class_at: null,
    open_doubts: 0,
    avg_score_pct: null,
    scored_students: 0,
  }));

  const [enrolment, attendance, classes, doubts, scores] = await Promise.all([
    db.query(
      `SELECT batch_id,
              COUNT(*) FILTER (WHERE status = 'active')::int AS students,
              COUNT(*) FILTER (WHERE access_status = 'locked')::int AS at_risk,
              COUNT(*) FILTER (WHERE status = 'active' AND pending_amount > 0)::int AS dues_students,
              COALESCE(SUM(paid_amount) FILTER (WHERE status = 'active'), 0)        AS collected,
              COALESCE(SUM(due_amount)  FILTER (WHERE status = 'active'), 0)        AS outstanding,
              COALESCE(SUM(total_course_price) FILTER (WHERE status = 'active'), 0) AS expected
         FROM batch_students
        WHERE tenant_id = $1 AND batch_id = ANY($2::bigint[])
        GROUP BY batch_id`,
      [tenantId, list]
    ),

    // Attendance as seats filled: joins ÷ (classes held × active students).
    db.query(
      `WITH cls AS (
         SELECT lc.id, lc.batch_id
           FROM live_classes lc
          WHERE lc.tenant_id = $1 AND lc.batch_id = ANY($2::bigint[])
            AND lc.status IN ('completed', 'live')
            AND lc.scheduled_at >= NOW() - make_interval(days => $3)
       ),
       joined AS (
         SELECT c.batch_id, COUNT(cp.id)::int AS attended
           FROM cls c
           JOIN class_participants cp ON cp.class_id = c.id
          GROUP BY c.batch_id
       ),
       held AS (
         SELECT batch_id, COUNT(*)::int AS classes FROM cls GROUP BY batch_id
       )
       SELECT h.batch_id, h.classes, COALESCE(j.attended, 0) AS attended
         FROM held h
         LEFT JOIN joined j ON j.batch_id = h.batch_id`,
      [tenantId, list, ATTENDANCE_WINDOW_DAYS]
    ),

    db.query(
      `SELECT batch_id, MIN(scheduled_at) AS next_class_at
         FROM live_classes
        WHERE tenant_id = $1 AND batch_id = ANY($2::bigint[])
          AND status IN ('scheduled', 'live')
          AND scheduled_at >= NOW() - INTERVAL '2 hours'
        GROUP BY batch_id`,
      [tenantId, list]
    ),

    // Open doubts per cohort — the "what is this batch stuck on right now"
    // signal. One grouped scan, never one per batch.
    db.query(
      `SELECT batch_id, COUNT(*)::int AS open_doubts
         FROM batch_doubts
        WHERE tenant_id = $1 AND batch_id = ANY($2::bigint[])
          AND status <> 'resolved'
        GROUP BY batch_id`,
      [tenantId, list]
    ),

    // Cohort average score, and how many of the cohort produced one. The
    // denominator matters as much as the number: 78% from 2 of 40 students is
    // not a cohort result.
    db.query(
      `SELECT bs.batch_id,
              ROUND(AVG(ar.percentage)::numeric, 1) AS avg_pct,
              COUNT(DISTINCT ar.student_id)::int   AS scored_students
         FROM assessment_results ar
         JOIN batch_students bs
           ON bs.student_id = ar.student_id
          AND bs.tenant_id = ar.tenant_id
          AND bs.status = 'active'
        WHERE bs.tenant_id = $1 AND bs.batch_id = ANY($2::bigint[])
        GROUP BY bs.batch_id`,
      [tenantId, list]
    ),
  ]);

  enrolment.rows.forEach((r) => {
    const m = out.get(Number(r.batch_id));
    if (!m) return;
    m.students = Number(r.students) || 0;
    m.at_risk = Number(r.at_risk) || 0;
    m.dues_students = Number(r.dues_students) || 0;
    m.collected = num(r.collected);
    m.outstanding = num(r.outstanding);
    const expected = num(r.expected);
    m.collection_pct = expected > 0 ? Math.round((m.collected / expected) * 100) : null;
  });

  attendance.rows.forEach((r) => {
    const m = out.get(Number(r.batch_id));
    if (!m) return;
    const seats = (Number(r.classes) || 0) * (m.students || 0);
    m.attendance_pct = seats > 0 ? Math.round((Number(r.attended) / seats) * 100) : null;
  });

  classes.rows.forEach((r) => {
    const m = out.get(Number(r.batch_id));
    if (m) m.next_class_at = iso(r.next_class_at);
  });

  doubts.rows.forEach((r) => {
    const m = out.get(Number(r.batch_id));
    if (m) m.open_doubts = Number(r.open_doubts) || 0;
  });

  scores.rows.forEach((r) => {
    const m = out.get(Number(r.batch_id));
    if (!m) return;
    m.avg_score_pct = round1(r.avg_pct);
    m.scored_students = Number(r.scored_students) || 0;
  });

  return out;
}

module.exports = { studentMetrics, batchMetrics, ATTENDANCE_WINDOW_DAYS };
