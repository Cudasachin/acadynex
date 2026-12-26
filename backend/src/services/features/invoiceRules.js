'use strict';

/**
 * invoiceRules.js — PURE invoice + EMI math. No database, no network, no
 * Date.now() hidden inside (callers pass dates). Tested by
 * backend/tests/invoices.test.cjs without a DB.
 *
 * Money: integer MINOR units + ISO-4217 code. NEVER floats. Time: UTC.
 */

// ── GST invoice numbering: TENANT/FY/SEQ ─────────────────────────────────────

/** Indian financial year for a date (Apr–Mar): '2026-27'. */
function fyForDate(d = new Date()) {
  const dt = new Date(d);
  const y = dt.getUTCFullYear();
  const startYear = dt.getUTCMonth() >= 3 ? y : y - 1; // April starts the FY
  return { fy: `${startYear}-${String((startYear + 1) % 100).padStart(2, '0')}`, startYear, endYear: startYear + 1 };
}

/** "ACAD/2026-27/000123" — tenant prefix sanitised, seq zero-padded to 6. */
function buildInvoiceNo({ tenantPrefix = 'INV', fy, seq }) {
  const p = String(tenantPrefix || 'INV').replace(/[^A-Z0-9-]/gi, '').toUpperCase() || 'INV';
  if (!/^\d{4}-\d{2}$/.test(String(fy || ''))) throw new RangeError('fy must look like 2026-27');
  const n = parseInt(seq, 10);
  if (!Number.isSafeInteger(n) || n < 1) throw new RangeError('seq must be a positive integer');
  return `${p}/${fy}/${String(n).padStart(6, '0')}`;
}

function parseInvoiceNo(invoiceNo) {
  const m = String(invoiceNo || '').match(/^([A-Z0-9-]+)\/(\d{4}-\d{2})\/(\d{1,10})(-CN\d+)?$/i);
  if (!m) return null;
  return { tenantPrefix: m[1].toUpperCase(), fy: m[2], seq: Number(m[3]), creditSuffix: m[4] || null };
}

// ── GST tax split: CGST/SGST (intrastate) vs IGST (interstate) ───────────────

/**
 * Half-up GST on integer minor units. Intrastate splits the tax into equal
 * CGST/SGST halves (odd paisa goes to SGST); interstate puts it all on IGST.
 * Returns { cgstMinor, sgstMinor, igstMinor, taxMinor, totalMinor }.
 */
function taxSplit({ subtotalMinor, gstPercent = 18, interstate = false }) {
  const sub = Math.max(0, Math.round(Number(subtotalMinor) || 0));
  const gst = Math.max(0, Number(gstPercent) || 0);
  const taxMinor = Math.floor((sub * gst + 50) / 100);
  if (interstate) return { cgstMinor: 0, sgstMinor: 0, igstMinor: taxMinor, taxMinor, totalMinor: sub + taxMinor };
  const cgstMinor = Math.floor(taxMinor / 2);
  return { cgstMinor, sgstMinor: taxMinor - cgstMinor, igstMinor: 0, taxMinor, totalMinor: sub + taxMinor };
}

/** Line totals: lines are [{ qty, rate_minor }]; returns { subtotalMinor, ...taxSplit }. */
function linesTotals({ lines = [], gstPercent = 18, interstate = false }) {
  const subtotalMinor = (Array.isArray(lines) ? lines : []).reduce((a, l) => {
    const qty = Math.max(0, Math.round(Number(l.qty) || 0));
    const rate = Math.max(0, Math.round(Number(l.rate_minor) || 0));
    return a + qty * rate;
  }, 0);
  return { subtotalMinor, ...taxSplit({ subtotalMinor, gstPercent, interstate }) };
}

// ── EMI split: amounts sum EXACTLY to the total ──────────────────────────────

/** Remainder lands on the LAST instalment so the schedule sums exactly. */
function emiSplit({ totalMinor, numInstallments }) {
  const total = Math.max(0, Math.round(Number(totalMinor) || 0));
  const n = parseInt(numInstallments, 10);
  if (!Number.isSafeInteger(n) || n < 1) throw new RangeError('numInstallments must be a positive integer');
  const base = Math.floor(total / n);
  return Array.from({ length: n }, (_, i) => ({
    seq: i + 1,
    amountMinor: i === n - 1 ? total - base * (n - 1) : base,
  }));
}

