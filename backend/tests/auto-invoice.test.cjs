'use strict';

/**
 * auto-invoice.test.cjs — regression for the subscription auto-invoice fix.
 *
 * subscriptionService.autoInvoice used to call
 *   fn.call(inv, pool, tenantId, payload)
 * but invoiceService.issueInvoice takes ONE options object and derives totals
 * from `lines` ([{ qty, rate_minor }]). The positional call never matched, so
 * every subscription auto-invoice silently failed. This locks in the corrected
 * object signature + line shape, and the best-effort skip behaviour.
 *
 * Plain node, no DB: featureFlags/auditLog/fxService/invoiceService are stubbed
 * in require.cache before subscriptionService loads (they open pg pools).
 */

const path = require('path');

let passed = 0;
let failed = 0;
function check(label, cond, detail) {
  if (cond) { passed += 1; console.log(`  ✓ ${label}`); }
  else { failed += 1; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

const svcDir = path.resolve(__dirname, '../src/services');
function mock(rel, exports) {
  let abs;
  try { abs = require.resolve(path.join(svcDir, rel)); } catch { return; }
  require.cache[abs] = { id: abs, filename: abs, loaded: true, exports };
}

let calls = [];
const invoiceResult = { id: 1, invoice_no: 'INV/2026-27/000001' };
mock('./invoiceService', {
  issueInvoice: async (opts) => { calls.push(opts); return invoiceResult; },
  issueCreditNote: async () => ({}),
  getInvoice: async () => null,
});
mock('./featureFlags', { isEnabled: async () => true, requireFlag: () => (req, res, next) => next() });
mock('./auditLog', { auditLog: async () => {} });
mock('./fxService', {});

const { autoInvoice } = require('../src/services/subscriptionService');

(async () => {
  console.log('\n=== subscription auto-invoice ===\n');

  check('autoInvoice is exported', typeof autoInvoice === 'function');

  // 1. Correct single-object signature + line shape.
  calls = [];
  const inv = await autoInvoice({}, 7, { studentId: 42, amountMinor: 50000, currency: 'INR', memo: 'Renewal — subscription 3' });
  check('returns the issued invoice', inv && inv.id === 1);
  check('issueInvoice called exactly once', calls.length === 1);
  const o = calls[0] || {};
  check('tenantId is normalized', o.tenantId === 7, `got ${o.tenantId}`);
  check('studentId passed through', o.studentId === 42);
  check('lines is a non-empty array', Array.isArray(o.lines) && o.lines.length === 1);
  check('line carries the amount as rate_minor', o.lines && o.lines[0].rate_minor === 50000 && o.lines[0].qty === 1);
  check('gstPercent is 0 so the total equals the charge', o.gstPercent === 0);
  check('currency passed through', o.currency === 'INR');

  // 2. Zero / negative amount skips invoicing.
  calls = [];
  const zero = await autoInvoice({}, 1, { studentId: 1, amountMinor: 0 });
  check('zero amount returns null', zero === null);
  check('zero amount does not call issueInvoice', calls.length === 0);

  // 3. invoiceService without issueInvoice → safe skip, not a crash.
  mock('./invoiceService', {});
  const skip = await autoInvoice({}, 1, { studentId: 1, amountMinor: 100 });
  check('absent issueInvoice returns null', skip === null);

  // 4. issueInvoice failure is swallowed (auto-invoice is best-effort).
  mock('./invoiceService', { issueInvoice: async () => { throw new Error('db down'); } });
  const err = await autoInvoice({}, 1, { studentId: 1, amountMinor: 100 });
  check('issueInvoice failure returns null (best-effort)', err === null);

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('Test harness crashed:', e); process.exit(1); });