'use strict';

/**
 * analyticsService.js — institute-level analytics reads + snapshot rollup.
 *
 * All queries are PRE-AGGREGATED (COUNT/SUM/AVG in SQL, capped with LIMIT) so
 * no endpoint ever hydrates a full table. Tenant scoping comes from the caller
 * via tenantId (routes/analytics.js uses tenantClause/tenantIdOf).
 *
 * Indexes relied on (all exist): idx_payments_tenant, idx_batch_students_tenant,
 * idx_batches_tenant, idx_live_classes_tenant, idx_attempts_tenant,
 * idx_saved_views_tenant, idx_metric_snapshots_lookup.
 *
 * Snapshot cron (UTC, daily revenue + enrolment rollup):
 *   5 0 * * * cd /app/backend && node -e "require('./src/services/analyticsService').rollupSnapshots(require('./src/config/database'))"
 */

const pool = require('../config/database');
const rules = require('./features/analyticsRules');

const q = (db, sql, params) => (db || pool).query(sql, params);

// ── overview ─────────────────────────────────────────────────────────────────

/**
 * One-screen institute pulse: headcounts, money, attendance, completion +
 * revenue sparkline (prefers metric_snapshots, falls back to live payments).
 */
async function getOverview(tenantId, { days = 30 } = {}, db = pool) {
  const d = Math.min(365, Math.max(1, Number(days) || 30));
  const head = await q(db,
    `SELECT
       (SELECT COUNT(*)::int FROM users WHERE tenant_id = $1 AND role = 'student') AS students,
       (SELECT COUNT(*)::int FROM batch_students WHERE tenant_id = $1 AND status = 'active') AS active_enrolments,
       (SELECT COUNT(*)::int FROM batches WHERE tenant_id = $1 AND deleted_at IS NULL AND is_active) AS active_batches,
       (SELECT COUNT(*)::int FROM live_classes WHERE tenant_id = $1 AND status = 'completed') AS classes_held,
       (SELECT COALESCE(SUM(amount), 0) FROM payments WHERE tenant_id = $1 AND payment_status = 'completed') AS revenue_total,
       (SELECT COALESCE(SUM(amount), 0) FROM payments WHERE tenant_id = $1 AND payment_status = 'completed'
          AND payment_date >= NOW() - ($2::int * INTERVAL '1 day')) AS revenue_window,
       (SELECT COUNT(*)::int FROM batch_students WHERE tenant_id = $1 AND status = 'active'
          AND enrolled_at >= NOW() - ($2::int * INTERVAL '1 day')) AS new_enrolments,
       (SELECT ROUND(AVG(progress), 1) FROM batch_students WHERE tenant_id = $1 AND status = 'active') AS avg_completion_pct`,
    [tenantId, d]);
  const att = await q(db,
    `SELECT COUNT(*)::int AS held,
            COUNT(*) FILTER (WHERE cp.joined_at IS NOT NULL)::int AS attended
       FROM live_classes lc
       LEFT JOIN class_participants cp ON cp.class_id = lc.id
      WHERE lc.tenant_id = $1 AND lc.status = 'completed'`,
    [tenantId]).catch(() => ({ rows: [{ held: 0, attended: 0 }] }));
  let spark = [];
  try {
    const snap = await q(db,
      `SELECT bucket::text AS bucket, value FROM metric_snapshots
        WHERE tenant_id = $1 AND metric = 'revenue_daily'
        ORDER BY bucket DESC LIMIT $2`,
      [tenantId, d]);
    spark = snap.rows.reverse().map((r) => ({ bucket: r.bucket, value: Number(r.value) }));
    const todayLive = await q(db,
      `SELECT ((NOW() AT TIME ZONE 'UTC')::date)::text AS bucket, COALESCE(SUM(amount), 0)::numeric AS value
         FROM payments WHERE tenant_id = $1 AND payment_status = 'completed'
           AND (payment_date AT TIME ZONE 'UTC')::date = (NOW() AT TIME ZONE 'UTC')::date`,
      [tenantId]);
    if (todayLive.rows.length) {
      const row = { bucket: todayLive.rows[0].bucket, value: Number(todayLive.rows[0].value) };
      const idx = spark.findIndex((p) => p.bucket === row.bucket);
      if (idx >= 0) spark[idx] = row;
      else if (spark.length) spark.push(row);
    }
  } catch (_) { /* pre-052 schema: fall through to live */ }
  if (!spark.length) {
    const live = await q(db,
      `SELECT (payment_date AT TIME ZONE 'UTC')::date::text AS bucket, SUM(amount)::numeric AS value
         FROM payments WHERE tenant_id = $1 AND payment_status = 'completed'
           AND payment_date >= NOW() - ($2::int * INTERVAL '1 day')
        GROUP BY 1 ORDER BY 1`,
      [tenantId, d]);
    spark = live.rows.map((r) => ({ bucket: r.bucket, value: Number(r.value) }));
  }
  const h = head.rows[0];
  const a = att.rows[0] || { held: 0, attended: 0 };
  return {
    generated_at: new Date().toISOString(),
    window_days: d,
    students: h.students,
    active_enrolments: h.active_enrolments,
    active_batches: h.active_batches,
    classes_held: h.classes_held,
    revenue_total: Number(h.revenue_total || 0),
    revenue_window: Number(h.revenue_window || 0),
    new_enrolments_window: h.new_enrolments,
    avg_completion_pct: h.avg_completion_pct === null ? null : Number(h.avg_completion_pct),
    attendance_pct: a.held > 0 ? Math.round((a.attended / a.held) * 1000) / 10 : null,
    revenue_sparkline: rules.sparkline(spark, 30),
  };
}

