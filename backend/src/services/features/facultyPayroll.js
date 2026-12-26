/**
 * facultyPayroll.js — timesheets from real classroom presence, priced by a
 * tenant-scoped rate card, paid out as RECORDS ONLY.
 *
 * WHY THE TIMESHEET IS NOT A FORM A TEACHER FILLS IN
 * The join/leave timestamps already exist in `class_participants` for every class
 * the teacher was in — the same rows that produce attendance. Deriving the
 * timesheet from them means the institute's pay run and the platform's own
 * attendance truth can never disagree, and it removes the invoice-audit fight
 * every coaching centre has at month end ("I taught 96 hours, you recorded 88").
 * Two consequences encoded below:
 *
 *   1. A class with no `left_at` is capped at its scheduled duration
 *      (`live_classes.duration`) rather than run to NOW(). A teacher who forgets
 *      to leave must not accrue a 14-hour session; equally their real class must
 *      not vanish. The entry is flagged `capped: true` so the payslip says so.
 *   2. `batches.min_class_duration_minutes` (000_complete_schema) is honoured: a
 *      7-minute aborted call is not a class under most coaching-institute
 *      contracts. Such entries are listed, excluded from the payable total, and
 *      reported with the reason — silently dropping them is how a teacher
 *      discovers a missing ₹1,200 three weeks later.
 *
 * MONEY: integer paise throughout, via utils/money.js. A per-hour rate is stored
 * as paise-per-HOUR and applied as `round(minutes x rate / 60)` PER ENTRY, so the
 * sum of the entries equals the payable total exactly. Rounding once on the
 * monthly total would make the payslip not add up line by line, which is the
 * single most common payroll argument.
 *
 * NO MONEY MOVEMENT. A payout voucher is an accounting record: number, period,
 * hours, rate snapshot, amount, approver. This module never calls a payment
 * gateway, never creates a `payments` row, never touches a bank. The director
 * pays the teacher outside the product; the product's job is to prove the number.
 *
 * TIMEZONE: the pay calendar is IST (+05:30) because that is the business day the
 * institute runs. Classes crossing midnight are split at the IST boundary by
 * `splitEntryByDay`, so 23:10-00:40 lands as 50 minutes on one date and 40 on the
 * next — the rule that makes a monthly roster reconcile.
 */

'use strict';

const pool = require('../../config/database');
const { toPaise, paiseToFixed, fromPaise } = require('../../utils/money');

const IST_OFFSET_MINUTES = 330; // +05:30, the institute's own calendar
const int = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
};
const RATE_KINDS = ['per_hour', 'per_class'];

// ── pure time maths ──────────────────────────────────────────────────────────

const ms = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.getTime();
};

/** Whole minutes between two instants, never negative, never a float of hours. */
function minutesBetween(joinedAt, leftAt, { capMinutes = null, now = Date.now() } = {}) {
  const start = ms(joinedAt);
  if (start === null) return 0;
  let end = ms(leftAt);
  if (end === null) end = Number(now);
  if (end < start) return 0;
  let minutes = Math.round((end - start) / 60000);
  const cap = int(capMinutes, 0);
  if (cap > 0 && minutes > cap) minutes = cap;
  return Math.max(0, minutes);
}

/** 'YYYY-MM-DD' in a fixed UTC-offset calendar (IST by default). */
function dayInOffset(epochMs, offsetMinutes = IST_OFFSET_MINUTES) {
  return new Date(epochMs + offsetMinutes * 60000).toISOString().slice(0, 10);
}

/**
 * Split one presence entry at the pay-calendar midnight.
 * Returns [{ date, minutes }] with the minutes summing exactly to the entry —
 * the property the "hours across midnight" test pins.
 */
