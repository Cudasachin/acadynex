/**
 * riskTrend.js — memory for the at-risk score, and the weekly briefing.
 *
 * The score itself lives in learningAnalytics.js. This module persists one
 * point per student per day so the product can answer the question a snapshot
 * cannot: is this student's risk rising or falling? It also sends the weekly
 * academic-director digest, which is the intervention workflow the benchmark
 * said Moodle/Blackboard leave as a bare flag.
 */

'use strict';

const pool = require('../../config/database');
const learningAnalytics = require('./learningAnalytics');
const notificationService = require('../notificationService');
const { listActiveTenantIds } = require('../quotaService');
const { toISTString } = require('../../utils/timezone');
const { TREND_EPSILON, trendDirection } = require('./riskTrendRules');

const BRIEFING_TEMPLATE = 'academic_risk_briefing';

function dayKey(date = new Date()) {
  // The institute's calendar day is IST, not UTC. `toISOString()` shifted the
  // day for anything after 05:30 IST (and the DATE column comes back as local
  // midnight, so the same trap applies in reverse).
  const d = new Date(date);
  if (Number.isNaN(d.getTime())) return String(date).slice(0, 10);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(d);
  return parts;
}

/**
 * Compute and store one day's scores for one batch. Idempotent: re-running on
 * the same day updates the row instead of duplicating it.
 */
async function snapshotBatch({ tenantId, batchId, day = dayKey() }) {
  const report = await learningAnalytics.getBatchLearningAnalytics({ tenantId, batchId });
  if (!report.students.length) return { batch_id: batchId, stored: 0 };

  const values = [];
  const params = [];
  const { levelFor: riskLevelFor } = require('./learningAnalytics');
  report.students.forEach((s, i) => {
    const base = i * 7;
    const lvl = (typeof s.level === 'string' ? s.level : s.level?.key) || riskLevelFor(s.score).key;
    values.push(`($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6}::jsonb,$${base + 7})`);
    params.push(
      tenantId,
      batchId,
      s.student_id,
      s.score,
      lvl,
      JSON.stringify(s.reasons || []),
      day
    );
  });

  await pool.query(
    `INSERT INTO student_risk_snapshots
       (tenant_id, batch_id, student_id, score, level, reasons, captured_on)
     VALUES ${values.join(',')}
     ON CONFLICT (tenant_id, batch_id, student_id, captured_on) DO UPDATE
       SET score = EXCLUDED.score,
           level = EXCLUDED.level,
           reasons = EXCLUDED.reasons`,
    params
  );

  return { batch_id: batchId, stored: report.students.length };
}

/** Snapshot every active, non-demo batch that has at least one active student. */
async function snapshotAll({ day = dayKey() } = {}) {
  const tenants = await listActiveTenantIds();
  const results = [];
  for (const tenantId of tenants) {
    const batches = await pool.query(
      `SELECT DISTINCT b.id
         FROM batches b
         JOIN batch_students bs ON bs.batch_id = b.id AND bs.status = 'active'
        WHERE b.tenant_id = $1
          AND b.deleted_at IS NULL
          AND b.is_active = true
          AND (b.is_demo_batch = false OR b.is_demo_batch IS NULL)`,
      [tenantId]
    );
    for (const row of batches.rows) {
      try {
        results.push(await snapshotBatch({ tenantId, batchId: row.id, day }));
      } catch (err) {
        console.error(`[RISK] snapshot failed for tenant ${tenantId} batch ${row.id}:`, err.message);
      }
    }
  }
  return { day, batches: results.length, students: results.reduce((n, r) => n + r.stored, 0) };
}

/**
 * Per-student trend over the last N weeks. Returns the latest score plus the
 * delta from the first point in the window, which is what the row chip shows.
 */
async function getBatchTrends({ tenantId, batchId, weeks = 8 }) {
  const days = Math.min(84, Math.max(7, Number(weeks) * 7 || 56));
  const res = await pool.query(
    `SELECT s.student_id, s.captured_on, s.score, s.level,
            u.name, u.roll_number
       FROM student_risk_snapshots s
       JOIN users u ON u.id = s.student_id
      WHERE s.tenant_id = $1 AND s.batch_id = $2
        AND s.captured_on >= CURRENT_DATE - ($3::int || ' days')::interval
      ORDER BY s.student_id, s.captured_on`,
    [tenantId, batchId, days]
  );

  const byStudent = new Map();
  for (const row of res.rows) {
    if (!byStudent.has(row.student_id)) {
      byStudent.set(row.student_id, {
        student_id: row.student_id,
        name: row.name,
        roll_number: row.roll_number,
        points: [],
      });
    }
    byStudent.get(row.student_id).points.push({
      // A DATE column is a calendar date, not an instant; do not shift it into
      // a timezone. If pg handed us a Date, use its local date parts.
      captured_on: typeof row.captured_on === 'string'
        ? row.captured_on.slice(0, 10)
        : (() => {
          const d = new Date(row.captured_on);
          return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        })(),
      score: Number(row.score),
      level: row.level,
    });
  }

  return [...byStudent.values()].map((student) => {
    const points = student.points;
    const first = points[0];
    const last = points[points.length - 1];
    const delta = last && first ? Number((last.score - first.score).toFixed(2)) : 0;
    return {
      ...student,
      latest_score: last ? last.score : null,
      latest_level: last ? last.level : null,
      delta,
      ...trendDirection(delta),
    };
  });
}