const EMI_FREQUENCIES = ['weekly', 'fortnightly', 'monthly', 'quarterly'];

const { addUtcMonthsClamped } = require('../../utils/money');

/** UTC due dates for each instalment, ISO yyyy-mm-dd. */
function emiDueDates({ startsOn, numInstallments, frequency = 'monthly' }) {
  if (!EMI_FREQUENCIES.includes(frequency)) throw new RangeError(`Unknown EMI frequency: ${frequency}`);
  const n = parseInt(numInstallments, 10);
  if (!Number.isSafeInteger(n) || n < 1) throw new RangeError('numInstallments must be a positive integer');
  const start = new Date(startsOn);
  if (Number.isNaN(start.getTime())) throw new RangeError('Invalid startsOn date');
  return Array.from({ length: n }, (_, i) => {
    let d;
    if (frequency === 'weekly') {
      d = new Date(start);
      d.setUTCDate(d.getUTCDate() + 7 * i);
    } else if (frequency === 'fortnightly') {
      d = new Date(start);
      d.setUTCDate(d.getUTCDate() + 14 * i);
    } else if (frequency === 'quarterly') {
      d = addUtcMonthsClamped(start, 3 * i);
    } else {
      d = addUtcMonthsClamped(start, i);
    }
    return d.toISOString().slice(0, 10);
  });
}

// ── Credit notes: clamp the refund to the uncredited balance ─────────────────

/**
 * Returns { creditMinor, totalCreditedMinor, outstandingMinor } — all >= 0.
 * A refund above the outstanding balance is clamped, never negative.
 */
function creditNoteMath({ invoiceTotalMinor, creditedMinor = 0, refundMinor }) {
  const total = Math.max(0, Math.round(Number(invoiceTotalMinor) || 0));
  const credited = Math.max(0, Math.round(Number(creditedMinor) || 0));
  const want = Math.round(Number(refundMinor));
  if (!Number.isSafeInteger(want) || want <= 0) throw new RangeError('refundMinor must be a positive integer');
  const creditMinor = Math.min(want, Math.max(0, total - credited));
  return { creditMinor, totalCreditedMinor: credited + creditMinor, outstandingMinor: total - credited - creditMinor };
}

const INVOICE_STATUSES = ['issued', 'partial', 'paid', 'credit_note', 'cancelled'];

function isInvoicePayable(status) {
  return status === 'issued' || status === 'partial';
}

// ── Role scoping for invoice reads (pure SQL-fragment builder) ───────────────
// Admins see the whole tenant ledger. A student sees only rows billed to them;
// a teacher sees invoices of students they teach (their earnings-relevant
// subset). Returns a WHERE fragment + ordered params so routes stay
// injection-safe. `startIdx` is the next $ placeholder index.
function invoiceScopeClause(role, userId, startIdx) {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id < 1) throw new RangeError('userId must be a positive integer');
  const idx = Number(startIdx);
  if (!Number.isSafeInteger(idx) || idx < 1) throw new RangeError('startIdx must be a positive integer');
  if (role === 'student') {
    return { clause: `AND i.student_id = $${idx}`, params: [id] };
  }
  if (role === 'teacher') {
    return {
      clause: `AND i.student_id IN (SELECT DISTINCT bs.student_id FROM batch_students bs JOIN batch_teachers bt ON bt.batch_id = bs.batch_id WHERE bt.teacher_id = $${idx})`,
      params: [id],
    };
  }
  return { clause: '', params: [] };
}

module.exports = {
  fyForDate,
  buildInvoiceNo,
  parseInvoiceNo,
  taxSplit,
  linesTotals,
  emiSplit,
  emiDueDates,
  EMI_FREQUENCIES,
  creditNoteMath,
  INVOICE_STATUSES,
  isInvoicePayable,
  invoiceScopeClause,
};
