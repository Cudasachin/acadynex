'use strict';

/**
 * corporateRules.js — PURE corporate + branch + payroll math. No database, no
 * network, no hidden clock (callers pass `now`). Tested by
 * backend/tests/corporate.test.cjs without a DB.
 *
 * Money: integer MINOR units + ISO-4217 code. NEVER floats. Time: UTC.
 */

const MAX_IMPORT_ROWS = 500;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ── money ────────────────────────────────────────────────────────────────────

function normalizeCurrency(code) {
  const c = String(code || 'INR').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(c)) throw new RangeError('currency must be an ISO-4217 code');
  return c;
}

/** Major units (12.50) → integer minor (1250), half-up. */
function majorToMinor(amount) {
  const n = Number(amount);
  if (!Number.isFinite(n) || n < 0) throw new RangeError('amount must be zero or a positive number');
  return Math.round(n * 100);
}

function assertMinor(n, label = 'amount') {
  const v = Number(n);
  if (!Number.isSafeInteger(v) || v < 0) throw new RangeError(`${label} must be a non-negative integer minor`);
  return v;
}

// ── contracts (UTC day precision) ────────────────────────────────────────────

function dayMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const d = new Date(`${String(value).slice(0, 10)}T00:00:00.000Z`);
  const ms = d.getTime();
  if (!Number.isFinite(ms)) throw new RangeError(`bad date: ${value}`);
  return ms;
}

/** Two [start, end] windows overlap. A null end is open-ended (runs forever). */
function contractsOverlap(a = {}, b = {}) {
  const aStart = dayMs(a.start);
  const bStart = dayMs(b.start);
  if (aStart === null || bStart === null) throw new RangeError('both contracts need a start date');
  const aEnd = dayMs(a.end);
  const bEnd = dayMs(b.end);
  const aEndMs = aEnd === null ? Infinity : aEnd;
  const bEndMs = bEnd === null ? Infinity : bEnd;
  return aStart <= bEndMs && bStart <= aEndMs;
}

function validateContractWindow({ start, end } = {}) {
  if (start === null || start === undefined || start === '') return { ok: false, error: 'contract_start is required' };
  let s;
  let e;
  try {
    s = dayMs(start);
    e = dayMs(end);
  } catch {
    return { ok: false, error: 'contract dates must be YYYY-MM-DD' };
  }
  if (e !== null && e < s) return { ok: false, error: 'contract_end is before contract_start' };
  return { ok: true };
}

function contractStatus({ start, end } = {}, now = new Date()) {
  const nowMs = new Date(now).getTime();
  const s = dayMs(start);
  const e = dayMs(end);
  if (s !== null && nowMs < s) return 'upcoming';
  if (e !== null && nowMs > e + 86399999) return 'expired';
  return 'active';
}

// ── seats / progress ─────────────────────────────────────────────────────────

function clampProgress(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, Math.round(n * 100) / 100));
}

/** Seat counts over one client's enrollments. A seat is "completed" at 100%. */
function seatCounts(enrollments = []) {
  const rows = Array.isArray(enrollments) ? enrollments : [];
  let completed = 0;
  let certified = 0;
  for (const r of rows) {
    if (clampProgress(r.progress_pct) >= 100 || r.completion_date) completed += 1;
    if (r.certificate_issued) certified += 1;
  }
  return { total: rows.length, completed, certified, inProgress: rows.length - completed };
}

function progressRollup(enrollments = []) {
  const rows = Array.isArray(enrollments) ? enrollments : [];
  if (!rows.length) return { count: 0, avgProgress: 0, completed: 0, certified: 0 };
  const seats = seatCounts(rows);
  const sum = rows.reduce((a, r) => a + clampProgress(r.progress_pct), 0);
  return {
    count: rows.length,
    avgProgress: Math.round((sum / rows.length) * 100) / 100,
    completed: seats.completed,
    certified: seats.certified,
  };
}

// ── branch transfers ─────────────────────────────────────────────────────────

function transferEligibility({ fromBranchId = null, toBranchId = null } = {}) {
  const to = Number(toBranchId);
  if (!Number.isSafeInteger(to) || to < 1) return { ok: false, reason: 'to_branch_id is required' };
  const from = fromBranchId === null || fromBranchId === undefined ? null : Number(fromBranchId);
  if (from !== null && (!Number.isSafeInteger(from) || from < 1)) return { ok: false, reason: 'from_branch_id is invalid' };
  if (from !== null && from === to) return { ok: false, reason: 'already in that branch' };
  return { ok: true };
}

function decideEligibility({ status } = {}) {
  if (String(status || '').toLowerCase() !== 'pending') return { ok: false, reason: `transfer is ${status || 'unknown'}, not pending` };
  return { ok: true };
}

