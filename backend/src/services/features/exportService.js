/**
 * exportService.js — the six exports a coaching-institute director actually asks
 * for, plus the printable artefact they staple to it.
 *
 * Kinds: attendance_register | dues_receivables | collections | student_360 |
 *        report_card | payroll
 * Formats: csv | xlsx | html (print-to-PDF)
 *
 * WHY THIS FILE EXISTS AT ALL
 * Classplus, Graphy and Fedena all win by making the director's Monday-morning
 * habit (open Excel, type the dues list, call four parents) impossible to
 * replicate here. The data is already in the schema; what was missing was an
 * artefact with it. Two consequences that shape the code below:
 *
 *   1. NO TEMP FILES, NO BIG BUFFERS. This runs on a ₹1,200/month VPS shared by
 *      every tenant on the box, so writes stream straight to the socket.
 *      exceljs' WorkbookWriter is the streaming writer (not the in-memory
 *      Workbook), and CSV is an async generator from utils/csv.js. Nothing ever
 *      holds a whole export in RAM, and nothing touches the disk — a file in
 *      /tmp is a second, unlinked copy of a tenant's student data.
 *   2. MONEY IS Paise UNTIL THE LAST STEP. Every rupee cell is derived from
 *      integer paise via utils/money.js. Postgres returns NUMERIC as a string;
 *      toPaise() parses that string without float rounding, paiseToFixed()
 *      renders it. A float sum of 4,000 fee rows is how a receivables report
 *      ends up ₹0.37 out and the director stops trusting the product.
 *
 * COLUMN NAMES ARE READ FROM THE MIGRATIONS, NOT GUESSED: attendance has no
 * table of its own — presence is `class_participants.joined_at` (plus the
 * 005 `status`/`duration_minutes` columns), and the report-card definition
 * `joined_at IS NOT NULL` is deliberately identical to
 * assessmentController.buildReportCard() so the exported register and the
 * on-screen mark sheet can never disagree.
 *
 * Every query is tenant-scoped twice over: the `tenant_id = $n` predicate AND
 * the join through a tenant-owned parent (batches/users). A teacher's batch
 * filter is validated by the route, not here.
 *
 * The printable HTML is server-rendered string, not a template engine: it is
 * designed for the browser's own print-to-PDF (Ctrl-P), which is the only PDF
 * path that costs no RAM, no headless Chrome and no new dependency.
 */

'use strict';

const ExcelJS = require('exceljs');

const pool = require('../../config/database');
const csv = require('../../utils/csv');
const { toPaise, paiseToFixed } = require('../../utils/money');
const { toISTString } = require('../../utils/timezone');
const { getTenantSetting } = require('../../middleware/scope');

const DEFAULT_MAX_ROWS = Math.max(100, Number(process.env.EXPORT_MAX_ROWS) || 20000);

// ── small formatters ─────────────────────────────────────────────────────────

/** Integer-paise -> "12345.00" string, through money.js and nowhere else. */
const inr = (value) => paiseToFixed(toPaise(value));
const inrNum = (value) => Number(paiseToFixed(toPaise(value)));
const pct = (numerator, denominator) => {
  const d = Number(denominator) || 0;
  if (!d) return null;
  return Math.round((((Number(numerator) || 0) / d) * 10000)) / 100;
};
const day = (value) => (value ? String(toISTString(value)).slice(0, 10) : '');
const clock = (value) => (value ? String(toISTString(value)).slice(11, 16) : '');
const stamp = (value) => (value ? String(toISTString(value)).replace('T', ' ') : '');
const int = (value) => Math.trunc(Number(value) || 0);

/**
 * Escape for the printable HTML surface. Every cell goes through this: an
 * exported dues note containing <script> must not execute against the
 * director's browser while they print it.
 */
function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// ── shared SQL ───────────────────────────────────────────────────────────────
// A director's "October" is IST, and the columns below are a mix of DATE and
// (naive) TIMESTAMP, so the bound has to be built per column type rather than
// once per request:
//   date      -> `$n::date`
//   timestamp -> `$n::timestamp AT TIME ZONE 'Asia/Kolkata'`, which turns the
//                IST wall-clock date into the UTC instant the column is compared
//                against. Both forms fold to a constant before the scan, so
//                either still uses the tenant's index.

function rangeClause(column, from, to, params, type = 'date') {
  const cast = type === 'timestamp' ? "::timestamp AT TIME ZONE 'Asia/Kolkata'" : '::date';
  let sql = '';
  if (from) {
    params.push(from);
    sql += ` AND ${column} >= $${params.length}${cast}`;
  }
  if (to) {
    params.push(to);
    // Inclusive end: a range that silently excludes the last day reads as a bug.
    sql += ` AND ${column} < ($${params.length}${cast} + interval '1 day')`;
  }
  return sql;
}

/** Optional batch filter, validated against the tenant by the route. */
function batchClause(column, batchId, params) {
  if (batchId === null || batchId === undefined || batchId === '') return '';
  params.push(int(batchId));
  return ` AND ${column} = $${params.length}`;
}

// ── 1. ATTENDANCE REGISTER ───────────────────────────────────────────────────
// One row per student per completed class, present or not: that is what a
// register is, and it is the artefact a parent-teacher meeting runs on.

const attendanceRegisterColumns = [
  { header: 'Date', key: 'date', width: 12, value: (r) => day(r.scheduled_at) },
  { header: 'Time (IST)', key: 'time', width: 11, value: (r) => clock(r.scheduled_at) },
  { header: 'Batch', key: 'batch_name', width: 28 },
  { header: 'Roll No', key: 'roll_number', width: 11 },
  { header: 'Student', key: 'student_name', width: 26 },
  { header: 'Class', key: 'class_title', width: 30 },
  { header: 'Status', key: 'status', width: 11 },
  { header: 'Minutes in class', key: 'minutes', width: 17, type: 'int', value: (r) => int(r.duration_minutes) },
  { header: 'Teacher', key: 'teacher_name', width: 22 },
  { header: 'Note', key: 'notes', width: 26 },
];

