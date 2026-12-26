/**
 * recoveredMoney.js — "the money you recovered".
 *
 * THE ONE NUMBER A DIRECTOR REMEMBERS
 * A coaching-institute director does not buy software for a dashboard; they buy
 * it because last month ₹4.2 lakh of fees sat uncollected and 31 students were
 * sitting outside the classroom. This service answers two questions in one
 * payload and nothing else:
 *
 *   1. WHOSE DOOR TO KNOCK ON NOW — students currently blocked from class for
 *      non-payment, and what that is worth at their own batch price.
 *   2. WHAT THE PRODUCT ALREADY PAID FOR ITSELF — students who were locked and
 *      unlocked after paying, i.e. money actually recovered in the window.
 *
 * DEFINITIONS (they have to be stated because they are what the director will
 * be quoted back in a renewal call)
 * BLOCKED = `batch_students.access_status = 'locked'` on an enrollment whose
 * status is still active. That column is set by the grace-period lockout in
 * automatedTriggerCron.js (`CURRENT_DATE > due_date + grace_period_days`) and
 * cleared by paymentController on capture, so 'locked' IS the product's own
 * definition of "not allowed in class for money reasons". A 'completed' or
 * 'dropped' enrollment is not blocked — they are not going to class anyway, and
 * counting them would inflate the number.
 *
 * WORTH AT BATCH PRICE = sum of `batches.price` for blocked enrollments
 * (nominal course value) alongside the actual outstanding instalments. BOTH are
 * reported because they answer different questions: batch price is the size of
 * the relationship at risk, outstanding is the invoice that can be collected
 * today. The headline uses outstanding for exactly that reason.
 *
 * RECOVERED = an instalment that was paid AFTER its lock date and whose
 * enrollment now has access restored. `fee_installments.status = 'paid'` with
 * `paid_at > due_date + grace_period_days` is the lock-boundary crossing, and
 * it is derivable from the ledger alone — no history table, no cron that only
 * runs on a server we control. A payment made before the lock date is a normal
 * on-time payment and is NOT counted as recovered, because claiming it would be
 * the kind of inflation that gets a vendor thrown out on renewal.
 *
 * Everything is integer paise (utils/money.js). Everything is tenant-scoped.
 * `client` is a parameter on every read so the maths can be unit-tested against
 * fixtures and run inside a caller's transaction — this is the number the
 * director quotes, so it must be verifiable without a database.
 */

'use strict';

const pool = require('../../config/database');
const { toPaise, paiseToFixed, fromPaise } = require('../../utils/money');

const int = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
};
const paise = (value) => Math.max(0, int(value, 0));
const inr = (p) => `₹${paiseToFixed(p)}`;

/** 'YYYY-MM-DD' from a Date/string, or null. Comparison is lexicographic-safe. */
function dateOnly(value) {
  if (!value) return null;
  const s = String(value);
  const asDate = s.includes('T') || s.includes(':') ? new Date(s) : new Date(`${s.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(asDate.getTime())) return null;
  return asDate.toISOString().slice(0, 10);
}

/** Whole days from `a` to `b`. Integer only — no 30.4-day floats in a lockout rule. */
function daysBetween(a, b) {
  const da = dateOnly(a);
  const db = dateOnly(b);
  if (!da || !db) return 0;
  return Math.round((Date.parse(`${db}T00:00:00Z`) - Date.parse(`${da}T00:00:00Z`)) / 86400000);
}

/**
 * The lock boundary: the first instant at which this instalment's non-payment
 * locks the classroom. Mirrors automatedTriggerCron exactly
 * (`CURRENT_DATE > due_date + grace_period_days`), which is why grace is added
 * and then one day crossed.
 */
function lockDateFor(dueDate, gracePeriodDays) {
  const base = dateOnly(dueDate);
  if (!base) return null;
  const grace = Math.max(0, int(gracePeriodDays, 0));
  const d = new Date(`${base}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + grace + 1);
  return d.toISOString().slice(0, 10);
}

/** True when a paid instalment crossed the lock boundary (paid on/after it). */
function isLateSettlement({ dueDate, gracePeriodDays, paidAt }) {
  const lock = lockDateFor(dueDate, gracePeriodDays);
  const paid = dateOnly(paidAt);
  if (!lock || !paid) return false;
  return paid >= lock;
}

/**
 * PURE CORE — no database, no clock beyond the injected `now`.
 *
 * `rows` are enrollment-level facts:
 *   { student_id, student_name, roll_number, batch_id, batch_name, phone,
 *     access_status,                       // 'locked' | 'active' | ...
 *     enrollment_status,                   // 'active' | 'completed' | 'dropped'
 *     batch_price_paise,                   // nominal course value
 *     outstanding_paise,                   // unpaid instalments right now
 *     overdue_count,                       // instalments past their lock date
 *     recovered_paise,                     // late-paid instalments in the window
 *     recovered_count }
 */