// ── payroll from class counts (integer minor throughout) ─────────────────────

function payrollLine({ classes = 0, hours = 0, perClassMinor = 0, perHourMinor = 0 } = {}) {
  const c = Math.max(0, Math.floor(Number(classes) || 0));
  const h = Math.max(0, Number(hours) || 0);
  if (!Number.isFinite(h)) throw new RangeError('hours must be a finite number');
  const pc = assertMinor(perClassMinor, 'per_class_minor');
  const ph = perHourMinor === null || perHourMinor === undefined ? 0 : assertMinor(perHourMinor, 'per_hour_minor');
  const classMinor = c * pc;
  const hourMinor = Math.round(h * ph);
  return { classes: c, hours: h, classMinor, hourMinor, totalMinor: classMinor + hourMinor };
}

function payrollRunTotals(lines = []) {
  const rows = (Array.isArray(lines) ? lines : []).map((l) => ({
    teacher_id: Number(l.teacher_id),
    ...payrollLine(l),
  }));
  return {
    lines: rows,
    grandMinor: rows.reduce((a, l) => a + l.totalMinor, 0),
    teacherCount: new Set(rows.map((l) => l.teacher_id)).size,
  };
}

// ── corporate CSV import (pure parse + validate; DB lives in the service) ────
// Expected headers (case-insensitive): employee_email | employee_id,
// course_id, batch_id, progress_pct. Unknown columns are ignored.

function parseCorporateCsv(text) {
  const src = String(text || '').replace(/^\uFEFF/, '');
  const records = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  const pushField = () => { row.push(field); field = ''; };
  const pushRow = () => { pushField(); records.push(row); row = []; };
  while (i < src.length) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i += 1; continue;
      }
      field += ch; i += 1; continue;
    }
    if (ch === '"' && field === '') { inQuotes = true; i += 1; continue; }
    if (ch === ',') { pushField(); i += 1; continue; }
    if (ch === '\r') { i += 1; continue; }
    if (ch === '\n') { pushRow(); i += 1; continue; }
    field += ch; i += 1;
  }
  pushRow();
  const nonEmpty = records.filter((r) => r.some((c) => String(c).trim() !== ''));
  if (!nonEmpty.length) return { headers: [], rows: [] };
  const headers = nonEmpty[0].map((h) => String(h).trim().toLowerCase());
  const rows = nonEmpty.slice(1, MAX_IMPORT_ROWS + 1).map((cells, idx) => {
    const obj = { __rowNo: idx + 2 };
    headers.forEach((h, ci) => { obj[h] = String(cells[ci] ?? '').trim(); });
    return obj;
  });
  return { headers, rows, truncated: nonEmpty.length - 1 > MAX_IMPORT_ROWS };
}

function positiveIntOrNull(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const n = Number(String(value).trim());
  return Number.isSafeInteger(n) && n >= 1 ? n : NaN;
}

function validateEnrollmentRow(obj = {}) {
  const errors = [];
  const rowNo = obj.__rowNo || 0;
  const email = String(obj.employee_email || '').trim().toLowerCase();
  const employeeId = positiveIntOrNull(obj.employee_id);
  if (!email && (employeeId === null)) errors.push('employee_email or employee_id is required');
  if (email && !EMAIL_RE.test(email)) errors.push(`bad employee_email: ${email}`);
  if (Number.isNaN(employeeId)) errors.push(`bad employee_id: ${obj.employee_id}`);
  const courseId = positiveIntOrNull(obj.course_id);
  const batchId = positiveIntOrNull(obj.batch_id);
  if (Number.isNaN(courseId)) errors.push(`bad course_id: ${obj.course_id}`);
  if (Number.isNaN(batchId)) errors.push(`bad batch_id: ${obj.batch_id}`);
  let progress = null;
  if (obj.progress_pct !== undefined && String(obj.progress_pct).trim() !== '') {
    progress = Number(obj.progress_pct);
    if (!Number.isFinite(progress) || progress < 0 || progress > 100) errors.push(`bad progress_pct: ${obj.progress_pct}`);
  }
  return {
    rowNo,
    errors,
    value: errors.length ? null : {
      employee_email: email || null,
      employee_id: employeeId,
      course_id: courseId,
      batch_id: batchId,
      progress_pct: progress === null ? 0 : clampProgress(progress),
    },
  };
}

module.exports = {
  MAX_IMPORT_ROWS,
  normalizeCurrency,
  majorToMinor,
  assertMinor,
  contractsOverlap,
  validateContractWindow,
  contractStatus,
  clampProgress,
  seatCounts,
  progressRollup,
  transferEligibility,
  decideEligibility,
  payrollLine,
  payrollRunTotals,
  parseCorporateCsv,
  validateEnrollmentRow,
};