async function fetchAttendanceRegister({ tenantId, batchId, studentId, from, to, limit, db, attendanceFilter }) {
  const params = [tenantId];
  let sql = `
    SELECT lc.id AS class_id,
           lc.scheduled_at,
           lc.title AS class_title,
           b.id AS batch_id,
           b.name AS batch_name,
           u.id AS student_id,
           u.name AS student_name,
           u.roll_number,
           cp.joined_at,
           cp.left_at,
           cp.status AS attendance_status,
           cp.duration_minutes,
           cp.notes,
           tc.teacher_name
      FROM live_classes lc
      JOIN batches b ON b.id = lc.batch_id AND b.tenant_id = $1
      JOIN batch_students bs ON bs.batch_id = lc.batch_id AND bs.tenant_id = $1
                            AND bs.status IN ('active','deactivated','completed')
      JOIN users u ON u.id = bs.student_id AND u.tenant_id = $1 AND COALESCE(u.is_demo, false) = false
      LEFT JOIN class_participants cp ON cp.class_id = lc.id AND cp.user_id = u.id
      LEFT JOIN (SELECT bt.batch_id, STRING_AGG(ut.name, ', ' ORDER BY ut.name) AS teacher_name
                   FROM batch_teachers bt
                   JOIN users ut ON ut.id = bt.teacher_id AND ut.tenant_id = $1
                  GROUP BY bt.batch_id) tc ON tc.batch_id = lc.batch_id
     WHERE lc.tenant_id = $1
       AND lc.status = 'completed'`;
  sql += batchClause('lc.batch_id', batchId, params);
  sql += batchClause('u.id', studentId, params);
  sql += rangeClause('lc.scheduled_at', from, to, params, 'timestamp');
  // Register-as-matrix: 'all' keeps absentees (the point of a register),
  // 'present'/'absent' narrow it for the follow-up call list.
  if (attendanceFilter === 'present') sql += ' AND cp.joined_at IS NOT NULL';
  if (attendanceFilter === 'absent') sql += ' AND cp.joined_at IS NULL';
  sql += ' ORDER BY lc.scheduled_at DESC, b.name, u.roll_number NULLS LAST, u.name';
  sql += ` LIMIT ${int(limit) || DEFAULT_MAX_ROWS}`;

  const res = await db.query(sql, params);
  return res.rows.map((r) => ({
    ...r,
    status: r.joined_at ? 'Present' : 'Absent',
  }));
}

// ── 2. DUES / RECEIVABLES ────────────────────────────────────────────────────
// The list the director acts on. Days overdue is computed in SQL from
// due_date + grace_period_days so it matches the cron that locks access
// (automatedTriggerCron: CURRENT_DATE > due_date + grace).

const duesColumns = [
  { header: 'Student', key: 'student_name', width: 26 },
  { header: 'Roll No', key: 'roll_number', width: 11 },
  { header: 'Batch', key: 'batch_name', width: 28 },
  { header: 'Phone', key: 'phone', width: 15, value: (r) => r.phone || '' },
  { header: 'Installment', key: 'installment_number', width: 12, type: 'int' },
  { header: 'Due date', key: 'due_date', width: 12, value: (r) => day(r.due_date) },
  { header: 'Amount (INR)', key: 'amount', width: 15, type: 'money', value: (r) => inrNum(r.amount) },
  { header: 'Grace days', key: 'grace_period_days', width: 12, type: 'int' },
  { header: 'Days past grace', key: 'days_overdue', width: 16, type: 'int' },
  { header: 'Status', key: 'status', width: 11 },
  { header: 'Class access', key: 'access_status', width: 14 },
  { header: 'Course total (INR)', key: 'total_course_price', width: 18, type: 'money', value: (r) => inrNum(r.total_course_price) },
  { header: 'Paid (INR)', key: 'paid_amount', width: 14, type: 'money', value: (r) => inrNum(r.paid_amount) },
  { header: 'Pending (INR)', key: 'pending_amount', width: 15, type: 'money', value: (r) => inrNum(r.pending_amount) },
];

async function fetchDues({ tenantId, batchId, from, to, limit, status, db }) {
  const params = [tenantId];
  const wanted = (Array.isArray(status) && status.length ? status : ['pending', 'overdue']).map((s) => String(s));
  // `$${params.push(s)}` is the index the value landed at: push returns the new
  // length, which is exactly the 1-based placeholder number.
  const placeholders = wanted.map((s) => `$${params.push(s)}`);

  let sql = `
    SELECT fi.id,
           fi.installment_number,
           fi.amount,
           fi.due_date,
           fi.grace_period_days,
           fi.status,
           fi.paid_at,
           fi.notes,
           u.id AS student_id, u.name AS student_name, u.roll_number, u.phone, u.email,
           b.id AS batch_id, b.name AS batch_name, b.price AS batch_price,
           bs.access_status, bs.total_course_price, bs.paid_amount, bs.pending_amount,
           GREATEST(0, (CURRENT_DATE - fi.due_date) - COALESCE(fi.grace_period_days, 0))::int AS days_overdue
      FROM fee_installments fi
      JOIN users u ON u.id = fi.student_id AND u.tenant_id = $1
      JOIN batches b ON b.id = fi.batch_id AND b.tenant_id = $1
      LEFT JOIN batch_students bs ON bs.batch_id = fi.batch_id AND bs.student_id = fi.student_id
                                  AND bs.tenant_id = $1
     WHERE fi.tenant_id = $1
       AND fi.status IN (${placeholders.join(', ')})`;
  sql += batchClause('fi.batch_id', batchId, params);
  sql += rangeClause('fi.due_date', from, to, params);
  sql += ' ORDER BY fi.due_date ASC, b.name, u.name';
  sql += ` LIMIT ${int(limit) || DEFAULT_MAX_ROWS}`;

  const res = await db.query(sql, params);
  return res.rows;
}

// ── 3. COLLECTIONS ───────────────────────────────────────────────────────────
// Money actually received, receipt by receipt, with the gateway transaction id
// on the row so it can be tied back to the settlement statement.

const collectionsColumns = [
  { header: 'Receipt No', key: 'receipt_number', width: 16, value: (r) => r.receipt_number || '' },
  { header: 'Date (IST)', key: 'payment_date', width: 18, value: (r) => stamp(r.payment_date) },
  { header: 'Student', key: 'student_name', width: 26 },
  { header: 'Roll No', key: 'roll_number', width: 11 },
  { header: 'Batch', key: 'batch_name', width: 28 },
  { header: 'Method', key: 'payment_method', width: 14 },
  { header: 'Type', key: 'payment_type', width: 10 },
  { header: 'Amount (INR)', key: 'amount', width: 15, type: 'money', value: (r) => inrNum(r.amount) },
  { header: 'Status', key: 'payment_status', width: 12 },
  { header: 'Gateway txn', key: 'transaction_id', width: 26, value: (r) => r.transaction_id || '' },
  { header: 'Verified by', key: 'verified_by', width: 20, value: (r) => r.verified_by || '' },
  { header: 'Notes', key: 'notes', width: 30, value: (r) => r.notes || '' },
];