function splitEntryByDay(entry, { offsetMinutes = IST_OFFSET_MINUTES, capMinutes = null, now = Date.now() } = {}) {
  const start = ms(entry.joined_at ?? entry.joinedAt);
  if (start === null) return [];
  let end = ms(entry.left_at ?? entry.leftAt);
  let capped = false;
  if (end === null) { end = Number(now); capped = true; }
  const cap = int(capMinutes ?? entry.duration ?? entry.class_duration_minutes, 0);
  if (cap > 0 && end - start > cap * 60000) {
    end = start + cap * 60000;
    capped = true;
  }
  if (end <= start) return [];

  const buckets = [];
  let cursor = start;
  while (cursor < end) {
    const local = new Date(cursor + offsetMinutes * 60000);
    // Next local midnight, expressed back in epoch ms.
    const nextMidnightLocal = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() + 1) - offsetMinutes * 60000;
    const sliceEnd = Math.min(end, nextMidnightLocal);
    const minutes = Math.round((sliceEnd - cursor) / 60000);
    if (minutes > 0) buckets.push({ date: dayInOffset(cursor, offsetMinutes), minutes, capped });
    cursor = sliceEnd;
    if (minutes <= 0) break;
  }
  return buckets;
}

// ── pure pricing ─────────────────────────────────────────────────────────────

/** Convert Date or string into YYYY-MM-DD cleanly without JS Date.toString() bugs. */
function isoDayStr(value) {
  if (!value) return '';
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString().slice(0, 10);
  const s = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s.slice(0, 10) : d.toISOString().slice(0, 10);
}

/** Rate rows are effective-dated; the latest row whose effective_from <= date wins. */
function rateForDate(rates, date, { fallback = null } = {}) {
  const wanted = isoDayStr(date);
  const candidates = (rates || [])
    .filter((r) => r && r.effective_from)
    .filter((r) => isoDayStr(r.effective_from) <= wanted)
    .filter((r) => !r.effective_to || isoDayStr(r.effective_to) >= wanted)
    .sort((a, b) => (isoDayStr(a.effective_from) < isoDayStr(b.effective_from) ? 1 : -1));
  if (candidates.length) return candidates[0];
  return fallback || null;
}

/**
 * Payable paise for one entry.
 *   per_hour  -> round(minutes x rate_paise / 60), rounded per entry
 *   per_class -> rate_paise once, only when the entry counts as a class
 * A non-payable entry (below the batch minimum) prices to 0 rather than
 * disappearing, so the payslip shows why.
 */
function amountForEntry(entry, rate) {
  if (!rate) return { payable_paise: 0, basis: null, reason: 'NO_RATE_ON_FILE' };
  const kind = String(rate.rate_kind || 'per_hour');
  const ratePaise = Math.max(0, int(rate.amount_paise, 0));
  if (entry.payable === false) {
    return { payable_paise: 0, basis: kind, reason: entry.exclusion_reason || 'ENTRY_EXCLUDED', rate_paise: ratePaise };
  }
  if (kind === 'per_class') {
    return { payable_paise: ratePaise, basis: kind, rate_paise: ratePaise, formula: `1 class × ₹${paiseToFixed(ratePaise)}` };
  }
  const minutes = Math.max(0, int(entry.minutes, 0));
  const payable = Math.floor((minutes * ratePaise) / 60 + 0.5);
  return {
    payable_paise: payable,
    basis: 'per_hour',
    rate_paise: ratePaise,
    minutes,
    formula: `${minutes} min × ₹${paiseToFixed(ratePaise)}/h ÷ 60 = ₹${paiseToFixed(payable)}`,
  };
}

/**
 * PURE PAYROLL ROLLUP. `entries` are presence rows:
 *   { teacher_id, teacher_name, class_id, class_date?, joined_at, left_at,
 *     duration, batch_name, payable?, exclusion_reason? }
 * `ratesByTeacher` is { teacher_id: [faculty_rates rows] }.
 */
