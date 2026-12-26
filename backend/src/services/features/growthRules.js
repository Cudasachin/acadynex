/**
 * growthRules.js — GROWTH pure rules (NO database access).
 *
 * Commission math, payout aggregation, bundle price validation, affiliate
 * code + currency validation, status transitions, click attribution.
 * Deterministic and unit-testable without a DB connection
 * (see backend/tests/growth.test.cjs). Routes import these; tests
 * require ONLY this file.
 *
 * Money is integer minor units (paise) everywhere; currency is ISO-4217.
 */

'use strict';

const FLAG = 'growth.affiliate';
const FLAGS = { AFFILIATE: FLAG, BUNDLES: FLAG };

// ── commission ───────────────────────────────────────────────────────────────

/** 0..100 with 2dp, or null when invalid. */
function normalizePct(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n)) return null;
  const r = Math.round(n * 100) / 100;
  if (r < 0 || r > 100) return null;
  return r;
}

/** Floor-rounded commission in minor units, or null on bad input. */
function commissionFor(amountMinor, pct) {
  const a = Number(amountMinor);
  const p = normalizePct(pct);
  if (!Number.isInteger(a) || a < 0 || p === null) return null;
  return Math.floor((a * p) / 100);
}

// ── payout aggregation ───────────────────────────────────────────────────────

/** Sum of PENDING conversions only: { total_minor, count, ids }. */
function aggregatePayout(conversions) {
  const list = Array.isArray(conversions) ? conversions : [];
  const pending = list.filter((c) => c && c.status === 'pending'
    && Number.isInteger(Number(c.commission_minor)) && Number(c.commission_minor) >= 0);
  return {
    total_minor: pending.reduce((s, c) => s + Number(c.commission_minor), 0),
    count: pending.length,
    ids: pending.map((c) => c.id),
  };
}

// ── status transitions ───────────────────────────────────────────────────────

const CONVERSION_STATUSES = ['pending', 'approved', 'paid', 'rejected'];
const CONVERSION_TRANSITIONS = {
  pending: ['approved', 'rejected'],
  approved: ['paid', 'rejected'],
  paid: [],
  rejected: [],
};

function canTransitionConversion(from, to) {
  if (!CONVERSION_STATUSES.includes(from) || !CONVERSION_STATUSES.includes(to)) return false;
  return (CONVERSION_TRANSITIONS[from] || []).includes(to);
}

const PAYOUT_STATUSES = ['pending', 'paid', 'failed'];
const PAYOUT_TRANSITIONS = {
  pending: ['paid', 'failed'],
  paid: [],
  failed: ['pending'],
};

function canTransitionPayout(from, to) {
  if (!PAYOUT_STATUSES.includes(from) || !PAYOUT_STATUSES.includes(to)) return false;
  return (PAYOUT_TRANSITIONS[from] || []).includes(to);
}

// ── codes + currency ─────────────────────────────────────────────────────────

/** 3..32 chars, uppercase alphanumerics + dash, no leading/trailing dash. */
function isValidCode(code) {
  const c = String(code || '').trim();
  return c.length >= 3 && c.length <= 32 && /^[A-Z0-9][A-Z0-9-]{1,30}[A-Z0-9]$/.test(c);
}

/** Deterministic fallback code for an affiliate owner. */
function codeForUser(userId, tenantId) {
  return `AFF-${Number(tenantId) || 1}-${Number(userId) || 0}`;
}

/** 3-letter uppercase ISO code, or null. */
function normalizeCurrency(cur) {
  const c = String(cur || '').trim().toUpperCase();
  return /^[A-Z]{3}$/.test(c) ? c : null;
}

// ── bundle price validation ──────────────────────────────────────────────────

/**
 * { ok, errors[], sum_minor, savings_minor, discount_pct }.
 * Errors only for a non-positive / non-integer price; pricing above the sum
 * of the included courses is reported via negative savings, not rejected.
 */
function validateBundlePrice(priceMinor, coursePricesMinor) {
  const errors = [];
  const price = Number(priceMinor);
  if (!Number.isInteger(price) || price <= 0) errors.push('price_minor must be a positive integer (minor units)');
  const prices = Array.isArray(coursePricesMinor) ? coursePricesMinor : [];
  const sum = prices.reduce((s, p) => s + (Number.isInteger(Number(p)) && Number(p) >= 0 ? Number(p) : 0), 0);
  const savings = sum - (Number.isInteger(price) ? price : 0);
  const discountPct = sum > 0 && Number.isInteger(price)
    ? Math.round((savings / sum) * 10000) / 100
    : 0;
  return { ok: errors.length === 0, errors, sum_minor: sum, savings_minor: savings, discount_pct: discountPct };
}

/** Canonical order: sort ASC, NULL last, id ASC tiebreak. */
function sortBundleCourses(rows) {
  const arr = Array.isArray(rows) ? [...rows] : [];
  arr.sort((a, b) => {
    const sa = a.sort === null || a.sort === undefined ? Number.MAX_SAFE_INTEGER : Number(a.sort);
    const sb = b.sort === null || b.sort === undefined ? Number.MAX_SAFE_INTEGER : Number(b.sort);
    if (sa !== sb) return sa - sb;
    return (Number(a.bundle_id ?? a.id) || 0) - (Number(b.bundle_id ?? b.id) || 0)
      || (Number(a.course_id ?? 0) - Number(b.course_id ?? 0));
  });
  return arr;
}

// ── click attribution ────────────────────────────────────────────────────────

/**
 * Latest unconverted click inside the attribution window (default 72h),
 * or null. `nowMs` is injectable so tests stay deterministic (UTC).
 */
function latestAttributableClick(clicks, nowMs, windowHours = 72) {
  const list = Array.isArray(clicks) ? clicks : [];
  const now = Number(nowMs);
  if (!Number.isFinite(now)) return null;
  const cutoff = now - Number(windowHours || 0) * 3600 * 1000;
  let best = null;
  let bestTs = -1;
  for (const c of list) {
    if (!c || c.converted) continue;
    const ts = new Date(c.clicked_at).getTime();
    if (!Number.isFinite(ts) || ts < cutoff || ts > now) continue;
    if (ts >= bestTs) { best = c; bestTs = ts; }
  }
  return best;
}

module.exports = {
  FLAG,
  FLAGS,
  normalizePct,
  commissionFor,
  aggregatePayout,
  CONVERSION_STATUSES,
  CONVERSION_TRANSITIONS,
  canTransitionConversion,
  PAYOUT_STATUSES,
  PAYOUT_TRANSITIONS,
  canTransitionPayout,
  isValidCode,
  codeForUser,
  normalizeCurrency,
  validateBundlePrice,
  sortBundleCourses,
  latestAttributableClick,
};
