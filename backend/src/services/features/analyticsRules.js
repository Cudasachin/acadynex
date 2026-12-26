'use strict';

/**
 * analyticsRules.js — PURE analytics maths (no db, no clock, no requires).
 *
 * Complements services/features/learningAnalytics.js (per-student risk): this
 * file is the INSTITUTE-level layer — retention, churn, LTV, utilization,
 * sparkline bucketing and CSV escaping. Every export is unit-testable without
 * a database; see backend/tests/analytics.test.cjs.
 */

const num = (v, fallback = 0) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const pct1 = (part, whole) => {
  const p = num(part);
  const w = num(whole);
  if (w <= 0) return null;
  return Math.round((Math.max(0, p) / w) * 1000) / 10;
};

/** % of cohort_start still active at period end. Null when cohort is empty. */
function retentionRate(activeEnd, cohortStart) {
  return pct1(activeEnd, cohortStart);
}

/** % of cohort_start lost. Null when cohort is empty. */
function churnRate(lost, cohortStart) {
  return pct1(lost, cohortStart);
}

/**
 * Lifetime value = ARPS × expected lifetime in months.
 * lifetime_months defaults to 1/churn_fraction (clamped 1..60); pass an explicit
 * value when the plan length is known (e.g. course duration).
 */
function ltv(avgRevenuePerStudent, churnPct, lifetimeMonths = null) {
  const arps = num(avgRevenuePerStudent);
  if (arps <= 0) return 0;
  let months = num(lifetimeMonths, NaN);
  if (!Number.isFinite(months) || months <= 0) {
    const churnFrac = num(churnPct) / 100;
    months = churnFrac > 0 ? 1 / churnFrac : 12;
  }
  months = Math.min(60, Math.max(1, months));
  return Math.round(arps * months * 100) / 100;
}

/** % of capacity filled (enrolled / capacity). Null when capacity is 0. */
function utilizationPct(enrolled, capacity) {
  return pct1(enrolled, capacity);
}

/** % completion from batch_students.progress-style 0-100 values. */
function completionPct(values) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const clean = values.map((v) => Math.min(100, Math.max(0, num(v)))).filter((v, i) => Number.isFinite(Number(values[i])));
  if (!clean.length) return null;
  return Math.round((clean.reduce((a, b) => a + b, 0) / clean.length) * 10) / 10;
}

/**
 * Downsample [{bucket, value}] to at most maxPoints points (even stride),
 * preserving first + last so the sparkline never lies about the endpoints.
 */
function sparkline(points, maxPoints = 30) {
  if (!Array.isArray(points) || points.length === 0) return [];
  const n = Math.max(1, Math.trunc(num(maxPoints, 30)) || 1);
  if (points.length <= n || n === 1) return n === 1 ? [points[points.length - 1]] : points.slice();
  const stride = (points.length - 1) / (n - 1);
  const out = [];
  for (let i = 0; i < n; i++) out.push(points[Math.round(i * stride)]);
  return out;
}

/** RFC-4180 field escape: quote when needed, double inner quotes. */
function csvEscape(value) {
  if (value === null || value === undefined) return '';
  const s = value instanceof Date ? value.toISOString() : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Build a CSV string from columns [{key,header}] + row objects. CRLF rows. */
function toCsv(columns, rows) {
  const head = columns.map((c) => csvEscape(c.header ?? c.key)).join(',');
  const lines = (rows || []).map((r) =>
    columns.map((c) => csvEscape(typeof c.get === 'function' ? c.get(r) : r[c.key])).join(',')
  );
  return [head, ...lines].join('\r\n') + '\r\n';
}

/** Clamp + normalize page/limit query params. */
function paginate(query, { defLimit = 50, maxLimit = 200 } = {}) {
  const page = Math.max(1, Math.trunc(num(query?.page, 1)) || 1);
  const limit = Math.min(maxLimit, Math.max(1, Math.trunc(num(query?.limit, defLimit)) || defLimit));
  return { page, limit, offset: (page - 1) * limit };
}

/**
 * Weak-area heuristic 0-100 (higher = weaker): low accuracy + low attempt
 * volume both count, so an untouched topic still surfaces.
 */
function weakScore(accuracyPct, attempts, minAttempts = 5) {
  const acc = Math.min(100, Math.max(0, num(accuracyPct, 0)));
  const att = Math.max(0, num(attempts));
  const volumePenalty = att <= 0 ? 20 : att < minAttempts ? 10 : 0;
  return Math.min(100, Math.round((100 - acc) * 0.8 + volumePenalty));
}

/**
 * Teacher performance composite 0-100 from already-aggregated inputs.
 * ratings/feedback are optional (no source tables yet) — absent inputs simply
 * don't contribute, and the denominator shrinks so nobody is punished.
 */
function teacherScore({ attendancePct = null, avgStudentScorePct = null, ratingAvg = null, feedbackPct = null } = {}) {
  const parts = [];
  if (attendancePct !== null && attendancePct !== undefined) parts.push({ v: num(attendancePct), w: 3 });
  if (avgStudentScorePct !== null && avgStudentScorePct !== undefined) parts.push({ v: num(avgStudentScorePct), w: 4 });
  if (ratingAvg !== null && ratingAvg !== undefined) parts.push({ v: (num(ratingAvg) / 5) * 100, w: 2 });
  if (feedbackPct !== null && feedbackPct !== undefined) parts.push({ v: num(feedbackPct), w: 1 });
  if (!parts.length) return null;
  const wSum = parts.reduce((a, p) => a + p.w, 0);
  return Math.round((parts.reduce((a, p) => a + Math.min(100, Math.max(0, p.v)) * p.w, 0) / wSum) * 10) / 10;
}

module.exports = {
  retentionRate,
  churnRate,
  ltv,
  utilizationPct,
  completionPct,
  sparkline,
  csvEscape,
  toCsv,
  paginate,
  weakScore,
  teacherScore,
};
