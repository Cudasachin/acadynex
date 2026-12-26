'use strict';

/**
 * subscriptionRules.js — PURE subscription lifecycle math. No requires, no DB,
 * no network, no hidden clock (callers pass `now`).
 *
 * Money: integer MINOR units. Time: UTC.
 */

const SUBSCRIPTION_STATUSES = ['trial', 'active', 'past_due', 'paused', 'cancelled', 'expired'];

// Allowed lifecycle edges. Terminal states (cancelled/expired) have no exits.
const TRANSITIONS = {
  trial: ['active', 'past_due', 'cancelled', 'expired'],
  active: ['past_due', 'paused', 'cancelled', 'expired'],
  past_due: ['active', 'paused', 'cancelled', 'expired'],
  paused: ['active', 'past_due', 'cancelled', 'expired'],
  cancelled: [],
  expired: [],
};

function canTransition(from, to) {
  if (from === to) return false;
  return (TRANSITIONS[from] || []).includes(to);
}

const MONTHS_PER_CYCLE = { weekly: 0.25, monthly: 1, quarterly: 3, half_yearly: 6, yearly: 12 };

/**
 * Mid-period plan change proration, integer minor units.
 * credit = oldMinor * remaining / total (floored, never negative);
 * due = max(0, newMinor - credit). Downgrade surplus is credit, never cash.
 */
function prorateAmount({ oldMinor, newMinor, periodStart, periodEnd, now = new Date() }) {
  const oldP = Math.max(0, Math.round(Number(oldMinor) || 0));
  const newP = Math.max(0, Math.round(Number(newMinor) || 0));
  const start = new Date(periodStart).getTime();
  const end = new Date(periodEnd).getTime();
  const t = new Date(now).getTime();
  const isUpgrade = newP >= oldP;
  if (!(end > start) || t >= end) return { creditMinor: 0, dueMinor: newP, isUpgrade };
  if (t <= start) return { creditMinor: oldP, dueMinor: Math.max(0, newP - oldP), isUpgrade };
  const creditMinor = Math.floor((oldP * (end - t)) / (end - start));
  return { creditMinor, dueMinor: Math.max(0, newP - creditMinor), isUpgrade };
}

// Retry backoff after each consecutive payment failure, in hours.
const DUNNING_DELAY_HOURS = [24, 72, 168, 336];

/** Hours to wait before the next dunning retry given consecutive failures. */
function dunningSchedule(failCount) {
  const n = Math.floor(Number(failCount) || 0);
  if (n <= 0) return 0;
  return DUNNING_DELAY_HOURS[Math.min(n, DUNNING_DELAY_HOURS.length) - 1];
}

/**
 * Aggregate MRR in integer minor units across plan windows.
 * windows: [{ amountMinor, billingCycle, active? }] — active===false skipped.
 */
function mrrAggregate(windows) {
  if (!Array.isArray(windows)) return 0;
  return windows.reduce((sum, w) => {
    if (!w || w.active === false) return sum;
    const months = MONTHS_PER_CYCLE[w.billingCycle] || 1;
    return sum + Math.round(Math.max(0, Number(w.amountMinor) || 0) / months);
  }, 0);
}

module.exports = {
  SUBSCRIPTION_STATUSES,
  TRANSITIONS,
  MONTHS_PER_CYCLE,
  DUNNING_DELAY_HOURS,
  canTransition,
  prorateAmount,
  dunningSchedule,
  mrrAggregate,
};