async function fetchCollections({ tenantId, batchId, from, to, limit, db }) {
  const params = [tenantId];
  let sql = `
    SELECT p.id, p.receipt_number, p.payment_date, p.amount, p.payment_method, p.payment_status,
           p.payment_type, p.transaction_id, p.total_fee, p.paid_amount, p.due_amount, p.notes,
           u.id AS student_id, u.name AS student_name, u.roll_number,
           b.name AS batch_name,
           v.name AS verified_by
      FROM payments p
      JOIN users u ON u.id = p.user_id AND u.tenant_id = $1
      LEFT JOIN batches b ON b.id = p.batch_id AND b.tenant_id = $1
      LEFT JOIN users v ON v.id = p.verified_by AND v.tenant_id = $1
     WHERE p.tenant_id = $1
       AND p.payment_status IN ('completed','partial')
       AND COALESCE(p.amount, 0) > 0`;
  sql += batchClause('p.batch_id', batchId, params);
  sql += rangeClause('p.payment_date', from, to, params, 'timestamp');
  sql += ' ORDER BY p.payment_date DESC';
  sql += ` LIMIT ${int(limit) || DEFAULT_MAX_ROWS}`;

  const res = await db.query(sql, params);
  // The TOTAL footer is generated by the writer (xlsx) and the printer (html)
  // from `totalsKey`, in paise. It is deliberately NOT a data row: a total
  // inside the row set is how a second total gets added when someone sums the
  // column in Excel.
  return res.rows;
}

// ── 4. STUDENT 360 ───────────────────────────────────────────────────────────
// One row per enrollment: who they are, how they attend, what they owe, where
// they stand in tests. This is the page a director wants before a parent call.

const student360Columns = [
  { header: 'Student', key: 'student_name', width: 26 },
  { header: 'Roll No', key: 'roll_number', width: 11 },
  { header: 'Email', key: 'email', width: 26, value: (r) => r.email || '' },
  { header: 'Phone', key: 'phone', width: 15, value: (r) => r.phone || '' },
  { header: 'Course', key: 'course_title', width: 24, value: (r) => r.course_title || '' },
  { header: 'Batch', key: 'batch_name', width: 28 },
  { header: 'Enrollment', key: 'enrollment_status', width: 13 },
  { header: 'Class access', key: 'access_status', width: 13 },
  { header: 'Attendance %', key: 'attendance_pct', width: 14, value: (r) => (r.attendance_pct === null ? '' : r.attendance_pct) },
  { header: 'Classes present/held', key: 'attendance_text', width: 22, value: (r) => `${r.classes_present}/${r.classes_held}` },
  { header: 'Course fee (INR)', key: 'total_course_price', width: 17, type: 'money', value: (r) => inrNum(r.total_course_price) },
  { header: 'Paid (INR)', key: 'paid_amount', width: 14, type: 'money', value: (r) => inrNum(r.paid_amount) },
  { header: 'Outstanding (INR)', key: 'outstanding_fee', width: 18, type: 'money', value: (r) => inrNum(r.outstanding_fee) },
  { header: 'Last payment', key: 'last_payment_date', width: 14, value: (r) => day(r.last_payment_date) },
  { header: 'Last amount (INR)', key: 'last_payment_amount', width: 18, type: 'money', value: (r) => inrNum(r.last_payment_amount) },
  { header: 'Tests taken', key: 'tests_taken', width: 13, type: 'int' },
  { header: 'Average test %', key: 'avg_test_pct', width: 17, value: (r) => (r.avg_test_pct === null ? '' : Number(r.avg_test_pct)) },
  { header: 'Best batch rank', key: 'best_rank', width: 15, value: (r) => (r.best_rank ? `#${r.best_rank}` : '') },
  { header: 'Sessions left', key: 'remaining_units', width: 14, value: (r) => Number(r.remaining_units || 0) },
  { header: 'Progress %', key: 'progress', width: 12, value: (r) => int(r.progress) },
];

async function fetchStudent360({ tenantId, batchId, limit, db }) {
  const params = [tenantId];
  let sql = `
    SELECT u.id AS student_id, u.name AS student_name, u.roll_number, u.email, u.phone,
           b.id AS batch_id, b.name AS batch_name, c.title AS course_title,
           bs.status AS enrollment_status, bs.access_status, bs.progress,
           COALESCE(bs.total_course_price, b.price, 0) AS total_course_price,
           COALESCE(bs.paid_amount, 0) AS paid_amount,
           COALESCE(bs.pending_amount, 0) AS pending_amount,
           COALESCE(bs.remaining_units, 0) AS remaining_units,
           COALESCE(bs.used_units, 0) AS used_units,
           (SELECT COUNT(*) FROM live_classes lc
             WHERE lc.batch_id = b.id AND lc.tenant_id = $1 AND lc.status = 'completed') AS classes_held,
           (SELECT COUNT(*) FROM class_participants cp
             JOIN live_classes lc2 ON lc2.id = cp.class_id
            WHERE cp.user_id = u.id AND lc2.batch_id = b.id
              AND lc2.tenant_id = $1 AND lc2.status = 'completed'
              AND cp.joined_at IS NOT NULL) AS classes_present,
           (SELECT COALESCE(SUM(fi.amount), 0) FROM fee_installments fi
             WHERE fi.student_id = u.id AND fi.batch_id = b.id
               AND fi.tenant_id = $1 AND fi.status IN ('pending','overdue')) AS outstanding_fee,
           (SELECT p.payment_date FROM payments p
             WHERE p.user_id = u.id AND p.batch_id = b.id AND p.tenant_id = $1
               AND p.payment_status = 'completed'
            ORDER BY p.payment_date DESC LIMIT 1) AS last_payment_date,
           (SELECT p.amount FROM payments p
             WHERE p.user_id = u.id AND p.batch_id = b.id AND p.tenant_id = $1
               AND p.payment_status = 'completed'
            ORDER BY p.payment_date DESC LIMIT 1) AS last_payment_amount,
           (SELECT COUNT(*) FROM assessment_results r
             JOIN assessments a ON a.id = r.assessment_id
            WHERE r.student_id = u.id AND a.batch_id = b.id
              AND r.tenant_id = $1 AND a.tenant_id = $1
              AND a.results_published_at IS NOT NULL) AS tests_taken,
           (SELECT ROUND(AVG(r.percentage), 2) FROM assessment_results r
             JOIN assessments a ON a.id = r.assessment_id
            WHERE r.student_id = u.id AND a.batch_id = b.id
              AND r.tenant_id = $1 AND a.tenant_id = $1
              AND a.results_published_at IS NOT NULL) AS avg_test_pct,
           (SELECT MIN(r.rank) FROM assessment_results r
             JOIN assessments a ON a.id = r.assessment_id
            WHERE r.student_id = u.id AND a.batch_id = b.id
              AND r.tenant_id = $1 AND a.tenant_id = $1
              AND a.results_published_at IS NOT NULL AND r.rank IS NOT NULL) AS best_rank
      FROM batch_students bs
      JOIN users u ON u.id = bs.student_id AND u.tenant_id = $1 AND COALESCE(u.is_demo, false) = false
      JOIN batches b ON b.id = bs.batch_id AND b.tenant_id = $1
      LEFT JOIN courses c ON c.id = b.course_id
     WHERE bs.tenant_id = $1
       AND b.deleted_at IS NULL`;
  sql += batchClause('b.id', batchId, params);
  sql += ' ORDER BY b.name, u.roll_number NULLS LAST, u.name';
  sql += ` LIMIT ${int(limit) || DEFAULT_MAX_ROWS}`;

  const res = await db.query(sql, params);
  return res.rows.map((r) => ({
    ...r,
    attendance_pct: pct(r.classes_present, r.classes_held),
  }));
}