function computePayroll(entries = [], ratesByTeacher = {}, opts = {}) {
  const offset = int(opts.offsetMinutes, IST_OFFSET_MINUTES);
  const adjustments = opts.adjustments || {};
  const byTeacher = new Map();

  for (const entry of entries) {
    if (!entry || !entry.teacher_id) continue;
    const id = int(entry.teacher_id, 0);
    if (!byTeacher.has(id)) {
      byTeacher.set(id, {
        teacher_id: id,
        teacher_name: entry.teacher_name || null,
        entries: [],
        classes_total: 0,
        classes_payable: 0,
        minutes_total: 0,
        minutes_payable: 0,
        payable_paise: 0,
        excluded: [],
        days: new Map(),
      });
    }
    const acc = byTeacher.get(id);
    const rates = ratesByTeacher[id] || [];
    const date = isoDayStr(entry.class_date) || dayInOffset(ms(entry.joined_at) ?? Date.now(), offset);
    const rate = rateForDate(rates, date);
    const capMinutes = int(entry.duration ?? entry.class_duration_minutes, 0);
    const minutes = minutesBetween(entry.joined_at, entry.left_at, {
      capMinutes,
      now: opts.now,
    });
    const payableFlag = entry.payable === false ? false : true;
    const priced = amountForEntry(
      { minutes, payable: payableFlag, exclusion_reason: entry.exclusion_reason },
      rate
    );

    acc.classes_total++;
    acc.minutes_total += minutes;
    if (payableFlag) {
      acc.classes_payable++;
      acc.minutes_payable += minutes;
      acc.payable_paise += priced.payable_paise;
    } else {
      acc.excluded.push({ class_id: entry.class_id || null, date, minutes, reason: priced.reason });
    }

    for (const bucket of splitEntryByDay({ joined_at: entry.joined_at, left_at: entry.left_at }, { offsetMinutes: offset, capMinutes, now: opts.now })) {
      acc.days.set(bucket.date, (acc.days.get(bucket.date) || 0) + bucket.minutes);
    }

    acc.entries.push({
      class_id: entry.class_id || null,
      batch_name: entry.batch_name || null,
      class_title: entry.class_title || null,
      date,
      joined_at: entry.joined_at,
      left_at: entry.left_at || null,
      minutes,
      capped: entry.left_at ? false : true,
      payable: payableFlag,
      rate_basis: priced.basis,
      rate_paise: priced.rate_paise ?? (rate ? int(rate.amount_paise, 0) : 0),
      payable_paise: priced.payable_paise,
      formula: priced.formula || null,
      exclusion_reason: payableFlag ? null : priced.reason,
    });
  }

  const teachers = [...byTeacher.values()].map((acc) => {
    const adjust = int(adjustments[acc.teacher_id] ?? adjustments[String(acc.teacher_id)] ?? 0, 0);
    const dayTotals = [...acc.days.entries()]
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([date, minutes]) => ({ date, minutes, hours: hoursFromMinutes(minutes) }));
    const gross = acc.payable_paise;
    return {
      teacher_id: acc.teacher_id,
      teacher_name: acc.teacher_name,
      classes_total: acc.classes_total,
      classes_payable: acc.classes_payable,
      classes_excluded: acc.excluded.length,
      minutes_total: acc.minutes_total,
      minutes_payable: acc.minutes_payable,
      hours_total: hoursFromMinutes(acc.minutes_total),
      hours_payable: hoursFromMinutes(acc.minutes_payable),
      payable_paise: gross,
      adjustment_paise: adjust,
      net_paise: gross + adjust,
      payable_inr: fromPaise(gross),
      net_inr: fromPaise(gross + adjust),
      currency: 'INR',
      days: dayTotals,
      entries: acc.entries,
      excluded: acc.excluded,
    };
  }).sort((a, b) => b.payable_paise - a.payable_paise);

  const totals = teachers.reduce((sum, t) => ({
    classes_payable: sum.classes_payable + t.classes_payable,
    minutes_payable: sum.minutes_payable + t.minutes_payable,
    payable_paise: sum.payable_paise + t.payable_paise,
    adjustment_paise: sum.adjustment_paise + t.adjustment_paise,
    net_paise: sum.net_paise + t.net_paise,
  }), { classes_payable: 0, minutes_payable: 0, payable_paise: 0, adjustment_paise: 0, net_paise: 0 });

  return {
    as_of: new Date(opts.now || Date.now()).toISOString(),
    period: { from: opts.from || null, to: opts.to || null },
    teachers,
    totals: {
      ...totals,
      hours_payable: hoursFromMinutes(totals.minutes_payable),
      teachers: teachers.length,
      payable_inr: fromPaise(totals.payable_paise),
      net_inr: fromPaise(totals.net_paise),
    },
    money_moved: false,
    note: 'Vouchers are accounting records. Acadynex never executes a faculty payment.',
  };
}

