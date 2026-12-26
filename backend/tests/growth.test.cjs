/**
 * growth.test.cjs — pure growth rules. NO database.
 * Covers commission math, payout aggregation, status transitions, code +
 * currency validation, bundle price validation, and click attribution.
 * Requires ONLY growthRules.js. Run: node backend/tests/growth.test.cjs
 */

'use strict';

const {
  FLAG,
  FLAGS,
  normalizePct,
  commissionFor,
  aggregatePayout,
  canTransitionConversion,
  canTransitionPayout,
  isValidCode,
  codeForUser,
  normalizeCurrency,
  validateBundlePrice,
  sortBundleCourses,
  latestAttributableClick,
} = require('../src/services/features/growthRules');

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n=== growth: flag + commission ===\n');
check('single flag growth.affiliate for both routes',
  FLAG === 'growth.affiliate' && FLAGS.AFFILIATE === FLAG && FLAGS.BUNDLES === FLAG, JSON.stringify(FLAGS));
check('10% of 10000 minor = 1000', commissionFor(10000, 10) === 1000);
check('commission floors (999 @10% = 99)', commissionFor(999, 10) === 99);
check('0% = 0 and 100% = full', commissionFor(5000, 0) === 0 && commissionFor(5000, 100) === 5000);
check('bad pct rejected (>100, negative, NaN)',
  commissionFor(1000, 101) === null && commissionFor(1000, -1) === null && commissionFor(1000, 'x') === null);
check('bad amount rejected (fraction, negative)',
  commissionFor(10.5, 10) === null && commissionFor(-5, 10) === null);
check('normalizePct rounds to 2dp', normalizePct(12.345) === 12.35 && normalizePct('7.5') === 7.5);

console.log('\n=== growth: payout aggregation + transitions ===\n');
check('aggregate sums pending only',
  (() => {
    const agg = aggregatePayout([
      { id: 1, status: 'pending', commission_minor: 100 },
      { id: 2, status: 'paid', commission_minor: 500 },
      { id: 3, status: 'pending', commission_minor: 250 },
      { id: 4, status: 'rejected', commission_minor: 999 },
    ]);
    return agg.total_minor === 350 && agg.count === 2 && agg.ids.join(',') === '1,3';
  })());
check('aggregate of empty/non-array is zero',
  aggregatePayout([]).total_minor === 0 && aggregatePayout(null).count === 0);
check('conversion: pending→approved ok, pending→paid no, approved→paid ok, paid terminal',
  canTransitionConversion('pending', 'approved') === true
    && canTransitionConversion('pending', 'paid') === false
    && canTransitionConversion('approved', 'paid') === true
    && canTransitionConversion('paid', 'pending') === false);
check('payout: pending→paid ok, paid terminal, failed→pending requeues',
  canTransitionPayout('pending', 'paid') === true
    && canTransitionPayout('paid', 'pending') === false
    && canTransitionPayout('failed', 'pending') === true);

console.log('\n=== growth: codes + currency + bundles ===\n');
check('code validation (AFF-1-9 ok; short/spaces/lowercase no)',
  isValidCode('AFF-1-9') === true && isValidCode('ab') === false
    && isValidCode('has space') === false && isValidCode('aff-1-9') === false);
check('codeForUser deterministic + valid',
  codeForUser(9, 2) === 'AFF-2-9' && isValidCode(codeForUser(9, 2)));
check('currency: inr→INR, bad lengths null',
  normalizeCurrency('inr') === 'INR' && normalizeCurrency('US') === null && normalizeCurrency('USDD') === null);
check('bundle price: valid + savings + discount pct',
  (() => {
    const v = validateBundlePrice(8000, [5000, 5000]);
    return v.ok === true && v.sum_minor === 10000 && v.savings_minor === 2000 && v.discount_pct === 20;
  })());
check('bundle price: zero/negative/fraction rejected',
  validateBundlePrice(0, [100]).ok === false
    && validateBundlePrice(-5, [100]).ok === false
    && validateBundlePrice(99.5, [100]).ok === false);
check('bundle courses sort: sort ASC, NULL last',
  sortBundleCourses([{ bundle_id: 1, course_id: 3, sort: null }, { bundle_id: 1, course_id: 1, sort: 2 }, { bundle_id: 1, course_id: 2, sort: 0 }])
    .map((r) => r.course_id).join(',') === '2,1,3');

console.log('\n=== growth: click attribution ===\n');
check('latest unconverted click in 72h window wins; converted/expired ignored',
  (() => {
    const now = Date.UTC(2026, 0, 10, 12, 0, 0);
    const best = latestAttributableClick([
      { id: 1, clicked_at: new Date(now - 80 * 3600 * 1000).toISOString(), converted: false },
      { id: 2, clicked_at: new Date(now - 5 * 3600 * 1000).toISOString(), converted: true },
      { id: 3, clicked_at: new Date(now - 10 * 3600 * 1000).toISOString(), converted: false },
      { id: 4, clicked_at: new Date(now - 2 * 3600 * 1000).toISOString(), converted: false },
    ], now);
    return best && best.id === 4 && latestAttributableClick([], now) === null;
  })());

console.log(`\n${passed} passed, ${failed} failed (${passed + failed} checks)\n`);
process.exit(failed ? 1 : 0);