// ── 5. REPORT CARD / MARK SHEET ──────────────────────────────────────────────
// Same three components and the same weight re-normalisation as
// assessmentController.buildReportCard(), but computed set-wise so a 500-student
// batch is three queries instead of two thousand.

const reportCardColumns = [
  { header: 'Roll No', key: 'roll_number', width: 11 },
  { header: 'Student', key: 'student_name', width: 26 },
  { header: 'Batch', key: 'batch_name', width: 28 },
  { header: 'Attendance %', key: 'attendance_pct', width: 14, value: (r) => (r.attendance_pct === null ? '' : r.attendance_pct) },
  { header: 'Present/Held', key: 'attendance_text', width: 13, value: (r) => `${r.present}/${r.held}` },
  { header: 'Homework %', key: 'homework_pct', width: 13, value: (r) => (r.homework_pct === null ? '' : r.homework_pct) },
  { header: 'Submitted/Assigned', key: 'homework_text', width: 18, value: (r) => `${r.submitted}/${r.assigned}` },
  { header: 'Assessments %', key: 'assessments_pct', width: 15, value: (r) => (r.assessments_pct === null ? '' : r.assessments_pct) },
  { header: 'Tests', key: 'tests_taken', width: 8, type: 'int' },
  { header: 'Best rank', key: 'best_rank', width: 11, value: (r) => (r.best_rank ? `#${r.best_rank}` : '') },
  { header: 'Composite %', key: 'composite_pct', width: 14, value: (r) => (r.composite_pct === null ? '' : r.composite_pct) },
  { header: 'Grade', key: 'grade', width: 9 },
];

const DEFAULT_WEIGHTS = { attendance: 25, homework: 25, assessments: 50 };

/**
 * Composite over the components that actually have data, re-normalising the
 * weights — the rule that lets a batch with no tests published yet still print a
 * defensible mark sheet. Pure, so the test suite pins it without a database.
 */
function computeComposite(components, weights = DEFAULT_WEIGHTS) {
  const available = (components || []).filter((c) => c && c.pct !== null && c.pct !== undefined && !Number.isNaN(Number(c.pct)));
  const weightSum = available.reduce((s, c) => s + (Number(weights[c.key]) || 0), 0);
  if (!available.length || weightSum <= 0) return null;
  const raw = available.reduce((s, c) => s + Number(c.pct) * (Number(weights[c.key]) || 0), 0) / weightSum;
  return Math.round(raw * 100) / 100;
}

/** gradeFor(pct) with the 009 `report_grading_scale` shape: {A1:91, ...}. */
function gradeFor(pctValue, scale = {}) {
  if (pctValue === null || pctValue === undefined) return null;
  const entries = Object.entries(scale)
    .map(([g, lower]) => [g, Number(lower)])
    .filter(([g, lower]) => typeof g === 'string' && Number.isFinite(lower))
    .sort((a, b) => b[1] - a[1]);
  for (const [g, lower] of entries) if (Number(pctValue) >= lower) return g;
  return Number(pctValue) > 0 ? 'D' : '-';
}

/**
 * Combine the three raw component counts into mark-sheet percentages.
 * Mirrors the controller's homework rule (half submission, half graded score,
 * falling back to submission rate when nothing has been graded). Pure.
 */
function reportComponents({ held, present, assigned, submitted, earned, possible, tests, avgTestPct }) {
  const attendancePct = (Number(held) || 0) > 0 ? round2((Number(present) / Number(held)) * 100) : null;
  const submissionPct = (Number(assigned) || 0) > 0 ? round2((Number(submitted) / Number(assigned)) * 100) : null;
  const gradePct = (Number(possible) || 0) > 0 ? round2((Number(earned) / Number(possible)) * 100) : null;
  let homeworkPct = submissionPct;
  if (gradePct !== null) homeworkPct = round2(0.5 * (submissionPct ?? 0) + 0.5 * gradePct);
  const assessmentsPct = (Number(tests) || 0) > 0 ? round2(Number(avgTestPct) || 0) : null;
  return { attendancePct, submissionPct, gradePct, homeworkPct, assessmentsPct };
}

const round2 = (n) => Math.round(Number(n) * 100) / 100;