/** Whole-integer-safe hours: 90 -> 1.50, 1 -> 0.02. Half-up onto hundredths. */
function hoursFromMinutes(minutes) {
  const m = Math.max(0, int(minutes, 0));
  const hundredths = Math.floor((m * 100) / 60 + 0.5); // hours in 1/100 units
  return Number(paiseToFixed(hundredths));
}

// ── the reads ────────────────────────────────────────────────────────────────

/**
 * Presence rows for every teacher in the window. Roles are explicit: a student
 * row must never price as a class, and `role` is the only thing that separates
 * the two inside class_participants.
 */
async function fetchPresence({ tenantId, from, to, teacherId, client, limit = 20000 }) {
  const db = client || pool;
  const params = [int(tenantId, 1) || 1];
  let sql = `
    SELECT cp.user_id AS teacher_id,
           u.name AS teacher_name,
           u.role AS teacher_role,
           lc.id AS class_id,
           lc.title AS class_title,
           lc.batch_id,
           b.name AS batch_name,
           b.min_class_duration_minutes,
           (lc.scheduled_at + interval '5 hours 30 minutes')::date AS class_date,
           cp.joined_at,
           cp.left_at,
           CASE
             WHEN cp.left_at IS NULL THEN COALESCE(lc.duration, NULLIF(lc.actual_duration_minutes, 0)::int, 60)
             ELSE COALESCE(LEAST(NULLIF(lc.actual_duration_minutes, 0)::int, COALESCE(lc.duration, 60) + 30), lc.duration, 60)
           END AS duration,
           lc.status AS class_status
      FROM class_participants cp
      JOIN live_classes lc ON lc.id = cp.class_id AND lc.tenant_id = $1
      JOIN users u ON u.id = cp.user_id AND u.tenant_id = $1
                  AND u.role IN ('teacher','admin','sub_admin','channel_partner')
      JOIN batches b ON b.id = lc.batch_id AND b.tenant_id = $1
     WHERE cp.tenant_id = $1
       AND cp.joined_at IS NOT NULL
       AND lc.status IN ('completed','live')`;
  // class_participants.joined_at is a naive TIMESTAMP holding UTC, so an IST date
  // bound is that date minus the 5:30 offset. Written as an interval rather than
  // an AT TIME ZONE chain so the comparison stays a plain timestamp-to-timestamp
  // one and the constant folds before the scan.
  if (from) { params.push(String(from).slice(0, 10)); sql += ` AND cp.joined_at >= ($${params.length}::date - interval '5 hours 30 minutes')`; }
  if (to) { params.push(String(to).slice(0, 10)); sql += ` AND cp.joined_at < (($${params.length}::date + interval '1 day') - interval '5 hours 30 minutes')`; }
  if (teacherId) { params.push(int(teacherId, 0)); sql += ` AND cp.user_id = $${params.length}`; }
  sql += ` ORDER BY cp.joined_at LIMIT ${Math.max(1, int(limit, 20000))}`;

  const res = await db.query(sql, params);
  // Batch minimum applied here so the exclusion reason is attached at the source.
  return res.rows.map((r) => {
    const minutes = minutesBetween(r.joined_at, r.left_at, { capMinutes: int(r.duration, 0) });
    const minimum = int(r.min_class_duration_minutes, 0);
    return {
      ...r,
      minutes,
      payable: minimum > 0 ? minutes >= minimum : minutes > 0,
      exclusion_reason: minimum > 0 && minutes < minimum ? `BELOW_BATCH_MINIMUM_${minimum}MIN` : (minutes <= 0 ? 'ZERO_DURATION' : null),
    };
  });
}