// ── revenue ──────────────────────────────────────────────────────────────────

/**
 * Daily revenue series + branch-wise totals. branches may pre-date tenancy —
 * select ONLY (id, tenant_id, name, code) and LEFT JOIN so unbranched payments
 * still count.
 */
async function getRevenue(tenantId, { branchId = null, from = null, to = null, page = 1, limit = 31 } = {}, db = pool) {
  const { offset } = rules.paginate({ page, limit });
  const lim = Math.min(366, Math.max(1, Number(limit) || 31));
  const params = [tenantId];
  let extra = '';
  if (branchId) { params.push(branchId); extra += ` AND p.branch_id = $${params.length}`; }
  if (from) { params.push(from); extra += ` AND (p.payment_date AT TIME ZONE 'UTC')::date >= $${params.length}::date`; }
  if (to) { params.push(to); extra += ` AND (p.payment_date AT TIME ZONE 'UTC')::date <= $${params.length}::date`; }
  params.push(lim, offset);
  const daily = await q(db,
    `SELECT (p.payment_date AT TIME ZONE 'UTC')::date::text AS day,
            COUNT(*)::int AS transactions, SUM(p.amount)::numeric AS total
       FROM payments p
      WHERE p.tenant_id = $1 AND p.payment_status = 'completed'${extra}
      GROUP BY 1 ORDER BY 1 DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params);
  const branchParams = [tenantId];
  let joinDateCond = '';
  let whereDateCond = '';
  if (from) {
    branchParams.push(from);
    joinDateCond += ` AND (p.payment_date AT TIME ZONE 'UTC')::date >= $${branchParams.length}::date`;
    whereDateCond += ` AND (payment_date AT TIME ZONE 'UTC')::date >= $${branchParams.length}::date`;
  }
  if (to) {
    branchParams.push(to);
    joinDateCond += ` AND (p.payment_date AT TIME ZONE 'UTC')::date <= $${branchParams.length}::date`;
    whereDateCond += ` AND (payment_date AT TIME ZONE 'UTC')::date <= $${branchParams.length}::date`;
  }
  const byBranch = await q(db,
    `SELECT b.id AS branch_id, b.name AS branch_name, b.code AS branch_code,
            COUNT(p.id)::int AS transactions, COALESCE(SUM(p.amount), 0)::numeric AS total
       FROM branches b
       LEFT JOIN payments p ON p.branch_id = b.id AND p.tenant_id = $1 AND p.payment_status = 'completed'${joinDateCond}
      WHERE b.tenant_id = $1
      GROUP BY b.id, b.name, b.code ORDER BY total DESC`,
    branchParams);
  const unbranched = await q(db,
    `SELECT COUNT(*)::int AS transactions, COALESCE(SUM(amount), 0)::numeric AS total
       FROM payments WHERE tenant_id = $1 AND payment_status = 'completed' AND branch_id IS NULL${whereDateCond}`,
    branchParams);
  return {
    page: Number(page) || 1,
    per_page: lim,
    daily: daily.rows.map((r) => ({ day: r.day, transactions: r.transactions, total: Number(r.total) })),
    by_branch: byBranch.rows.map((r) => ({
      branch_id: r.branch_id, branch_name: r.branch_name, branch_code: r.branch_code,
      transactions: r.transactions, total: Number(r.total),
    })),
    unbranched: { transactions: unbranched.rows[0].transactions, total: Number(unbranched.rows[0].total) },
  };
}

// ── retention / completion ───────────────────────────────────────────────────

async function getRetention(tenantId, db = pool) {
  const r = await q(db,
    `SELECT status, COUNT(*)::int AS n, ROUND(AVG(progress), 1) AS avg_progress
       FROM batch_students WHERE tenant_id = $1 GROUP BY status`,
    [tenantId]);
  const by = Object.fromEntries(r.rows.map((x) => [x.status, { count: x.n, avg_progress_pct: x.avg_progress === null ? null : Number(x.avg_progress) }]));
  const active = by.active?.count || 0;
  const completed = by.completed?.count || 0;
  const dropped = by.dropped?.count || 0;
  const deactivated = by.deactivated?.count || 0;
  const cohort = active + completed + dropped + deactivated;
  const cap = await q(db,
    `SELECT COALESCE(SUM(max_students), 0)::int AS capacity,
            COALESCE(SUM(student_count), 0)::int AS enrolled
       FROM batches WHERE tenant_id = $1 AND deleted_at IS NULL AND is_active`,
    [tenantId]).catch(() => ({ rows: [{ capacity: 0, enrolled: 0 }] }));
  const { capacity, enrolled } = cap.rows[0];
  return {
    by_status: by,
    cohort_size: cohort,
    retention_pct: rules.retentionRate(active + completed, cohort),
    churn_pct: rules.churnRate(dropped + deactivated, cohort),
    utilization_pct: rules.utilizationPct(enrolled, capacity),
  };
}

// ── teachers ─────────────────────────────────────────────────────────────────

/**
 * Per-teacher performance. Attendance + class volume + student scores are real;
 * ratings/feedback have NO source tables yet → returned as null (never faked).
 */
async function getTeachers(tenantId, { page = 1, limit = 50 } = {}, db = pool) {
  const { limit: lim, offset } = rules.paginate({ page, limit });
  const r = await q(db,
    `SELECT u.id, u.name,
            (SELECT COUNT(*)::int FROM live_classes lc WHERE lc.tenant_id = $1 AND lc.instructor_id = u.id) AS classes_total,
            (SELECT COUNT(*)::int FROM live_classes lc WHERE lc.tenant_id = $1 AND lc.instructor_id = u.id AND lc.status = 'completed') AS classes_completed,
            (SELECT COUNT(*)::int FROM live_classes lc WHERE lc.tenant_id = $1 AND lc.instructor_id = u.id
               AND lc.status = 'completed' AND lc.teacher_joined_at IS NOT NULL) AS classes_attended,
            (SELECT COUNT(DISTINCT bt.batch_id)::int FROM batch_teachers bt WHERE bt.tenant_id = $1 AND bt.teacher_id = u.id) AS batches,
            (SELECT COUNT(DISTINCT bs.student_id)::int FROM batch_students bs JOIN batch_teachers bt ON bt.batch_id = bs.batch_id AND bt.teacher_id = u.id
               WHERE bs.tenant_id = $1 AND bs.status = 'active') AS active_students
       FROM users u WHERE u.tenant_id = $1 AND u.role = 'teacher'
       ORDER BY u.name LIMIT $2 OFFSET $3`,
    [tenantId, lim, offset]);
  return r.rows.map((t) => {
    const attendancePct = t.classes_completed > 0
      ? Math.round((t.classes_attended / t.classes_completed) * 1000) / 10 : null;
    return {
      teacher_id: t.id,
      name: t.name,
      classes_total: t.classes_total,
      classes_completed: t.classes_completed,
      attendance_pct: attendancePct,
      batches: t.batches,
      active_students: t.active_students,
      rating_avg: null,
      feedback_pct: null,
      score: rules.teacherScore({ attendancePct }),
      note: 'ratings/feedback: no source table yet',
    };
  });
}

// ── course completion ────────────────────────────────────────────────────────

async function getCourseCompletion(tenantId, courseId, db = pool) {
  const r = await q(db,
    `SELECT b.id AS batch_id, b.name AS batch_name,
            COUNT(bs.id)::int AS enrolled,
            COUNT(bs.id) FILTER (WHERE bs.status = 'active')::int AS active,
            ROUND(AVG(bs.progress), 1) AS avg_progress_pct,
            COUNT(bs.id) FILTER (WHERE bs.status = 'completed')::int AS completed
       FROM batches b
       LEFT JOIN batch_students bs ON bs.batch_id = b.id AND bs.tenant_id = $1
      WHERE b.tenant_id = $1 AND b.course_id = $2 AND b.deleted_at IS NULL
      GROUP BY b.id, b.name ORDER BY b.name`,
    [tenantId, courseId]);
  const all = r.rows;
  const enrolled = all.reduce((a, x) => a + x.enrolled, 0);
  return {
    course_id: Number(courseId),
    batches: all.map((x) => ({ ...x, avg_progress_pct: x.avg_progress_pct === null ? null : Number(x.avg_progress_pct) })),
    enrolled_total: enrolled,
    completion_pct: enrolled > 0
      ? Math.round((all.reduce((a, x) => a + x.completed, 0) / enrolled) * 1000) / 10 : null,
  };
}

// ── prediction / weak areas ──────────────────────────────────────────────────

/**
 * Topic-level weakness from graded attempts. DEFENSIVE: joins through
 * assessment_attempts for tenancy (attempt_responses gained tenant_id only in
 * 011), tolerates zero rows, and never throws on missing tables.
 */
async function getWeakAreas(tenantId, { batchId = null, limit = 20 } = {}, db = pool) {
  try {
    const params = [tenantId];
    let batchFilter = '';
    if (batchId) { params.push(batchId); batchFilter = ` AND a.batch_id = $${params.length}`; }
    params.push(Math.min(100, Math.max(1, Number(limit) || 20)));
    const r = await q(db,
      `SELECT q.subject, q.chapter,
              COUNT(*)::int AS responses,
              COUNT(DISTINCT at.student_id)::int AS students,
              ROUND(AVG(CASE WHEN ar.is_correct THEN 100.0 ELSE 0.0 END), 1) AS accuracy_pct
         FROM attempt_responses ar
         JOIN assessment_attempts at ON at.id = ar.attempt_id
         JOIN assessments a ON a.id = at.assessment_id
         JOIN assessment_questions q ON q.id = ar.question_id
        WHERE at.tenant_id = $1 AND at.status IN ('submitted', 'auto_submitted')
          AND q.subject IS NOT NULL AND btrim(q.subject) <> ''${batchFilter}
        GROUP BY q.subject, q.chapter
        ORDER BY accuracy_pct ASC NULLS FIRST LIMIT $${params.length}`,
      params);
    return r.rows.map((x) => ({
      subject: x.subject,
      chapter: x.chapter,
      responses: x.responses,
      students: x.students,
      accuracy_pct: x.accuracy_pct === null ? null : Number(x.accuracy_pct),
      weak_score: rules.weakScore(x.accuracy_pct, x.responses),
    }));
  } catch (err) {
    console.warn('📊 getWeakAreas defensive fallback:', err.message);
    return [];
  }
}

// ── exports ──────────────────────────────────────────────────────────────────

const EXPORT_COLUMNS = {
  revenue: [
    { key: 'day', header: 'day' },
    { key: 'transactions', header: 'transactions' },
    { key: 'total', header: 'total' },
  ],
  teachers: [
    { key: 'teacher_id', header: 'teacher_id' },
    { key: 'name', header: 'name' },
    { key: 'classes_completed', header: 'classes_completed' },
    { key: 'attendance_pct', header: 'attendance_pct' },
    { key: 'active_students', header: 'active_students' },
    { key: 'score', header: 'score' },
  ],
  weak_areas: [
    { key: 'subject', header: 'subject' },
    { key: 'chapter', header: 'chapter' },
    { key: 'students', header: 'students' },
    { key: 'accuracy_pct', header: 'accuracy_pct' },
    { key: 'weak_score', header: 'weak_score' },
  ],
};

async function exportDataset(kind, tenantId, filters = {}, db = pool) {
  const columns = EXPORT_COLUMNS[kind];
  if (!columns) return null;
  let rows = [];
  if (kind === 'revenue') rows = (await getRevenue(tenantId, { ...filters, limit: 366 }, db)).daily;
  else if (kind === 'teachers') rows = await getTeachers(tenantId, { limit: 200 }, db);
  else if (kind === 'weak_areas') rows = await getWeakAreas(tenantId, { ...filters, limit: 100 }, db);
  return { columns, rows };
}

// ── saved views ──────────────────────────────────────────────────────────────

async function listViews(tenantId, ownerId, db = pool) {
  const r = await q(db,
    'SELECT id, tenant_id, owner_id, name, kind, filters, created_at FROM saved_views WHERE tenant_id = $1 AND owner_id = $2 ORDER BY id DESC LIMIT 100',
    [tenantId, ownerId]);
  return r.rows;
}

async function getView(tenantId, ownerId, id, db = pool) {
  const r = await q(db,
    'SELECT id, tenant_id, owner_id, name, kind, filters, created_at FROM saved_views WHERE tenant_id = $1 AND id = $2 LIMIT 1',
    [tenantId, id]);
  const row = r.rows[0];
  if (!row) return null;
  if (Number(row.owner_id) !== Number(ownerId)) return { forbidden: true };
  return row;
}

async function createView(tenantId, ownerId, { name, kind, filters }, db = pool) {
  const r = await q(db,
    'INSERT INTO saved_views (tenant_id, owner_id, name, kind, filters) VALUES ($1, $2, $3, $4, $5::jsonb) RETURNING id, tenant_id, owner_id, name, kind, filters, created_at',
    [tenantId, ownerId, String(name).slice(0, 120), String(kind).slice(0, 60), JSON.stringify(filters || {})]);
  return r.rows[0];
}

async function updateView(tenantId, ownerId, id, { name, kind, filters }, db = pool) {
  const mine = await getView(tenantId, ownerId, id, db);
  if (!mine || mine.forbidden) return mine;
  const r = await q(db,
    'UPDATE saved_views SET name = COALESCE($3, name), kind = COALESCE($4, kind), filters = COALESCE($5::jsonb, filters) WHERE tenant_id = $1 AND id = $2 RETURNING id, tenant_id, owner_id, name, kind, filters, created_at',
    [tenantId, id, name ? String(name).slice(0, 120) : null, kind ? String(kind).slice(0, 60) : null, filters === undefined ? null : JSON.stringify(filters)]);
  return r.rows[0];
}

async function deleteView(tenantId, ownerId, id, db = pool) {
  const mine = await getView(tenantId, ownerId, id, db);
  if (!mine || mine.forbidden) return mine;
  await q(db, 'DELETE FROM saved_views WHERE tenant_id = $1 AND id = $2', [tenantId, id]);
  return { deleted: true };
}

// ── snapshot rollup (cron) ───────────────────────────────────────────────────

/**
 * Daily rollup: yesterday's completed revenue + active enrolment count per
 * tenant → metric_snapshots. Idempotent via (tenant_id, metric, bucket).
 */
async function rollupSnapshots(db = pool) {
  const tenants = await q(db, 'SELECT id FROM tenants').catch(() => ({ rows: [{ id: 1 }] }));
  const ids = tenants.rows.length ? tenants.rows.map((r) => r.id) : [1];
  let written = 0;
  for (const tid of ids) {
    try {
      const r = await q(db,
        `SELECT COALESCE(SUM(amount) FILTER (WHERE payment_status = 'completed'
                  AND (payment_date AT TIME ZONE 'UTC')::date = CURRENT_DATE - 1), 0)::numeric AS revenue,
                COUNT(*) FILTER (WHERE payment_status = 'completed'
                  AND (payment_date AT TIME ZONE 'UTC')::date = CURRENT_DATE - 1)::int AS txns
           FROM payments WHERE tenant_id = $1`,
        [tid]);
      const e = await q(db,
        'SELECT COUNT(*)::int AS n FROM batch_students WHERE tenant_id = $1 AND status = $2',
        [tid, 'active']);
      const metrics = [
        ['revenue_daily', Number(r.rows[0].revenue || 0)],
        ['revenue_txns_daily', Number(r.rows[0].txns || 0)],
        ['active_enrolments', Number(e.rows[0].n || 0)],
      ];
      for (const [metric, value] of metrics) {
        await q(db,
          `INSERT INTO metric_snapshots (tenant_id, metric, bucket, value)
           VALUES ($1, $2, CURRENT_DATE - 1, $3)
           ON CONFLICT (tenant_id, metric, bucket) DO UPDATE SET value = $3`,
          [tid, metric, value]);
        written++;
      }
      console.log(`📊 analytics rollup tenant ${tid}: revenue=${r.rows[0].revenue} txns=${r.rows[0].txns} active=${e.rows[0].n}`);
    } catch (err) {
      console.warn(`📊 analytics rollup tenant ${tid} skipped:`, err.message);
    }
  }
  return { tenants: ids.length, written };
}

module.exports = {
  getOverview,
  getRevenue,
  getRetention,
  getTeachers,
  getCourseCompletion,
  getWeakAreas,
  exportDataset,
  EXPORT_COLUMNS,
  listViews,
  getView,
  createView,
  updateView,
  deleteView,
  rollupSnapshots,
};