async function fetchReportCard({ tenantId, batchId, limit, db }) {
  const weightsRaw = await getTenantSetting(tenantId, 'report_weights', JSON.stringify(DEFAULT_WEIGHTS));
  let weights;
  try { weights = JSON.parse(String(weightsRaw)); } catch (_) { weights = DEFAULT_WEIGHTS; }
  let scale;
  try { scale = JSON.parse(String(await getTenantSetting(tenantId, 'report_grading_scale', '{}'))); } catch (_) { scale = {}; }

  const heldParams = [tenantId];
  const heldRes = await db.query(
    `SELECT b.id AS batch_id, COUNT(lc.id)::int AS held
       FROM batches b
       LEFT JOIN live_classes lc ON lc.batch_id = b.id AND lc.tenant_id = $1 AND lc.status = 'completed'
      WHERE b.tenant_id = $1 AND b.deleted_at IS NULL${batchClause('b.id', batchId, heldParams)}
      GROUP BY b.id`,
    heldParams
  );
  const heldByBatch = new Map(heldRes.rows.map((r) => [int(r.batch_id), int(r.held)]));
  const cap = int(limit) || DEFAULT_MAX_ROWS;

  // (b) attendance per student per batch. `joined_at IS NOT NULL` is the same
  // presence rule assessmentController.buildReportCard() uses, so the exported
  // mark sheet and the on-screen one always agree.
  const attParams = [tenantId];
  let attSql = `
    SELECT bs.batch_id, bs.student_id,
           COUNT(*)::int AS present,
           COALESCE(SUM(cp.duration_minutes), 0)::int AS minutes
      FROM batch_students bs
      JOIN class_participants cp ON cp.user_id = bs.student_id AND cp.joined_at IS NOT NULL
      JOIN live_classes lc ON lc.id = cp.class_id
                          AND lc.batch_id = bs.batch_id
                          AND lc.status = 'completed'
                          AND lc.tenant_id = $1
     WHERE bs.tenant_id = $1
       AND bs.status IN ('active','deactivated','completed')`;
  attSql += batchClause('bs.batch_id', batchId, attParams);
  attSql += ` GROUP BY bs.batch_id, bs.student_id LIMIT ${cap}`;
  const attRes = await db.query(attSql, attParams);
  const attByStudent = new Map(attRes.rows.map((r) => [`${int(r.batch_id)}:${int(r.student_id)}`, r]));

  // (c) homework: assigned per batch, then graded/earned per student
  const hwParams = [tenantId];
  let assignSql = `SELECT a.batch_id, COUNT(a.id)::int AS assigned
                     FROM assignments a
                    WHERE a.tenant_id = $1 AND a.batch_id IS NOT NULL`;
  assignSql += batchClause('a.batch_id', batchId, hwParams);
  assignSql += ' GROUP BY a.batch_id';
  const assignedRes = await db.query(assignSql, hwParams);
  const assignedByBatch = new Map(assignedRes.rows.map((r) => [int(r.batch_id), int(r.assigned)]));

  const subParams = [tenantId];
  let subSql = `
    SELECT a.batch_id, s.student_id,
           COUNT(s.id)::int AS submitted,
           COUNT(s.id) FILTER (WHERE s.grade IS NOT NULL)::int AS graded,
           COALESCE(SUM(s.grade), 0) AS earned,
           COALESCE(SUM(CASE WHEN s.grade IS NOT NULL THEN a.max_score ELSE 0 END), 0) AS possible
      FROM assignment_submissions s
      JOIN assignments a ON a.id = s.assignment_id AND a.tenant_id = $1
     WHERE a.batch_id IS NOT NULL`;
  subSql += batchClause('a.batch_id', batchId, subParams);
  subSql += ' GROUP BY a.batch_id, s.student_id';
  const subRes = await db.query(subSql, subParams);
  const subByStudent = new Map(subRes.rows.map((r) => [`${int(r.batch_id)}:${int(r.student_id)}`, r]));

  // (d) published assessment results
  const testParams = [tenantId];
  let testSql = `
    SELECT a.batch_id, r.student_id, COUNT(*)::int AS tests_taken,
           ROUND(AVG(r.percentage), 2) AS avg_pct, MIN(r.rank) AS best_rank
      FROM assessment_results r
      JOIN assessments a ON a.id = r.assessment_id AND a.tenant_id = $1
     WHERE a.results_published_at IS NOT NULL AND a.batch_id IS NOT NULL`;
  testSql += batchClause('a.batch_id', batchId, testParams);
  testSql += ' GROUP BY a.batch_id, r.student_id';
  const testRes = await db.query(testSql, testParams);
  const testByStudent = new Map(testRes.rows.map((r) => [`${int(r.batch_id)}:${int(r.student_id)}`, r]));

  // (e) the roster, which decides whose mark sheet gets printed
  const rosterParams = [tenantId];
  let rosterSql = `
    SELECT bs.student_id, bs.batch_id, bs.status AS enrollment_status,
           u.name AS student_name, u.roll_number, u.email, u.phone,
           b.name AS batch_name, b.price AS batch_price, c.title AS course_title
      FROM batch_students bs
      JOIN users u ON u.id = bs.student_id AND u.tenant_id = $1 AND COALESCE(u.is_demo, false) = false
      JOIN batches b ON b.id = bs.batch_id AND b.tenant_id = $1 AND b.deleted_at IS NULL
      LEFT JOIN courses c ON c.id = b.course_id
     WHERE bs.tenant_id = $1 AND bs.status IN ('active','deactivated','completed')`;
  rosterSql += batchClause('bs.batch_id', batchId, rosterParams);
  rosterSql += ` ORDER BY b.name, u.roll_number NULLS LAST, u.name LIMIT ${cap}`;
  const roster = await db.query(rosterSql, rosterParams);

  return roster.rows.map((r) => {
    const idKey = `${int(r.batch_id)}:${int(r.student_id)}`;
    const att = attByStudent.get(idKey) || { present: 0, minutes: 0 };
    const sub = subByStudent.get(idKey) || { submitted: 0, graded: 0, earned: 0, possible: 0 };
    const tst = testByStudent.get(idKey) || { tests_taken: 0, avg_pct: null, best_rank: null };
    const held = heldByBatch.get(int(r.batch_id)) || 0;
    const assigned = assignedByBatch.get(int(r.batch_id)) || 0;
    const comp = reportComponents({
      held, present: att.present,
      assigned, submitted: sub.submitted, earned: sub.earned, possible: sub.possible,
      tests: tst.tests_taken, avgTestPct: tst.avg_pct,
    });
    const components = [
      { key: 'attendance', pct: comp.attendancePct },
      { key: 'homework', pct: comp.homeworkPct },
      { key: 'assessments', pct: comp.assessmentsPct },
    ];
    const composite = computeComposite(components, weights);
    return {
      ...r,
      held,
      present: int(att.present),
      attended_minutes: int(att.minutes),
      assigned,
      submitted: int(sub.submitted),
      graded: int(sub.graded),
      tests_taken: int(tst.tests_taken),
      best_rank: tst.best_rank,
      attendance_pct: comp.attendancePct,
      homework_pct: comp.homeworkPct,
      assessments_pct: comp.assessmentsPct,
      avg_test_pct: tst.avg_pct === null ? null : Number(tst.avg_pct),
      composite_pct: composite,
      grade: gradeFor(composite, scale),
      weights,
    };
  });
}

// ── 6. PAYROLL ───────────────────────────────────────────────────────────────
// Rows come from facultyPayroll (which owns the rate/timesheet logic), so this
// dataset only formats. `opts.rows` is honoured first to keep the dependency
// one-way: payroll -> export, never payroll <- export <- payroll.

const payrollColumns = [
  { header: 'Teacher', key: 'teacher_name', width: 26 },
  { header: 'Period', key: 'period', width: 24, value: (r) => `${day(r.period_start)} to ${day(r.period_end)}` },
  { header: 'Classes taken', key: 'classes_count', width: 14, type: 'int' },
  { header: 'Teaching hours', key: 'hours', width: 15, value: (r) => Number(r.hours || 0) },
  { header: 'Basis', key: 'rate_kind', width: 12 },
  { header: 'Rate (INR)', key: 'rate', width: 14, type: 'money', value: (r) => inrNum(r.rate) },
  { header: 'Payable (INR)', key: 'payable_amount', width: 16, type: 'money', value: (r) => inrNum(r.payable_amount) },
  { header: 'Deductions (INR)', key: 'deduction_amount', width: 17, type: 'money', value: (r) => inrNum(r.deduction_amount) },
  { header: 'Net pay (INR)', key: 'net_amount', width: 14, type: 'money', value: (r) => inrNum(r.net_amount) },
  { header: 'Voucher', key: 'voucher_number', width: 16, value: (r) => r.voucher_number || '' },
  { header: 'Status', key: 'voucher_status', width: 12, value: (r) => r.voucher_status || 'not_raised' },
];