/** Active rate rows for the tenant, newest first per teacher. */
async function fetchRates({ tenantId, teacherId, asOf, client } = {}) {
  const db = client || pool;
  const params = [int(tenantId, 1) || 1];
  let sql = `
    SELECT id, teacher_id, rate_kind, amount_paise, currency,
           effective_from, effective_to, is_active, notes
      FROM faculty_rates
     WHERE tenant_id = $1 AND is_active = TRUE`;
  if (teacherId) { params.push(int(teacherId, 0)); sql += ` AND teacher_id = $${params.length}`; }
  if (asOf) {
    params.push(String(asOf).slice(0, 10));
    sql += ` AND effective_from <= $${params.length}::date
              AND (effective_to IS NULL OR effective_to >= $${params.length}::date)`;
  }
  sql += ' ORDER BY teacher_id, effective_from DESC';
  const res = await db.query(sql, params);
  const grouped = {};
  for (const row of res.rows) {
    const key = int(row.teacher_id, 0);
    if (!grouped[key]) grouped[key] = [];
    grouped[key].push(row);
  }
  return grouped;
}

/**
 * The payroll screen. Period defaults to the current IST month.
 */
async function getPayroll({ tenantId, from, to, teacherId, client, adjustments } = {}) {
  const db = client || pool;
  const id = int(tenantId, 1) || 1;
  const defaults = defaultMonth(new Date());
  const rangeFrom = from || defaults.from;
  const rangeTo = to || defaults.to;

  const [presence, ratesByTeacher] = await Promise.all([
    fetchPresence({ tenantId: id, from: rangeFrom, to: rangeTo, teacherId, client: db }),
    fetchRates({ tenantId: id, teacherId, client: db }),
  ]);
  const report = computePayroll(presence, ratesByTeacher, {
    from: rangeFrom, to: rangeTo, adjustments,
  });
  report.tenant_id = id;
  report.rate_coverage = report.teachers.map((t) => ({
    teacher_id: t.teacher_id,
    teacher_name: t.teacher_name,
    has_rate: (ratesByTeacher[t.teacher_id] || []).length > 0,
  })).filter((t) => !t.has_rate);
  if (report.rate_coverage.length) {
    report.warnings = [`${report.rate_coverage.length} teacher(s) taught in this period but have no active faculty_rates row; their payable amount is ₹0.00 until a rate is set.`];
  }
  return report;
}

function defaultMonth(now = new Date()) {
  const ist = new Date(now.getTime() + IST_OFFSET_MINUTES * 60000);
  const y = ist.getUTCFullYear();
  const m = ist.getUTCMonth();
  const pad = (n) => String(n).padStart(2, '0');
  const lastDay = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return {
    from: `${y}-${pad(m + 1)}-01`,
    to: `${y}-${pad(m + 1)}-${pad(lastDay)}`,
    label: `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m]} ${y}`,
  };
}

/** Rows for exportService's `payroll` dataset (one per teacher per period). */
async function payrollExportRows({ tenantId, from, to, teacherId, client } = {}) {
  const report = await getPayroll({ tenantId, from, to, teacherId, client });
  const vouchers = await fetchVouchers({ tenantId, from: report.period.from, to: report.period.to, client });
  const byTeacher = new Map(vouchers.map((v) => [int(v.teacher_id, 0), v]));
  return report.teachers.map((t) => {
    const voucher = byTeacher.get(t.teacher_id);
    return {
      teacher_id: t.teacher_id,
      teacher_name: t.teacher_name,
      period_start: report.period.from,
      period_end: report.period.to,
      classes_count: t.classes_payable,
      classes_excluded: t.classes_excluded,
      hours: t.hours_payable,
      minutes_payable: t.minutes_payable,
      rate_kind: (t.entries[0] && t.entries[0].rate_basis) || 'per_hour',
      rate: t.entries[0] ? fromPaise(t.entries[0].rate_paise) : 0,
      payable_amount: fromPaise(t.payable_paise),
      deduction_amount: fromPaise(Math.min(0, t.adjustment_paise)),
      net_amount: fromPaise(t.net_paise),
      voucher_number: voucher ? voucher.voucher_number : '',
      voucher_status: voucher ? voucher.status : 'not_raised',
    };
  });
}