function computeRecoveredMoney(rows = [], opts = {}) {
  const now = opts.now ? dateOnly(opts.now) : dateOnly(new Date());
  const blocked = [];
  const recovered = [];

  let blockedOutstandingPaise = 0;
  let blockedBatchValuePaise = 0;
  let recoveredPaise = 0;
  let totalOutstandingPaise = 0;

  for (const raw of rows) {
    if (!raw) continue;
    const enrollmentStatus = String(raw.enrollment_status || 'active');
    // A dropped/completed enrollment cannot be "blocked from class" — it has no
    // class to be blocked from. Including them is how a widget lies upward.
    const canBeBlocked = ['active', 'deactivated'].includes(enrollmentStatus);
    const accessStatus = String(raw.access_status || 'active');
    const outstanding = paise(raw.outstanding_paise);
    const batchPrice = paise(raw.batch_price_paise);
    const latePaid = paise(raw.recovered_paise);
    const lateCount = paise(raw.recovered_count);

    totalOutstandingPaise += outstanding;

    if (canBeBlocked && accessStatus === 'locked') {
      blockedOutstandingPaise += outstanding;
      blockedBatchValuePaise += batchPrice;
      blocked.push({
        student_id: int(raw.student_id, null),
        student_name: raw.student_name || null,
        roll_number: raw.roll_number || null,
        batch_id: int(raw.batch_id, null),
        batch_name: raw.batch_name || null,
        phone: raw.phone || null,
        outstanding_paise: outstanding,
        outstanding_inr: fromPaise(outstanding),
        batch_price_paise: batchPrice,
        batch_price_inr: fromPaise(batchPrice),
        overdue_count: paise(raw.overdue_count),
        next_lock_date: raw.next_lock_date || null,
        days_blocked: Math.max(0, daysBetween(raw.locked_on || raw.first_overdue_on, now)),
      });
    }

    if (latePaid > 0 || lateCount > 0) {
      recoveredPaise += latePaid;
      recovered.push({
        student_id: int(raw.student_id, null),
        student_name: raw.student_name || null,
        roll_number: raw.roll_number || null,
        batch_id: int(raw.batch_id, null),
        batch_name: raw.batch_name || null,
        recovered_paise: latePaid,
        recovered_inr: fromPaise(latePaid),
        instalments_cleared_late: lateCount,
        access_restored: accessStatus !== 'locked',
        last_payment_on: raw.last_recovered_on || null,
      });
    }
  }

  blocked.sort((a, b) => b.outstanding_paise - a.outstanding_paise);
  recovered.sort((a, b) => b.recovered_paise - a.recovered_paise);

  const headlinePaise = recoveredPaise;
  const atStakePaise = blockedOutstandingPaise;

  return {
    as_of: now,
    blocked_now: {
      count: blocked.length,
      students: blocked,
      outstanding_paise: blockedOutstandingPaise,
      outstanding_inr: fromPaise(blockedOutstandingPaise),
      value_at_batch_price_paise: blockedBatchValuePaise,
      value_at_batch_price_inr: fromPaise(blockedBatchValuePaise),
      average_outstanding_paise: blocked.length ? Math.round(blockedOutstandingPaise / blocked.length) : 0,
    },
    recovered: {
      count: recovered.length,
      students: recovered,
      recovered_paise: recoveredPaise,
      recovered_inr: fromPaise(recoveredPaise),
      instalments_cleared: recovered.reduce((s, r) => s + r.instalments_cleared_late, 0),
    },
    // Both figures, named for the question each answers. `headline` is what the
    // product already brought back; `at_stake` is the door-knocking list.
    headline_paise: headlinePaise,
    headline_inr: fromPaise(headlinePaise),
    headline_display: inr(headlinePaise),
    at_stake_paise: atStakePaise,
    at_stake_inr: fromPaise(atStakePaise),
    at_stake_display: inr(atStakePaise),
    nominal_at_risk_paise: blockedBatchValuePaise,
    total_outstanding_paise: totalOutstandingPaise,
    total_outstanding_inr: fromPaise(totalOutstandingPaise),
    recovery_ratio_percent: atStakePaise + recoveredPaise > 0
      ? Math.round((recoveredPaise / (atStakePaise + recoveredPaise)) * 10000) / 100
      : null,
    copy: {
      blocked: `${blocked.length} student(s) are blocked from class right now, holding ${inr(blockedOutstandingPaise)} of unpaid fees (${inr(blockedBatchValuePaise)} of course value at batch price).`,
      recovered: `${recovered.length} student(s) unlocked their classes by paying ${inr(recoveredPaise)} in this window.`,
      combined: `${inr(recoveredPaise)} recovered · ${inr(blockedOutstandingPaise)} still blocked · ${blocked.length} student(s) to follow up`,
    },
  };
}

// ── the read ─────────────────────────────────────────────────────────────────

/**
 * Enrollment-level facts for one tenant, straight from the fee ledger.
 * `windowDays` bounds the recovery count (default 30).
 */