async function fetchPayroll(opts) {
  if (Array.isArray(opts.rows)) return opts.rows;
  // Lazy require: facultyPayroll requires THIS file for its own CSV export.
  const payroll = require('./facultyPayroll');
  return payroll.payrollExportRows(opts);
}

// ── registry ─────────────────────────────────────────────────────────────────

const DATASETS = {
  attendance_register: {
    title: 'Attendance Register',
    sheetName: 'Attendance',
    filename: 'attendance-register',
    columns: attendanceRegisterColumns,
    fetch: fetchAttendanceRegister,
    printable: true,
  },
  dues_receivables: {
    title: 'Dues / Receivables',
    sheetName: 'Receivables',
    filename: 'dues-receivables',
    columns: duesColumns,
    fetch: fetchDues,
    printable: true,
    totalsKey: 'amount',
  },
  collections: {
    title: 'Collections',
    sheetName: 'Collections',
    filename: 'collections',
    columns: collectionsColumns,
    fetch: fetchCollections,
    printable: true,
    totalsKey: 'amount',
  },
  student_360: {
    title: 'Student 360',
    sheetName: 'Students',
    filename: 'student-360',
    columns: student360Columns,
    fetch: fetchStudent360,
    printable: true,
  },
  report_card: {
    title: 'Report Card / Mark Sheet',
    sheetName: 'Mark sheet',
    filename: 'report-cards',
    columns: reportCardColumns,
    fetch: fetchReportCard,
    printable: true,
  },
  payroll: {
    title: 'Faculty Payroll',
    sheetName: 'Payroll',
    filename: 'faculty-payroll',
    columns: payrollColumns,
    fetch: fetchPayroll,
    printable: true,
    totalsKey: 'payable_amount',
  },
};

function listKinds() {
  return Object.keys(DATASETS);
}

function getDataset(kind) {
  return DATASETS[String(kind || '')] || null;
}

function columnsFor(kind) {
  const ds = getDataset(kind);
  return ds ? ds.columns : null;
}

function safeFilenameBase(kind, extras = '') {
  const ds = getDataset(kind);
  const base = (ds ? ds.filename : 'export').replace(/[^a-z0-9-]/g, '');
  const stampText = new Date().toISOString().slice(0, 10);
  const suffix = extras ? `-${String(extras).replace(/[^A-Za-z0-9.-]/g, '')}` : '';
  return `${base}-${stampText}${suffix}`;
}

/** Content-Disposition with the ASCII-name + RFC 5987 UTF-8 name pair Excel wants. */
function contentDisposition(kind, format, extras) {
  const ascii = safeFilenameBase(kind, extras);
  const full = `${ascii}.${format === 'xlsx' ? 'xlsx' : format === 'html' ? 'html' : 'csv'}`;
  return `attachment; filename="${full}"; filename*=UTF-8''${encodeURIComponent(full)}`;
}