// ── vouchers: records, never payments ───────────────────────────────────────

/** Deterministic voucher number: institute, teacher, period. */
function voucherNumber({ tenantId, teacherId, periodStart, periodEnd, sequence = 1 }) {
  const norm = (d) => isoDayStr(d).replace(/-/g, '');
  return `PAY-${int(tenantId, 1)}-${int(teacherId, 0)}-${norm(periodStart)}${norm(periodEnd)}-${String(int(sequence, 1)).padStart(3, '0')}`;
}

/**
 * Raise (or refresh) the payout record for a teacher-period. Idempotent on the
 * UNIQUE (tenant, teacher, period_start, period_end) key, so clicking twice
 * updates the same voucher instead of creating a second obligation.
 */
async function createPayoutVoucher({ tenantId, teacherId, from, to, client, createdBy, notes, adjustments }) {
  const db = client || pool;
  const id = int(tenantId, 1) || 1;
  const teacher = int(teacherId, 0);
  if (!teacher) return { ok: false, status: 400, error: 'teacher_id is required' };

  const defaults = defaultMonth(new Date());
  const periodStart = String(from || defaults.from).slice(0, 10);
  const periodEnd = String(to || defaults.to).slice(0, 10);
  if (periodStart > periodEnd) return { ok: false, status: 400, error: 'period start is after period end' };

  const [presence, ratesByTeacher, teacherRow] = await Promise.all([
    fetchPresence({ tenantId: id, from: periodStart, to: periodEnd, teacherId: teacher, client: db }),
    fetchRates({ tenantId: id, teacherId, client: db }),
    db.query('SELECT id, name, tenant_id FROM users WHERE id = $2 AND tenant_id = $1', [id, teacher]),
  ]);
  if (!teacherRow.rows.length) return { ok: false, status: 404, error: 'Teacher not found' };

  const payroll = computePayroll(presence, ratesByTeacher, { from: periodStart, to: periodEnd, adjustments });
  const row = payroll.teachers[0] || null;
  const payable = row ? int(row.payable_paise, 0) : 0;
  const adjustment = row ? int(row.adjustment_paise, 0) : 0;
  const net = payable + adjustment;

  const res = await db.query(
    `INSERT INTO payout_vouchers
       (tenant_id, teacher_id, period_start, period_end, classes_count, teaching_minutes,
        payable_paise, adjustment_paise, net_paise, currency, rate_snapshot, voucher_number,
        status, created_by, notes, raised_at)
     VALUES ($1, $2, $3::date, $4::date, $5, $6, $7, $8, $9, 'INR', $10::jsonb, $11, 'draft', $12, $13, NOW())
     ON CONFLICT (tenant_id, teacher_id, period_start, period_end) DO UPDATE
        SET classes_count = CASE
              WHEN payout_vouchers.status IN ('approved', 'recorded') THEN payout_vouchers.classes_count
              ELSE EXCLUDED.classes_count END,
            teaching_minutes = CASE
              WHEN payout_vouchers.status IN ('approved', 'recorded') THEN payout_vouchers.teaching_minutes
              ELSE EXCLUDED.teaching_minutes END,
            payable_paise = CASE
              WHEN payout_vouchers.status IN ('approved', 'recorded') THEN payout_vouchers.payable_paise
              ELSE EXCLUDED.payable_paise END,
            adjustment_paise = CASE
              WHEN payout_vouchers.status IN ('approved', 'recorded') THEN payout_vouchers.adjustment_paise
              ELSE EXCLUDED.adjustment_paise END,
            net_paise = CASE
              WHEN payout_vouchers.status IN ('approved', 'recorded') THEN payout_vouchers.net_paise
              ELSE EXCLUDED.net_paise END,
            rate_snapshot = CASE
              WHEN payout_vouchers.status IN ('approved', 'recorded') THEN payout_vouchers.rate_snapshot
              ELSE EXCLUDED.rate_snapshot END,
            notes = COALESCE(EXCLUDED.notes, payout_vouchers.notes),
            -- An approved voucher is never silently re-priced under an approver.
            status = CASE WHEN payout_vouchers.status IN ('approved','recorded')
                          THEN payout_vouchers.status ELSE 'draft' END,
            updated_at = NOW()
     RETURNING *`,
    [
      id, teacher, periodStart, periodEnd,
      row ? row.classes_payable : 0,
      row ? row.minutes_payable : 0,
      payable, adjustment, net,
      JSON.stringify({
        basis: row && row.entries[0] ? row.entries[0].rate_basis : 'per_hour',
        rate_paise: row && row.entries[0] ? row.entries[0].rate_paise : 0,
        hours: row ? row.hours_payable : 0,
        classes_excluded: row ? row.classes_excluded : 0,
        excluded: row ? row.excluded : [],
        formulas: (row ? row.entries : []).slice(0, 40).map((e) => e.formula).filter(Boolean),
      }),
      voucherNumber({ tenantId: id, teacherId: teacher, periodStart, periodEnd }),
      createdBy ? int(createdBy, null) : null,
      notes ? String(notes).slice(0, 500) : null,
    ]
  );
  return { ok: true, status: 201, voucher: res.rows[0], payroll: row };
}