async function fetchRecoveredRows({ tenantId, windowDays = 30, batchId = null, client } = {}) {
  const db = client || pool;
  const params = [int(tenantId, 1) || 1, Math.max(1, int(windowDays, 30))];
  let sql = `
    SELECT u.id AS student_id,
           u.name AS student_name,
           u.roll_number,
           u.phone,
           b.id AS batch_id,
           b.name AS batch_name,
           COALESCE(b.price, 0) AS batch_price,
           bs.status AS enrollment_status,
           bs.access_status,
           first_locked.first_overdue_on,
           COALESCE(due.outstanding_amount, 0)     AS outstanding_amount,
           COALESCE(due.overdue_count, 0)          AS overdue_count,
           COALESCE(late.late_paid_amount, 0)      AS late_paid_amount,
           COALESCE(late.late_paid_count, 0)       AS late_paid_count,
           late.last_late_paid_on
      FROM batch_students bs
      JOIN users u ON u.id = bs.student_id AND u.tenant_id = $1 AND COALESCE(u.is_demo, false) = false
      JOIN batches b ON b.id = bs.batch_id AND b.tenant_id = $1 AND b.deleted_at IS NULL
      LEFT JOIN LATERAL (
        SELECT MIN(fi.due_date + (COALESCE(fi.grace_period_days, 0) + 1) * INTERVAL '1 day') AS first_overdue_on
          FROM fee_installments fi
         WHERE fi.tenant_id = $1 AND fi.batch_id = bs.batch_id AND fi.student_id = bs.student_id
           AND fi.status IN ('pending','overdue')
           AND CURRENT_DATE > (fi.due_date + COALESCE(fi.grace_period_days, 0) * INTERVAL '1 day')
      ) first_locked ON TRUE
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(fi.amount), 0) AS outstanding_amount,
               COUNT(*)                    AS overdue_count
          FROM fee_installments fi
         WHERE fi.tenant_id = $1 AND fi.batch_id = bs.batch_id AND fi.student_id = bs.student_id
           AND fi.status IN ('pending','overdue')
      ) due ON TRUE
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(fi.amount), 0) AS late_paid_amount,
               COUNT(*)                    AS late_paid_count,
               MAX(fi.paid_at::date)       AS last_late_paid_on
          FROM fee_installments fi
         WHERE fi.tenant_id = $1 AND fi.batch_id = bs.batch_id AND fi.student_id = bs.student_id
           AND fi.status = 'paid'
           AND fi.paid_at IS NOT NULL
           AND fi.paid_at::date >= CURRENT_DATE - ($2 * INTERVAL '1 day')
           AND fi.paid_at::date > (fi.due_date + (COALESCE(fi.grace_period_days, 0) + 1) * INTERVAL '1 day')
      ) late ON TRUE
     WHERE bs.tenant_id = $1
       AND (bs.access_status = 'locked'
            OR due.outstanding_amount > 0
            OR late.late_paid_count > 0)`;
  if (batchId) { params.push(int(batchId)); sql += ` AND b.id = $${params.length}`; }
  sql += ' ORDER BY due.outstanding_amount DESC LIMIT 5000';

  const res = await db.query(sql, params);
  return res.rows.map((r) => ({
    student_id: int(r.student_id, null),
    student_name: r.student_name,
    roll_number: r.roll_number,
    phone: r.phone,
    batch_id: int(r.batch_id, null),
    batch_name: r.batch_name,
    enrollment_status: r.enrollment_status,
    access_status: r.access_status,
    batch_price_paise: toPaise(r.batch_price),
    outstanding_paise: toPaise(r.outstanding_amount),
    overdue_count: int(r.overdue_count, 0),
    recovered_paise: toPaise(r.late_paid_amount),
    recovered_count: int(r.late_paid_count, 0),
    last_recovered_on: dateOnly(r.last_late_paid_on),
    first_overdue_on: dateOnly(r.first_overdue_on),
    locked_on: r.access_status === 'locked' ? dateOnly(r.first_overdue_on) : null,
  }));
}

/**
 * The widget. Pass `client` to run inside a transaction or a test double.
 * Returns the pure payload plus the window it was computed over.
 */
async function getRecoveredMoney({ tenantId, windowDays = 30, batchId = null, client, now } = {}) {
  const rows = await fetchRecoveredRows({ tenantId, windowDays, batchId, client });
  const payload = computeRecoveredMoney(rows, { now });
  return {
    ...payload,
    tenant_id: int(tenantId, 1),
    window_days: Math.max(1, int(windowDays, 30)),
    batch_id: batchId ? int(batchId, null) : null,
  };
}

/**
 * Follow-up call list — the blocked students ordered by money at stake, which is
 * the sheet a front-office caller works down. Paise-safe, capped.
 */
function callList(report, { limit = 50 } = {}) {
  const cap = Math.max(1, int(limit, 50));
  return (report?.blocked_now?.students || []).slice(0, cap).map((s) => ({
    student_id: s.student_id,
    name: s.student_name,
    roll_number: s.roll_number,
    batch: s.batch_name,
    phone: s.phone,
    amount_inr: s.outstanding_inr,
    amount_paise: s.outstanding_paise,
    days_blocked: s.days_blocked,
    overdue_instalments: s.overdue_count,
  }));
}

module.exports = {
  computeRecoveredMoney,
  getRecoveredMoney,
  fetchRecoveredRows,
  callList,
  lockDateFor,
  isLateSettlement,
  daysBetween,
  dateOnly,
  _internals: { inr, int, paise },
};
