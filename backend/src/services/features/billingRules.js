'use strict';

/**
 * billingRules.js — PURE billing logic. No database, no network, no Date.now()
 * hidden inside (callers pass `now`). Tested by backend/tests/billing.test.cjs
 * without a DB. DB orchestration lives in services/billingService.js.
 *
 * Money rule: integer MINOR units + ISO-4217 code everywhere. NEVER floats,
 * NEVER hardcoded FX rates — rates arrive as arguments from fxService.
 */

// ── Currency ────────────────────────────────────────────────────────────────

const MINOR_DIGITS = {
  JPY: 0, KRW: 0, VND: 0, CLP: 0, XAF: 0, XOF: 0, BIF: 0, RWF: 0, UGX: 0,
  KWD: 3, BHD: 3, OMR: 3, JOD: 3, TND: 3,
};

function minorDigits(currency) {
  return MINOR_DIGITS[String(currency || '').toUpperCase()] ?? 2;
}

function normalizeCurrency(code) {
  return String(code || '').trim().toUpperCase();
}

function isIso4217(code) {
  return /^[A-Z]{3}$/.test(normalizeCurrency(code));
}

/** Major units (string/number, e.g. "1999.50") → integer minor units. Half-up. */
function toMinor(amountMajor, currency) {
  const digits = minorDigits(currency);
  const factor = 10 ** digits;
  const s = String(amountMajor ?? '').trim().replace(/,/g, '');
  if (!s) return 0;
  const m = s.match(/^(-?\d+)(?:\.(\d*))?$/);
  if (!m) return 0;
  const sign = m[1].startsWith('-') ? -1 : 1;
  const intPart = Math.abs(parseInt(m[1], 10));
  const frac = ((m[2] || '') + '0'.repeat(digits + 1)).slice(0, digits + 1);
  let minor = intPart * factor + Number(frac.slice(0, digits) || 0);
  if (Number(frac[digits] || 0) >= 5) minor += 1; // half-up on the guard digit
  return sign * minor;
}

/** Integer minor units → major units as a fixed string ("1999.50"). */
function fromMinor(amountMinor, currency) {
  const digits = minorDigits(currency);
  const factor = 10 ** digits;
  const v = Math.round(Number(amountMinor) || 0);
  const sign = v < 0 ? '-' : '';
  const abs = Math.abs(v);
  const major = Math.floor(abs / factor);
  if (digits === 0) return `${sign}${major}`;
  return `${sign}${major}.${String(abs % factor).padStart(digits, '0')}`;
}

/**
 * Localised display. Uses Intl only — no FX, no conversion here.
 * formatMoney(199950, 'INR', 'en-IN') → "₹1,999.50"
 */
function formatMoney(amountMinor, currency, locale = 'en-IN') {
  const code = normalizeCurrency(currency) || 'INR';
  const digits = minorDigits(code);
  const major = Math.round(Number(amountMinor) || 0) / 10 ** digits;
  try {
    return new Intl.NumberFormat(locale, { style: 'currency', currency: code }).format(major);
  } catch {
    return `${code} ${fromMinor(amountMinor, code)}`;
  }
}

// ── FX conversion (integer math; rates passed in, never hardcoded) ───────────

/**
 * Convert integer minor units between currencies.
 * Rates are "units of currency per 1 INR" as rational {num, den} pairs, so the
 * math stays in integers: minor_in_inr-equivalent → target minor.
 *
 * Simpler contract used here: rateToInr = how much 1 unit of the currency is
 * worth in INR (major), passed as a NUMERIC string. Conversion:
 *   value_inr_major = fromMajor * fromRate / (10^fromDigits)
 *   toMinor = round(value_inr_major * 10^toDigits / toRate)
 * computed with BigInt to avoid float error.
 */
function convertMinor(amountMinor, fromCurrency, toCurrency, fromRateToInr, toRateToInr) {
  const from = normalizeCurrency(fromCurrency);
  const to = normalizeCurrency(toCurrency);
  const amt = BigInt(Math.round(Number(amountMinor) || 0));
  if (from === to) return Number(amt);
  const SCALE = 1000000n;
  const fromRate = BigInt(Math.round(Number(fromRateToInr) * 1e6));
  const toRate = BigInt(Math.round(Number(toRateToInr) * 1e6));
  if (fromRate <= 0n || toRate <= 0n) throw new RangeError('FX rate must be positive');
  const fromFactor = BigInt(10 ** minorDigits(from));
  const toFactor = BigInt(10 ** minorDigits(to));
  // toMinor = amt * fromRate * toFactor / (fromFactor * toRate), half-up
  const num = amt * fromRate * toFactor;
  const den = fromFactor * toRate;
  const q = num / den;
  const rem = num % den;
  const rounded = rem * 2n >= den ? q + 1n : q;
  return Number(rounded);
}

// ── Quotes (server-side calc) ───────────────────────────────────────────────

/**
 * Server-side quote: base + GST, all integers. gstPercent as number (e.g. 18).
 * Returns { baseMinor, taxMinor, totalMinor, currency }.
 */
function quoteTotals({ baseMinor, currency = 'INR', gstPercent = 18 }) {
  const base = Math.max(0, Math.round(Number(baseMinor) || 0));
  const gst = Math.max(0, Number(gstPercent) || 0);
  // Half-up: (base * gst + 50) / 100 with integer division.
  const taxMinor = Math.floor((base * gst + 50) / 100);
  return { baseMinor: base, taxMinor, totalMinor: base + taxMinor, currency: normalizeCurrency(currency) };
}

