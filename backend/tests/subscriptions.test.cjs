'use strict';

/**
 * subscriptions.test.cjs — pure subscriptionRules checks only.
 * Plain node, no DB (must not require subscriptionService — it opens a pg pool
 * transitively via featureFlags/auditLog).
 */

const {
  SUBSCRIPTION_STATUSES,
  canTransition,
  prorateAmount,
  dunningSchedule,
  mrrAggregate,
} = require('../src/services/features/subscriptionRules');

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) { passed += 1; console.log(`  ok - ${label}`); }
  else { failed += 1; console.log(`  FAIL - ${label}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n=== subscription rules ===\n');

// Lifecycle (6 checks)
check('six statuses defined', SUBSCRIPTION_STATUSES.length === 6);
check('trial can activate', canTransition('trial', 'active') === true);
check('active can go past_due', canTransition('active', 'past_due') === true);
check('past_due can recover to active', canTransition('past_due', 'active') === true);
check('cancelled is terminal', canTransition('cancelled', 'active') === false);
check('same-state is not a transition', canTransition('active', 'active') === false);

// Proration (4 checks)
const half = prorateAmount({ oldMinor: 10000, newMinor: 20000, periodStart: '2026-01-01T00:00:00Z', periodEnd: '2026-01-31T00:00:00Z', now: '2026-01-16T00:00:00Z' });
check('mid-period upgrade yields credit + due', half.creditMinor === 5000 && half.dueMinor === 15000 && half.isUpgrade === true);
const down = prorateAmount({ oldMinor: 20000, newMinor: 10000, periodStart: '2026-01-01T00:00:00Z', periodEnd: '2026-01-31T00:00:00Z', now: '2026-01-16T00:00:00Z' });
check('downgrade surplus is credit, never cash', down.creditMinor === 10000 && down.dueMinor === 0 && down.isUpgrade === false);
const full = prorateAmount({ oldMinor: 10000, newMinor: 10000, periodStart: '2026-02-01T00:00:00Z', periodEnd: '2026-03-01T00:00:00Z', now: '2026-01-15T00:00:00Z' });
check('pre-period change credits full old amount', full.creditMinor === 10000 && full.dueMinor === 0);
const late = prorateAmount({ oldMinor: 10000, newMinor: 20000, periodStart: '2026-01-01T00:00:00Z', periodEnd: '2026-01-31T00:00:00Z', now: '2026-02-05T00:00:00Z' });
check('post-period change credits nothing', late.creditMinor === 0 && late.dueMinor === 20000);

// Dunning (3 checks)
check('no failures means no delay', dunningSchedule(0) === 0);
check('first retry waits 24h', dunningSchedule(1) === 24);
check('backoff caps at 336h', dunningSchedule(99) === 336);

// MRR (3 checks)
check('mrr normalizes cycles', mrrAggregate([
  { amountMinor: 120000, billingCycle: 'yearly' },
  { amountMinor: 30000, billingCycle: 'quarterly' },
]) === 20000);
check('mrr skips inactive windows', mrrAggregate([{ amountMinor: 50000, billingCycle: 'monthly', active: false }]) === 0);
check('mrr of empty/non-array is zero', mrrAggregate(null) === 0 && mrrAggregate([]) === 0);

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