async function createAllPayoutVouchers({ tenantId, from, to, client, createdBy, notes } = {}) {
  const db = client || pool;
  const id = int(tenantId, 1) || 1;
  const defaults = defaultMonth(new Date());
  const periodStart = String(from || defaults.from).slice(0, 10);
  const periodEnd = String(to || defaults.to).slice(0, 10);
  if (periodStart > periodEnd) return { ok: false, status: 400, error: 'period start is after period end' };

  const report = await getPayroll({ tenantId: id, from: periodStart, to: periodEnd, client: db });
  const vouchers = [];
  for (const t of report.teachers || []) {
    const out = await createPayoutVoucher({
      tenantId: id,
      teacherId: t.teacher_id,
      from: periodStart,
      to: periodEnd,
      client: db,
      createdBy,
      notes,
    });
    if (out.ok && out.voucher) vouchers.push(out.voucher);
  }
  return { ok: true, status: 201, created: vouchers.length, vouchers };
}

async function fetchVouchers({ tenantId, from, to, teacherId, status, client } = {}) {
  const db = client || pool;
  const params = [int(tenantId, 1) || 1];
  let sql = `
    SELECT v.id, v.teacher_id, u.name AS teacher_name, v.period_start, v.period_end,
           v.classes_count, v.teaching_minutes, v.payable_paise, v.adjustment_paise, v.net_paise,
           v.currency, v.voucher_number, v.status, v.raised_at, v.approved_at, v.approved_by,
           v.notes, v.rate_snapshot
      FROM payout_vouchers v
      JOIN users u ON u.id = v.teacher_id AND u.tenant_id = $1
     WHERE v.tenant_id = $1`;
  if (from) { params.push(String(from).slice(0, 10)); sql += ` AND v.period_end >= $${params.length}::date`; }
  if (to) { params.push(String(to).slice(0, 10)); sql += ` AND v.period_start <= $${params.length}::date`; }
  if (teacherId) { params.push(int(teacherId, 0)); sql += ` AND v.teacher_id = $${params.length}`; }
  if (status) { params.push(String(status)); sql += ` AND v.status = $${params.length}`; }
  sql += ' ORDER BY v.period_start DESC, u.name';
  const res = await db.query(sql, params);
  return res.rows;
}

