/**
 * invoices.test.cjs — INVOICES + EMI pure rules. No database: invoiceRules.js
 * is pure, so every check runs on integers only. Run: node tests/invoices.test.cjs
 */

'use strict';

const {
  fyForDate,
  buildInvoiceNo,
  parseInvoiceNo,
  taxSplit,
  linesTotals,
  emiSplit,
  emiDueDates,
  creditNoteMath,
  isInvoicePayable,
} = require('../src/services/features/invoiceRules');

let passed = 0;
let failed = 0;
function check(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n=== invoice + EMI rules (no DB) ===\n');

// Numbering TENANT/FY/SEQ (4)
check('fyForDate: Mar 2026 → 2025-26, Apr 2026 → 2026-27',
  fyForDate(new Date('2026-03-31T12:00Z')).fy === '2025-26'
  && fyForDate(new Date('2026-04-01T00:00Z')).fy === '2026-27');
check('buildInvoiceNo pads seq to 6',
  buildInvoiceNo({ tenantPrefix: 'ACAD', fy: '2026-27', seq: 7 }) === 'ACAD/2026-27/000007');
check('parseInvoiceNo round-trips, rejects junk',
  (() => { const p = parseInvoiceNo('ACAD/2026-27/000007');
    return p && p.tenantPrefix === 'ACAD' && p.fy === '2026-27' && p.seq === 7; })()
  && parseInvoiceNo('bogus') === null);
check('buildInvoiceNo rejects bad fy and bad seq',
  (() => { try { buildInvoiceNo({ fy: '26-27', seq: 1 }); return false; } catch { return true; } })()
  && (() => { try { buildInvoiceNo({ fy: '2026-27', seq: 0 }); return false; } catch { return true; } })());

// Tax split CGST/SGST vs IGST (4)
check('intrastate splits 18% evenly (18000 → 9000/9000)',
  (() => { const t = taxSplit({ subtotalMinor: 100000, gstPercent: 18 });
    return t.cgstMinor === 9000 && t.sgstMinor === 9000 && t.igstMinor === 0 && t.totalMinor === 118000; })());
check('intrastate odd paisa goes to SGST (1 → 0/1)',
  (() => { const t = taxSplit({ subtotalMinor: 6, gstPercent: 18 }); // tax = 1
    return t.taxMinor === 1 && t.cgstMinor === 0 && t.sgstMinor === 1; })(),
  JSON.stringify(taxSplit({ subtotalMinor: 6, gstPercent: 18 })));
check('interstate puts all tax on IGST',
  (() => { const t = taxSplit({ subtotalMinor: 100000, gstPercent: 18, interstate: true });
    return t.igstMinor === 18000 && t.cgstMinor === 0 && t.sgstMinor === 0; })());
check('linesTotals sums qty×rate then taxes',
  (() => { const t = linesTotals({ lines: [{ qty: 2, rate_minor: 50000 }, { qty: 1, rate_minor: 10000 }], gstPercent: 18 });
    return t.subtotalMinor === 110000 && t.taxMinor === 19800 && t.totalMinor === 129800; })());

// EMI split rounding (4)
check('emiSplit sums EXACTLY (10000/3 → 3333+3333+3334)',
  (() => { const s = emiSplit({ totalMinor: 10000, numInstallments: 3 });
    return s.length === 3 && s.reduce((a, i) => a + i.amountMinor, 0) === 10000 && s[2].amountMinor === 3334; })());
check('emiSplit single instalment equals total',
  (() => { const s = emiSplit({ totalMinor: 5000, numInstallments: 1 });
    return s.length === 1 && s[0].amountMinor === 5000; })());
check('emiSplit rejects zero instalments',
  (() => { try { emiSplit({ totalMinor: 100, numInstallments: 0 }); return false; } catch { return true; } })());
check('emiDueDates steps monthly in UTC, rejects bad frequency',
  emiDueDates({ startsOn: '2026-01-15', numInstallments: 2 })[1] === '2026-02-15'
  && (() => { try { emiDueDates({ startsOn: '2026-01-01', numInstallments: 2, frequency: 'yearly' }); return false; } catch { return true; } })());

// Credit-note math (3)
check('creditNoteMath tracks credited + outstanding',
  (() => { const m = creditNoteMath({ invoiceTotalMinor: 118000, creditedMinor: 18000, refundMinor: 10000 });
    return m.creditMinor === 10000 && m.totalCreditedMinor === 28000 && m.outstandingMinor === 90000; })());
check('creditNoteMath clamps to the uncredited balance',
  (() => { const m = creditNoteMath({ invoiceTotalMinor: 5000, creditedMinor: 4000, refundMinor: 9000 });
    return m.creditMinor === 1000 && m.outstandingMinor === 0; })());
check('creditNoteMath rejects non-positive refunds; payable = issued|partial',
  (() => { try { creditNoteMath({ invoiceTotalMinor: 5000, refundMinor: 0 }); return false; } catch { return true; } })()
  && isInvoicePayable('issued') && isInvoicePayable('partial') && !isInvoicePayable('paid') && !isInvoicePayable('cancelled'));

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