// ── GST invoice numbering ───────────────────────────────────────────────────

/** Indian financial year for a date (Apr–Mar): returns { fy: '2026-27', start, end }. */
function fyForDate(d = new Date()) {
  const dt = new Date(d);
  const y = dt.getUTCFullYear();
  const m = dt.getUTCMonth(); // 0-based
  const startYear = m >= 3 ? y : y - 1; // April (3) starts the FY
  const endShort = String((startYear + 1) % 100).padStart(2, '0');
  return { fy: `${startYear}-${endShort}`, startYear, endYear: startYear + 1 };
}

/** "ACAD/2026-27/000123" — prefix sanitised, seq zero-padded to 6. */
function formatInvoiceNo({ prefix = 'INV', fy, seq }) {
  const p = String(prefix || 'INV').replace(/[^A-Z0-9-]/gi, '').toUpperCase() || 'INV';
  const n = Math.max(0, parseInt(seq, 10) || 0);
  return `${p}/${fy}/${String(n).padStart(6, '0')}`;
}

function parseInvoiceNo(invoiceNo) {
  const m = String(invoiceNo || '').match(/^([A-Z0-9-]+)\/(\d{4}-\d{2})\/(\d{1,10})$/i);
  if (!m) return null;
  return { prefix: m[1].toUpperCase(), fy: m[2], seq: Number(m[3]) };
}

// ── Subscriptions ───────────────────────────────────────────────────────────

const BILLING_CYCLES = ['weekly', 'monthly', 'quarterly', 'half_yearly', 'yearly'];

const CYCLE_MONTHS = { weekly: 0, monthly: 1, quarterly: 3, half_yearly: 6, yearly: 12 };

const { addUtcMonthsClamped } = require('../../utils/money');

/** Next period end in UTC for a cycle starting at `from`. */
function nextPeriodEnd(from, cycle) {
  const d = new Date(from);
  if (cycle === 'weekly') {
    d.setUTCDate(d.getUTCDate() + 7);
    return d;
  }
  const months = CYCLE_MONTHS[cycle];
  if (!months) throw new RangeError(`Unknown billing cycle: ${cycle}`);
  return addUtcMonthsClamped(d, months);
}

/**
 * Proration for upgrade/downgrade mid-period, integer minor units.
 * credit = oldPlanMinor * remainingMs / periodMs (floored, never negative),
 * due = max(0, newPlanMinor - credit).
 */
function prorationMinor({ oldPlanMinor, newPlanMinor, periodStart, periodEnd, now = new Date() }) {
  const start = new Date(periodStart).getTime();
  const end = new Date(periodEnd).getTime();
  const t = new Date(now).getTime();
  const oldP = Math.max(0, Math.round(Number(oldPlanMinor) || 0));
  const newP = Math.max(0, Math.round(Number(newPlanMinor) || 0));
  if (!(end > start) || t >= end) return { creditMinor: 0, dueMinor: newP };
  if (t <= start) return { creditMinor: oldP, dueMinor: Math.max(0, newP - oldP) };
  const creditMinor = Math.floor((oldP * (end - t)) / (end - start));
  return { creditMinor, dueMinor: Math.max(0, newP - creditMinor) };
}

function isSubscriptionActiveLike(status, periodEnd, now = new Date()) {
  if (status === 'active') return true;
  if (status === 'trial' || status === 'past_due') {
    return periodEnd ? new Date(periodEnd) > new Date(now) : true;
  }
  return false;
}

// ── EMI ─────────────────────────────────────────────────────────────────────

const EMI_FREQUENCIES = ['weekly', 'fortnightly', 'monthly', 'quarterly'];

/**
 * Instalment schedule that sums EXACTLY to totalMinor (remainder on the LAST
 * instalment). Pure — dates in UTC, allocation in integers.
 */
function emiSchedule({ totalMinor, count, startsOn, frequency = 'monthly' }) {
  const total = Math.max(0, Math.round(Number(totalMinor) || 0));
  const n = Math.max(1, parseInt(count, 10) || 1);
  if (!EMI_FREQUENCIES.includes(frequency)) throw new RangeError(`Unknown EMI frequency: ${frequency}`);
  const base = Math.floor(total / n);
  const amounts = Array(n).fill(base);
  amounts[n - 1] += total - base * n;
  const start = new Date(startsOn);
  if (Number.isNaN(start.getTime())) throw new RangeError('Invalid startsOn date');
  return amounts.map((amountMinor, i) => {
    let due;
    if (frequency === 'weekly') {
      due = new Date(start);
      due.setUTCDate(due.getUTCDate() + 7 * i);
    } else if (frequency === 'fortnightly') {
      due = new Date(start);
      due.setUTCDate(due.getUTCDate() + 14 * i);
    } else if (frequency === 'quarterly') {
      due = addUtcMonthsClamped(start, 3 * i);
    } else {
      due = addUtcMonthsClamped(start, i);
    }
    return { seq: i + 1, amountMinor, dueDate: due.toISOString().slice(0, 10) };
  });
}

module.exports = {
  minorDigits,
  normalizeCurrency,
  isIso4217,
  toMinor,
  fromMinor,
  formatMoney,
  convertMinor,
  quoteTotals,
  fyForDate,
  formatInvoiceNo,
  parseInvoiceNo,
  BILLING_CYCLES,
  CYCLE_MONTHS,
  nextPeriodEnd,
  prorationMinor,
  isSubscriptionActiveLike,
  EMI_FREQUENCIES,
  emiSchedule,
};