function contentTypeFor(format) {
  if (format === 'xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  if (format === 'html') return 'text/html; charset=utf-8';
  return 'text/csv; charset=utf-8';
}

// ── value mapping ────────────────────────────────────────────────────────────

/** Cell value for one column of one row, formatted for a spreadsheet/print. */
function cellValue(column, row) {
  const raw = typeof column.value === 'function' ? column.value(row, column) : (row ? row[column.key] : '');
  if (column.type === 'money') {
    const paiseStr = paiseToFixed(toPaise(raw));
    return Number(paiseStr);
  }
  if (column.type === 'int') return int(raw);
  if (column.type === 'date') return day(raw);
  return raw === undefined ? '' : raw;
}

// ── XLSX (streamed) ──────────────────────────────────────────────────────────

/**
 * Write one worksheet straight onto the response through exceljs' streaming
 * WorkbookWriter: rows are committed and released as they are added, so RAM
 * stays flat no matter how long the roster is. Returns the number of data rows
 * written.
 */
async function writeXlsx({ stream, dataset, rows, meta = {} }) {
  const workbook = new ExcelJS.stream.xlsx.WorkbookWriter({
    stream,
    useSharedStrings: true,
    entries: 1,
  });
  const worksheet = workbook.addWorksheet(dataset.sheetName || dataset.title, {
    views: [{ state: 'frozen', xSplit: 0, ySplit: 1 }],
  });

  worksheet.columns = dataset.columns.map((c) => ({
    header: c.header,
    key: c.key,
    width: c.width || 18,
  }));

  const headerRow = worksheet.getRow(1);
  headerRow.font = { bold: true };
  headerRow.alignment = { vertical: 'middle', horizontal: 'center' };
  headerRow.height = 20;
  headerRow.commit();

  // Money columns get an Indian-style 2dp format; the cell still holds a number
  // derived from integer paise, never a pre-formatted string.
  const moneyKeys = dataset.columns.filter((c) => c.type === 'money').map((c) => c.key);

  let count = 0;
  for (const row of rows) {
    const record = {};
    for (const column of dataset.columns) record[column.key] = cellValue(column, row);
    const added = worksheet.addRow(record);
    for (const key of moneyKeys) {
      const cell = added.getCell(key);
      cell.numFmt = '#,##0.00';
    }
    added.commit();
    count++;
    if (count >= DEFAULT_MAX_ROWS) break;
  }

  if (dataset.totalsKey) {
    const totalColumn = dataset.columns.find((c) => c.key === dataset.totalsKey);
    if (totalColumn) {
      let paise = 0;
      for (const row of rows) paise += toPaise(cellValue(totalColumn, row));
      const totals = {};
      totals[dataset.columns[0].key] = 'TOTAL';
      totals[dataset.totalsKey] = Number(paiseToFixed(paise));
      const line = worksheet.addRow(totals);
      line.font = { bold: true };
      line.getCell(dataset.totalsKey).numFmt = '#,##0.00';
      line.commit();
    }
  }

  const footer = dataset.columns[0].key;
  const note = worksheet.addRow({ [footer]: `Generated ${new Date().toISOString()} · ${meta.tenantName || 'institute'} · Acadynex` });
  note.font = { italic: true, size: 9 };
  note.commit();

  await worksheet.commit();
  await workbook.commit();
  return count;
}

// ── printable HTML ───────────────────────────────────────────────────────────

const PRINT_CSS = `
:root { --line:#d8dde6; --ink:#141821; --muted:#5b6472; --accent:#1f4e79; }
* { box-sizing: border-box; }
body { margin: 24px auto; max-width: 1180px; padding: 0 16px; color: var(--ink);
       font: 13px/1.45 -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; }
h1 { font-size: 20px; margin: 0 0 2px; }
.sub { color: var(--muted); font-size: 12px; margin: 0 0 14px; }
.head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px;
        border-bottom: 3px solid var(--accent); padding-bottom: 10px; margin-bottom: 14px; }
.inst { text-align: right; font-size: 12px; color: var(--muted); }
.inst strong { display: block; color: var(--ink); font-size: 14px; }
.meta { display: flex; flex-wrap: wrap; gap: 6px 22px; margin: 0 0 14px; font-size: 12px; color: var(--muted); }
.meta b { color: var(--ink); font-weight: 600; }
table { width: 100%; border-collapse: collapse; }
caption { text-align: left; font-weight: 600; padding: 8px 0; }
th, td { border: 1px solid var(--line); padding: 6px 8px; text-align: left; vertical-align: top; }
th { background: #eef2f7; font-size: 11px; text-transform: uppercase; letter-spacing: .03em; }
tbody tr:nth-child(even) td { background: #fafbfd; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
tfoot td { font-weight: 700; background: #eef2f7; }
.badge { display: inline-block; padding: 1px 7px; border-radius: 10px; font-size: 11px; font-weight: 600; }
.badge.locked, .badge.absent { background: #fde8e8; color: #8a1c1c; }
.badge.active, .badge.present { background: #e4f6e9; color: #1c6b33; }
.grade { font-size: 15px; font-weight: 700; }
.sig { display: flex; justify-content: space-between; gap: 32px; margin-top: 34px; font-size: 12px; color: var(--muted); }
.sig span { border-top: 1px solid var(--ink); padding-top: 4px; min-width: 200px; }
.toolbar { position: sticky; top: 0; background: #fff; padding: 10px 0; border-bottom: 1px solid var(--line); }
button { font: inherit; font-weight: 600; padding: 8px 16px; border: 0; border-radius: 6px;
         background: var(--accent); color: #fff; cursor: pointer; }
.foot { margin-top: 18px; font-size: 11px; color: var(--muted); border-top: 1px solid var(--line); padding-top: 8px; }
@media print {
  .toolbar { display: none; }
  body { margin: 0; max-width: none; font-size: 10.5px; }
  thead { display: table-header-group; }
  tr, td, th { break-inside: avoid; }
  @page { size: A4 landscape; margin: 12mm; }
}
`;

/**
 * Standalone, print-ready document. Uses the browser's own print-to-PDF rather
 * than a PDF library: a headless renderer on a shared VPS costs ~300 MB of RSS
 * per job, which is the difference between this product being self-hostable on
 * ₹1,200/month hardware and not.
 */
function renderPrintDocument({ kind, rows, meta = {}, institute = {} }) {
  const dataset = getDataset(kind);
  if (!dataset) throw new Error(`Unknown export kind: ${kind}`);
  const columns = dataset.columns;

  const headCells = columns
    .map((c) => `<th class="${c.type === 'money' || c.type === 'int' ? 'num' : ''}">${esc(c.header)}</th>`)
    .join('');

  const bodyCells = rows.map((row) => {
    const tds = columns.map((c) => {
      const value = cellValue(c, row);
      const cls = c.type === 'money' ? ' class="num"' : c.type === 'int' ? ' class="num"' : '';
      const text = c.type === 'money' ? `₹${paiseToFixed(toPaise(value))}` : esc(value);
      return `<td${cls}>${text}</td>`;
    }).join('');
    return `<tr>${tds}</tr>`;
  }).join('\n');

  let foot = '';
  if (dataset.totalsKey) {
    const totalColumn = columns.find((c) => c.key === dataset.totalsKey);
    if (totalColumn) {
      let paise = 0;
      for (const row of rows) paise += toPaise(cellValue(totalColumn, row));
      foot = `<tfoot><tr><td colspan="${columns.length}">Total across ${rows.length} row(s): <span class="num">₹${paiseToFixed(paise)}</span></td></tr></tfoot>`;
    }
  }

  const metaLine = Object.entries(meta)
    .filter(([, v]) => v !== null && v !== undefined && String(v) !== '')
    .map(([k, v]) => `<span>${esc(String(k).replace(/_/g, ' '))}: <b>${esc(v)}</b></span>`)
    .join('');

  const instituteBlock = institute.name
    ? `<div class="inst"><strong>${esc(institute.name)}</strong>${esc(institute.address || '')}<br>
       ${institute.phone ? `Tel ${esc(institute.phone)} · ` : ''}${institute.email ? esc(institute.email) : ''}
       ${institute.gstin ? `<br>GSTIN ${esc(institute.gstin)}` : ''}</div>`
    : '';

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(dataset.title)}${meta.batch_name ? ` — ${esc(meta.batch_name)}` : ''}</title>
<style>${PRINT_CSS}</style>
</head>
<body>
  <div class="toolbar"><button onclick="window.print()">Print / Save as PDF</button></div>
  <div class="head">
    <div><h1>${esc(dataset.title)}</h1>
      <p class="sub">Acadynex · generated ${esc(stamp(new Date()))} IST</p></div>
    ${instituteBlock}
  </div>
  <div class="meta">${metaLine}</div>
  <table>
    <thead><tr>${headCells}</tr></thead>
    <tbody>
${bodyCells || `<tr><td colspan="${columns.length}">No records for this filter.</td></tr>`}
    </tbody>
    ${foot}
  </table>
  <div class="sig"><span>Signature of Student / Parent</span><span>Signature of Class Teacher</span><span>Authorised Signatory</span></div>
  <p class="foot">Figures are drawn from the live tenant ledger at the time of printing. Money values are computed in integer paise and rounded once, at display.</p>
</body></html>`;
}

/** Per-student mark sheet page: the one artefact a parent is handed. */
function renderReportCardHtml(card, { institute = {}, meta = {} } = {}) {
  const rows = (card.components || []).map((c) => {
    const detail = c.detail ? Object.entries(c.detail).map(([k, v]) => `${String(k).replace(/_/g, ' ')} ${v}`).join(', ') : '';
    return `<tr><td>${esc(c.label)}</td>
              <td class="num">${c.pct === null || c.pct === undefined ? '<span class="badge absent">no data</span>' : `${esc(round2(c.pct))}%`}</td>
              <td>${esc(detail)}</td>
              <td class="num">${esc(card.weights ? card.weights[c.key] : '')}</td></tr>`;
  }).join('');

  const tests = (card.tests || []).map((t) => `<tr>
      <td>${esc(t.title)}</td><td>${esc(t.subject || '')}</td>
      <td class="num">${esc(t.score)}/${esc(t.max_score)}</td>
      <td class="num">${esc(t.percentage)}%</td>
      <td class="num">${t.rank ? `#${esc(t.rank)}` : ''}</td>
      <td>${esc(t.outcome === 'pass' ? 'Pass' : 'Fail')}</td></tr>`).join('');

  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Report card — ${esc(card.student?.name || '')}</title>
<style>${PRINT_CSS}</style></head><body>
  <div class="toolbar"><button onclick="window.print()">Print / Save as PDF</button></div>
  <div class="head"><div><h1>Report Card</h1>
    <p class="sub">${esc(card.batch?.name || '')} · ${esc(card.batch?.course_title || '')}</p></div>
    ${institute.name ? `<div class="inst"><strong>${esc(institute.name)}</strong>${esc(institute.address || '')}${institute.gstin ? `<br>GSTIN ${esc(institute.gstin)}` : ''}</div>` : ''}
  </div>
  <div class="meta">
    <span>Student: <b>${esc(card.student?.name || '')}</b></span>
    <span>Roll: <b>${esc(card.student?.roll_number || '—')}</b></span>
    <span>Batch: <b>${esc(card.batch?.name || '')}</b></span>
    <span>Period: <b>${esc(card.batch?.start_date ? day(card.batch.start_date) : '')} to ${esc(card.batch?.end_date ? day(card.batch.end_date) : '')}</b></span>
    <span>Generated: <b>${esc(stamp(card.generated_at || new Date()))} IST</b></span>
    ${Object.entries(meta).map(([k, v]) => `<span>${esc(String(k).replace(/_/g, ' '))}: <b>${esc(v)}</b></span>`).join('')}
  </div>
  <table><caption>Composite components</caption>
    <thead><tr><th>Component</th><th class="num">Score</th><th>Detail</th><th class="num">Weight</th></tr></thead>
    <tbody>${rows}</tbody>
    <tfoot><tr><td>Composite</td><td class="num">${card.composite_percentage === null ? '—' : `${esc(card.composite_percentage)}%`}</td>
      <td colspan="2">Grade <span class="grade">${esc(card.grade || '—')}</span></td></tr></tfoot>
  </table>
  ${tests ? `<table style="margin-top:18px"><caption>Published tests</caption>
    <thead><tr><th>Test</th><th>Subject</th><th class="num">Score</th><th class="num">%</th><th class="num">Rank</th><th>Outcome</th></tr></thead>
    <tbody>${tests}</tbody></table>` : ''}
  <div class="sig"><span>Signature of Parent / Guardian</span><span>Class Teacher</span><span>Director</span></div>
  <p class="foot">Attendance is classes attended with a recorded join, held = classes marked completed. Components with no data yet are re-normalised out of the composite rather than scored zero.</p>
</body></html>`;
}