/**
 * Approve or mark-recorded a voucher. `recorded` means "paid, we are only noting
 * it": the column set and the CHECK constraints make it impossible for this
 * module to look like it moved money.
 */
async function setVoucherStatus({ tenantId, voucherId, status, client, actorId }) {
  const db = client || pool;
  const allowed = ['draft', 'approved', 'recorded', 'void'];
  if (!allowed.includes(String(status))) return { ok: false, status: 400, error: `status must be one of ${allowed.join(', ')}` };
  const res = await db.query(
    `UPDATE payout_vouchers
        SET status = $3,
            approved_by = CASE WHEN $3 IN ('approved','recorded') THEN $4 ELSE approved_by END,
            approved_at = CASE WHEN $3 IN ('approved','recorded') THEN NOW() ELSE approved_at END,
            updated_at = NOW()
      WHERE id = $2 AND tenant_id = $1
      RETURNING *`,
    [int(tenantId, 1) || 1, int(voucherId, 0), String(status), actorId ? int(actorId, null) : null]
  );
  if (!res.rows.length) return { ok: false, status: 404, error: 'Voucher not found' };
  return { ok: true, voucher: res.rows[0] };
}

/**
 * Set or supersede a teacher's rate. Rates are effective-dated, so a historical
 * period's payroll never changes when today's rate is negotiated: the old row is
 * closed at effective_to and the new one starts the next day.
 */
async function upsertFacultyRate({ tenantId, teacherId, rateKind, amountPaise, effectiveFrom, effectiveTo, client, createdBy, notes }) {
  const db = client || pool;
  const kind = String(rateKind || 'per_hour');
  if (!RATE_KINDS.includes(kind)) return { ok: false, status: 400, error: `rate_kind must be one of ${RATE_KINDS.join(', ')}` };
  const amount = int(amountPaise, toPaise(amountPaise));
  if (amount < 0) return { ok: false, status: 400, error: 'amount must be zero or positive' };
  const from = isoDayStr(effectiveFrom || new Date());
  const id = int(tenantId, 1) || 1;
  const teacher = int(teacherId, 0);
  if (!teacher) return { ok: false, status: 400, error: 'teacher_id is required' };

  const teacherRes = await db.query('SELECT id, name FROM users WHERE id = $2 AND tenant_id = $1', [id, teacher]);
  if (!teacherRes.rows.length) return { ok: false, status: 404, error: 'Teacher not found' };

  // Close any open row that starts before the new period so two rates cannot
  // both claim the same teacher-day.
  await db.query(
    `UPDATE faculty_rates
        SET effective_to = ($3::date - 1), updated_at = NOW()
      WHERE tenant_id = $1 AND teacher_id = $2 AND is_active = TRUE
        AND effective_from < $3::date
        AND (effective_to IS NULL OR effective_to >= $3::date)`,
    [id, teacher, from]
  );

  const res = await db.query(
    `INSERT INTO faculty_rates
       (tenant_id, teacher_id, rate_kind, amount_paise, currency, effective_from, effective_to, notes, created_by)
     VALUES ($1, $2, $3, $4, 'INR', $5::date, $6::date, $7, $8)
     RETURNING *`,
    [id, teacher, kind, amount, from, effectiveTo ? String(effectiveTo).slice(0, 10) : null,
      notes ? String(notes).slice(0, 300) : null, createdBy ? int(createdBy, null) : null]
  );
  return { ok: true, status: 201, rate: res.rows[0] };
}

module.exports = {
  IST_OFFSET_MINUTES,
  RATE_KINDS,
  minutesBetween,
  dayInOffset,
  splitEntryByDay,
  rateForDate,
  amountForEntry,
  hoursFromMinutes,
  computePayroll,
  defaultMonth,
  voucherNumber,
  fetchPresence,
  fetchRates,
  getPayroll,
  payrollExportRows,
  createPayoutVoucher,
  createAllPayoutVouchers,
  fetchVouchers,
  setVoucherStatus,
  upsertFacultyRate,
};
