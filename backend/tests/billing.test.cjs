/**
 * billing.test.cjs — BILLING CORE pure rules. No database: billingRules.js is
 * pure (rates arrive as arguments), so every check runs on integers only.
 */

'use strict';

const {
  minorDigits,
  normalizeCurrency,
  isIso4217,
  toMinor,
  fromMinor,
  convertMinor,
  quoteTotals,
  fyForDate,
  formatInvoiceNo,
  parseInvoiceNo,
  nextPeriodEnd,
  prorationMinor,
  emiSchedule,
} = require('../src/services/features/billingRules');

let passed = 0;
let failed = 0;
function check(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n=== billing core rules (no DB) ===\n');

// Currency helpers (4)
check('INR has 2 minor digits, JPY 0, KWD 3',
  minorDigits('INR') === 2 && minorDigits('JPY') === 0 && minorDigits('KWD') === 3);
check('normalize trims + uppercases', normalizeCurrency(' inr ') === 'INR');
check('ISO-4217 accepts USD, rejects US and USDD',
  isIso4217('USD') && !isIso4217('US') && !isIso4217('USDD'));
check('minorDigits defaults to 2 for unknown codes', minorDigits('ZZZ') === 2);

// Minor-unit conversion (4)
check('toMinor half-up rounds 10.005 to 1001', toMinor('10.005', 'INR') === 1001);
check('toMinor handles 0-decimal JPY', toMinor('1500.9', 'JPY') === 1501);
check('fromMinor renders fixed decimals', fromMinor(199950, 'INR') === '1999.50');
check('toMinor/fromMinor round-trip', fromMinor(toMinor('1999.50', 'INR'), 'INR') === '1999.50');

// FX conversion, integer math (3)
check('convertMinor same currency is identity', convertMinor(12345, 'USD', 'USD', 83.5, 83.5) === 12345);
check('convertMinor USD→INR scales by the rate',
  convertMinor(100, 'USD', 'INR', 83.5, 1) === 8350, String(convertMinor(100, 'USD', 'INR', 83.5, 1)));
check('convertMinor rejects non-positive rates',
  (() => { try { convertMinor(100, 'USD', 'INR', 0, 1); return false; } catch { return true; } })());

// Quotes (2)
check('quoteTotals adds 18% GST half-up',
  (() => { const q = quoteTotals({ baseMinor: 100000, currency: 'INR', gstPercent: 18 });
    return q.taxMinor === 18000 && q.totalMinor === 118000; })());
check('quoteTotals clamps negative base to zero',
  quoteTotals({ baseMinor: -50 }).totalMinor === 0);

// Invoice numbering (4)
check('fyForDate: March 2026 is FY 2025-26', fyForDate(new Date('2026-03-31T12:00Z')).fy === '2025-26');
check('fyForDate: April 2026 is FY 2026-27', fyForDate(new Date('2026-04-01T00:00Z')).fy === '2026-27');
check('formatInvoiceNo pads the seq', formatInvoiceNo({ prefix: 'ACAD', fy: '2026-27', seq: 123 }) === 'ACAD/2026-27/000123');
check('parseInvoiceNo round-trips',
  (() => { const p = parseInvoiceNo('ACAD/2026-27/000123');
    return p && p.prefix === 'ACAD' && p.fy === '2026-27' && p.seq === 123; })()
  && parseInvoiceNo('bogus') === null);

// Subscriptions + EMI (4)
check('nextPeriodEnd adds one UTC month',
  nextPeriodEnd('2026-01-15T00:00:00.000Z', 'monthly').toISOString() === '2026-02-15T00:00:00.000Z');
check('proration credit floors the unused share',
  (() => { const r = prorationMinor({ oldPlanMinor: 3000, newPlanMinor: 5000,
    periodStart: '2026-01-01T00:00:00.000Z', periodEnd: '2026-01-31T00:00:00.000Z', now: '2026-01-16T00:00:00.000Z' });
    return r.creditMinor === 1500 && r.dueMinor === 3500; })());
check('emiSchedule sums EXACTLY to the total',
  (() => { const s = emiSchedule({ totalMinor: 10000, count: 3, startsOn: '2026-01-01' });
    return s.length === 3 && s.reduce((a, i) => a + i.amountMinor, 0) === 10000
      && s[2].amountMinor === 3334 && s[0].dueDate === '2026-01-01'; })());
check('emiSchedule rejects unknown frequency',
  (() => { try { emiSchedule({ totalMinor: 100, count: 2, startsOn: '2026-01-01', frequency: 'yearly' }); return false; } catch { return true; } })());

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