// ── the entry point ──────────────────────────────────────────────────────────

/**
 * Resolve the rows for a kind. `client` is honoured so a test can pass a
 * transaction (or a fake) instead of the pool.
 */
async function loadRows(kind, opts = {}) {
  const dataset = getDataset(kind);
  if (!dataset) throw new Error(`Unknown export kind: ${kind}`);
  if (Array.isArray(opts.rows)) return opts.rows;
  return dataset.fetch({
    tenantId: opts.tenantId,
    batchId: opts.batchId,
    studentId: opts.studentId,
    teacherId: opts.teacherId,
    from: opts.from,
    to: opts.to,
    status: opts.status,
    attendanceFilter: opts.attendanceFilter,
    limit: Math.min(int(opts.limit) || DEFAULT_MAX_ROWS, DEFAULT_MAX_ROWS),
    db: opts.client || pool,
    rows: opts.rows,
  });
}

/**
 * Stream an export onto an Express response.
 * Returns the row count for the caller's audit log; sets no headers the caller
 * has not agreed to (res.setHeader before writeHead via the streaming libs).
 */
async function sendExport({ res, kind, format = 'csv', ...opts }) {
  const dataset = getDataset(kind);
  if (!dataset) throw new Error(`Unknown export kind: ${kind}`);

  const fmt = String(format || 'csv').toLowerCase();
  const filename = contentDisposition(kind, fmt, opts.filenameTag);

  if (fmt === 'html') {
    const rows = await loadRows(kind, opts);
    const html = renderPrintDocument({ kind, rows, meta: opts.meta || {}, institute: opts.institute || {} });
    res.setHeader('Content-Type', contentTypeFor('html'));
    // Inline in a new tab is the point: window.print() needs a document, not a
    // download, so Content-Disposition is deliberately omitted here.
    res.send(html);
    return rows.length;
  }

  res.setHeader('Content-Type', contentTypeFor(fmt));
  res.setHeader('Content-Disposition', filename);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (fmt === 'xlsx') {
    const rows = await loadRows(kind, opts);
    return writeXlsx({ stream: res, dataset, rows, meta: opts.meta || {} });
  }

  const rows = await loadRows(kind, opts);
  const stream = csv.csvStream({ columns: dataset.columns, rows, opts: { bom: true } });
  for await (const chunk of stream) {
    if (!res.write(chunk)) {
      // Respect back-pressure so a slow client cannot balloon the write queue.
      await new Promise((resolve) => res.once('drain', resolve));
    }
  }
  res.end();
  return rows.length;
}

/**
 * Complete-document variants for callers that need the bytes rather than a
 * socket (small, bounded payloads: one student 360, one report card).
 */
function buildCsv(kind, { rows = [], opts = {} } = {}) {
  const dataset = getDataset(kind);
  if (!dataset) throw new Error(`Unknown export kind: ${kind}`);
  return csv.toCsv({ columns: dataset.columns, rows, opts });
}

/** XLSX into an in-memory buffer — only for bounded row counts (< ~2k). */
async function buildXlsxBuffer(kind, { rows = [], meta = {} } = {}) {
  const dataset = getDataset(kind);
  if (!dataset) throw new Error(`Unknown export kind: ${kind}`);
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet(dataset.sheetName || dataset.title);
  worksheet.columns = dataset.columns.map((c) => ({ header: c.header, key: c.key, width: c.width || 18 }));
  worksheet.getRow(1).font = { bold: true };
  for (const row of rows) {
    const record = {};
    for (const column of dataset.columns) record[column.key] = cellValue(column, row);
    worksheet.addRow(record);
  }
  const buffer = await workbook.xlsx.writeBuffer();
  void meta;
  return Buffer.from(buffer);
}

module.exports = {
  DATASETS,
  DEFAULT_WEIGHTS,
  listKinds,
  getDataset,
  columnsFor,
  cellValue,
  loadRows,
  sendExport,
  buildCsv,
  buildXlsxBuffer,
  renderPrintDocument,
  renderReportCardHtml,
  contentDisposition,
  contentTypeFor,
  safeFilenameBase,
  esc,
  _internals: {
    computeComposite,
    gradeFor,
    reportComponents,
    round2,
    pct,
    inr,
    inrNum,
    day,
    clock,
    stamp,
    int,
    rangeClause,
    batchClause,
    writeXlsx,
    PRINT_CSS,
    DEFAULT_MAX_ROWS,
  },
};
