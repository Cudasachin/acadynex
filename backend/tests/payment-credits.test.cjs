/**
 * payment-credits.test.cjs — financial recompute must not wipe granted units.
 *
 * The known hazard: syncStudentFinancials rebuilds granted_units from the
 * payment ledger, while administrator credit corrections live in
 * unit_adjustments. If the recompute ignored that ledger, every payment sync
 * would silently revoke an admin's grant (and a negative adjustment would be
 * reversed on the next payment).
 *
 * No database: recomputeStudentFinancials takes the client it is given, and the
 * fake below answers the four aggregate queries by shape.
 *
 * Run: node tests/payment-credits.test.cjs
 */

'use strict';

const { recomputeStudentFinancials, resolveGrantedUnits } = require('../src/services/financialSyncService');

function fakeClient({ price = '10000.00', totalClasses = 50, paid = '5000.00', paymentUnits = '25', adjustment = '0' }) {
  return {
    query: async (sql) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (/SELECT price, total_classes, tenant_id FROM batches WHERE id/.test(s)) {
        return { rows: [{ price, total_classes: totalClasses, tenant_id: 1 }] };
      }
      if (/SUM\(amount\)/.test(s)) return { rows: [{ total_paid: paid }] };
      if (/SUM\(classes_unlocked\)/.test(s)) return { rows: [{ total_units: paymentUnits }] };
      if (/SUM\(delta_units\)/.test(s)) return { rows: [{ adj: adjustment }] };
      return { rows: [] };
    },
  };
}

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`  ✅ ${label}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

(async () => {
  console.log('\nAdministrator credits survive the payment-ledger recompute');

  const withCredit = await recomputeStudentFinancials(
    fakeClient({ paymentUnits: '25', adjustment: '10' }), 7, 501
  );
  check('payment units + admin credit are both granted (25 + 10 = 35)',
    withCredit.granted_units === 35, String(withCredit.granted_units));
  check('money totals still come only from payments', withCredit.paid_amount === 5000 && withCredit.due_amount === 5000);

  const creditOnly = await recomputeStudentFinancials(
    fakeClient({ paid: '0.00', paymentUnits: '0', adjustment: '5' }), 7, 501
  );
  check('a credit with no money still grants units', creditOnly.granted_units === 5);
  check('no money => full fee is due', creditOnly.due_amount === 10000 && creditOnly.payment_status === 'pending');

  const afterReduction = await recomputeStudentFinancials(
    fakeClient({ paid: '10000.00', paymentUnits: '50', adjustment: '-10' }), 7, 501
  );
  check('a negative adjustment survives a fully paid batch (50 - 10 = 40)',
    afterReduction.granted_units === 40, String(afterReduction.granted_units));

  const clamped = await recomputeStudentFinancials(
    fakeClient({ paymentUnits: '40', adjustment: '30' }), 7, 501
  );
  check('grants never exceed the syllabus (40 + 30 => 50)', clamped.granted_units === 50);

  console.log('\nLedger-less grants survive the sync (delta is applied, not re-derived)');

  check('a demo/admin grant with no ledger row survives an unchanged ledger',
    resolveGrantedUnits({
      ledgerGranted: 0, lastLedgerGranted: 0, currentGranted: 30, usedUnits: 6, totalClasses: 30,
    }) === 30);

  check('a new payment adds its units on top of that grant (30 + 1 = 31)',
    resolveGrantedUnits({
      ledgerGranted: 1, lastLedgerGranted: 0, currentGranted: 30, usedUnits: 6, totalClasses: 40,
    }) === 31);

  check('an admin adjustment applies as a delta (10 - 4 = 6)',
    resolveGrantedUnits({
      ledgerGranted: 6, lastLedgerGranted: 10, currentGranted: 10, usedUnits: 2, totalClasses: 30,
    }) === 6);

  check('a refund-created negative delta reduces the balance',
    resolveGrantedUnits({
      ledgerGranted: 4, lastLedgerGranted: 6, currentGranted: 6, usedUnits: 2, totalClasses: 30,
    }) === 4);

  check('the stored grant never falls below used_units',
    resolveGrantedUnits({
      ledgerGranted: 1, lastLedgerGranted: 0, currentGranted: 5, usedUnits: 6, totalClasses: 10,
    }) === 6);

  console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('Test harness crashed:', err);
  process.exit(1);
});
