/**
 * reconcile-equivalence.test.cjs — the set-based reconcile must produce the
 * same paid/status/granted values as the per-student recompute for non-trivial
 * ledgers (partial payments, refunds, adjustments, used units and fee locks).
 *
 * Run: node tests/reconcile-equivalence.test.cjs
 */

'use strict';

const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
const srcRoot = path.join(backendRoot, 'src');
const dbPath = path.join(srcRoot, 'config', 'database.js');
const cachePath = path.join(srcRoot, 'utils', 'cache.js');
const scopePath = path.join(srcRoot, 'middleware', 'scope.js');

let afterRows = [];
const students = [
  { student_id: 501, paid: 10000, units: 40, adj: 0, used: 0, locked: false },
  { student_id: 502, paid: 5000, units: 20, adj: 5, used: 3, locked: false },
  { student_id: 503, paid: 8000, units: 38, adj: 0, used: 6, locked: false },
  { student_id: 504, paid: 10000, units: 40, adj: -4, used: 1, locked: true },
];
const noop = () => {};

require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: { query: async () => ({ rows: [] }), connect: async () => client },
};
require.cache[cachePath] = {
  id: cachePath, filename: cachePath, loaded: true,
  exports: { get: () => null, set: noop, del: noop, stats: () => ({}), getOrSet: async (_k, f) => f(), invalidate: noop, tenantKey: (k) => k, getFor: () => null, setFor: noop, invalidateTenant: noop },
};
require.cache[scopePath] = {
  id: scopePath, filename: scopePath, loaded: true,
  exports: { isPrivileged: () => true, tenantIdOf: () => 1, getTenantSetting: async (_t, _k, d) => d, canAccessBatch: async () => true },
};

function forStudent(params, key) {
  const id = Number(params[params.length > 1 && key === 'user' ? 1 : 1]);
  return students.find((s) => s.student_id === id);
}

const client = {
  query: async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return { rows: [] };
    if (/FROM batches/.test(s)) {
      return { rows: [{ tenant_id: 1, is_demo_batch: false, price: '10000', total_classes: '40' }] };
    }
    if (/FROM payments/.test(s)) {
      if (/GROUP BY user_id/.test(s)) {
        return { rows: students.map((x) => ({ user_id: x.student_id, total_paid: String(x.paid), total_units: String(x.units) })) };
      }
      const x = forStudent(params);
      return { rows: [{ total_paid: String(x?.paid || 0), total_units: String(x?.units || 0) }] };
    }
    if (/FROM unit_adjustments/.test(s)) {
      if (/GROUP BY student_id/.test(s)) {
        return { rows: students.map((x) => ({ student_id: x.student_id, adj: String(x.adj) })) };
      }
      const x = forStudent(params);
      return { rows: [{ adj: String(x?.adj || 0) }] };
    }
    if (/FROM class_unit_consumption/.test(s)) {
      if (/GROUP BY bs.student_id/.test(s)) {
        return { rows: students.map((x) => ({ student_id: x.student_id, used_units: String(x.used) })) };
      }
      const x = forStudent(params);
      return { rows: [{ used_units: String(x?.used || 0) }] };
    }
    if (/FROM fee_installments/.test(s)) {
      if (/DISTINCT student_id/.test(s)) {
        return { rows: students.filter((x) => x.locked).map((x) => ({ student_id: x.student_id })) };
      }
      if (/GROUP BY/.test(s)) {
        return { rows: students.filter((x) => x.locked).map((x) => ({ student_id: x.student_id, fee_locked: true })) };
      }
      const x = forStudent(params);
      return { rows: x?.locked ? [{ fee_locked: true }] : [] };
    }
    if (/FROM batch_students/.test(s)) {
      const rows = students.map((x) => ({
        student_id: x.student_id, batch_id: 7, tenant_id: 1, status: 'active',
        payment_status: 'pending', paid_amount: '0.00', due_amount: '10000.00',
        granted_units: '0', remaining_units: '0', used_units: String(x.used),
        access_status: 'locked', ledger_granted_units: null,
      }));
      if (/student_id = \$/.test(s)) return { rows: rows.filter((r) => r.student_id === Number(params[1])) };
      return { rows };
    }
    if (/^UPDATE batch_students/.test(s)) {
      if (typeof params[0] === 'string' && params[0].trim().startsWith('[')) {
        afterRows = JSON.parse(params[0]);
        return { rows: afterRows };
      }
      return { rows: [] };
    }
    return { rows: [] };
  },
  release: () => {},
};

const { recomputeStudentFinancials, reconcileBatchFinancials } = require('../src/services/financialSyncService');

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ FAIL: ${label}${detail ? ` — ${detail}` : ''}`); }
}

(async () => {
  console.log('\nreconcile equivalence with non-trivial ledgers');
  afterRows = [];
  const report = await reconcileBatchFinancials(7);

  for (const fixture of students) {
    const expected = await recomputeStudentFinancials(client, 7, fixture.student_id);
    const actual = report.results.find((r) => Number(r.student_id) === fixture.student_id)?.after;
    check(`student ${fixture.student_id}: paid_amount matches recompute`,
      Math.abs(Number(actual?.paid_amount) - Number(expected.paid_amount)) < 0.01,
      `reconcile=${actual?.paid_amount} recompute=${expected.paid_amount}`);
    check(`student ${fixture.student_id}: payment_status matches recompute`,
      actual?.payment_status === expected.payment_status,
      `reconcile=${actual?.payment_status} recompute=${expected.payment_status}`);
    check(`student ${fixture.student_id}: granted_units matches recompute`,
      Math.abs(Number(actual?.granted_units) - Number(expected.granted_units)) < 0.01,
      `reconcile=${actual?.granted_units} recompute=${expected.granted_units}`);
  }
  check('one set-based write carried all four students', afterRows.length === students.length,
    `rows=${afterRows.length}`);
  check('fee-locked student still ends locked',
    afterRows.find((r) => Number(r.student_id) === 504)?.access_status === 'locked',
    JSON.stringify(afterRows.find((r) => Number(r.student_id) === 504)));

  console.log(`\n${failed ? 'FAILED' : 'PASSED'}: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('Test harness crashed:', err);
  process.exit(1);
});