/** Queue the weekly briefing to every admin/sub_admin in one tenant. */
async function sendTenantBriefing({ tenantId, counts, students, day }) {
  const admins = await pool.query(
    `SELECT id, name, email FROM users
      WHERE tenant_id = $1
        AND role IN ('admin', 'sub_admin')
        AND email IS NOT NULL
        AND is_active = true
        AND (is_suspended IS NULL OR is_suspended = false)`,
    [tenantId]
  );

  let queued = 0;
  for (const admin of admins.rows) {
    const result = await notificationService.queueEmail({
      to: admin.email,
      userId: admin.id,
      tenantId,
      template: BRIEFING_TEMPLATE,
      category: 'academic',
      source: 'risk_trend.weekly_briefing',
      data: {
        name: admin.name,
        weekLabel: toISTString(day).slice(0, 10),
        counts,
        students,
        analyticsPath: '/dashboard/my-students',
      },
    });
    if (result.ok) queued++;
  }
  return { admins: admins.rows.length, queued };
}

/**
 * Weekly job: snapshot every cohort, then tell each institute what changed.
 * One mail per admin, only for tenants that actually have critical/high
 * students; silence is a valid answer.
 */
async function runWeeklyBriefing({ day = dayKey() } = {}) {
  const snap = await snapshotAll({ day });
  const tenants = await listActiveTenantIds();
  let briefings = 0;
  let mailed = 0;

  for (const tenantId of tenants) {
    const rows = await pool.query(
      `SELECT DISTINCT ON (s.student_id)
              s.student_id, s.score, s.level, s.reasons, s.captured_on,
              u.name, b.name AS batch_name
         FROM student_risk_snapshots s
         JOIN users u ON u.id = s.student_id
         JOIN batches b ON b.id = s.batch_id
        WHERE s.tenant_id = $1
          AND s.captured_on = (SELECT MAX(captured_on) FROM student_risk_snapshots WHERE tenant_id = $1)
          AND s.level IN ('critical', 'high')
        ORDER BY s.student_id, s.score DESC`,
      [tenantId]
    );

    const countsRes = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE level = 'critical')::int AS critical,
         COUNT(*) FILTER (WHERE level = 'high')::int AS high,
         COUNT(*) FILTER (WHERE level = 'medium')::int AS medium,
         COUNT(*)::int AS total
       FROM student_risk_snapshots
       WHERE tenant_id = $1
         AND captured_on = (SELECT MAX(captured_on) FROM student_risk_snapshots WHERE tenant_id = $1)`,
      [tenantId]
    );

    const counts = countsRes.rows[0] || {};
    if (!counts.critical && !counts.high) continue;

    // Attach a short trend label where the student has more than one point.
    const students = [];
    for (const row of rows.rows.slice(0, 12)) {
      const prior = await pool.query(
        `SELECT score, captured_on FROM student_risk_snapshots
          WHERE tenant_id = $1 AND student_id = $2
          ORDER BY captured_on DESC LIMIT 2`,
        [tenantId, row.student_id]
      );
      const latest = prior.rows[0] ? Number(prior.rows[0].score) : Number(row.score);
      const older = prior.rows[1] ? Number(prior.rows[1].score) : latest;
      students.push({
        ...row,
        score: Number(row.score),
        reasons: row.reasons || [],
        trend_label: trendDirection(latest - older).label,
      });
    }

    try {
      const sent = await sendTenantBriefing({ tenantId, counts, students, day });
      briefings++;
      mailed += sent.queued;
    } catch (err) {
      console.error(`[RISK] briefing failed for tenant ${tenantId}:`, err.message);
    }
  }

  return { ...snap, briefings, mailed };
}

module.exports = {
  TREND_EPSILON,
  trendDirection,
  dayKey,
  snapshotBatch,
  snapshotAll,
  getBatchTrends,
  runWeeklyBriefing,
};
