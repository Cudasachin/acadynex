/**
 * unit-over-consumption.test.cjs — manual unit consumption must fail closed
 * when a student has insufficient credits, instead of writing a negative
 * remaining_units that the DB CHECK rejects as a generic 500.
 *
 * Run: node tests/unit-over-consumption.test.cjs
 */

'use strict';

const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');
const scopePath = path.join(backendRoot, 'src', 'middleware', 'scope.js');
const fssPath = path.join(backendRoot, 'src', 'services', 'financialSyncService.js');

let state = { remaining: 0.5, updates: 0, commits: 0, rollbacks: 0, consumed: false };

function makeClient() {
  return {
    query: async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (s === 'BEGIN') return { rows: [] };
      if (s === 'COMMIT') { state.commits++; return { rows: [] }; }
      if (s === 'ROLLBACK') { state.rollbacks++; return { rows: [] }; }
      if (/FROM batch_students bs/.test(s) && /FOR UPDATE/.test(s)) {
        return { rows: [{ id: 12, batch_id: 7, student_id: 42, remaining_units: String(state.remaining), used_units: '0' }] };
      }
      if (/^UPDATE batch_students/.test(s)) { state.updates++; return { rows: [] }; }
      if (/SELECT 1 FROM class_unit_consumption/.test(s)) {
        return { rows: state.consumed ? [{ 1: 1 }] : [] };
      }
      if (/INSERT INTO class_unit_consumption/.test(s)) {
        state.consumed = true;
        return { rows: [{ id: 1 }] };
      }
      return { rows: [] };
    },
    release: () => {},
  };
}

require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: {
    query: async (sql) => (/FROM batches WHERE id/.test(String(sql))
      ? { rows: [{ tenant_id: 1 }] }
      : { rows: [] }),
    connect: async () => makeClient(),
  },
};
require.cache[scopePath] = {
  id: scopePath, filename: scopePath, loaded: true,
  exports: {
    isPrivileged: () => true,
    tenantIdOf: () => 1,
    sameTenant: () => true,
    tenantClause: () => '1=1',
    assertSameTenant: () => ({ ok: true }),
    getTenantSetting: async () => null,
    canAccessBatch: async () => true,
    batchVisibilitySql: () => '1=1',
    canViewStudent: async () => true,
    batchIdForBatchStudent: async () => ({ batch_id: 7, student_id: 42 }),
    requireBatchStudentScope: () => (req, res, next) => next(),
    requireBatchScope: () => (req, res, next) => next(),
  },
};
require.cache[fssPath] = {
  id: fssPath, filename: fssPath, loaded: true,
  exports: { isFeeLocked: async () => false, syncStudentFinancials: async () => ({}), getFinancialSummary: async () => ({}), reconcileBatchFinancials: async () => ({}) },
};

const { consumeUnit } = require('../src/controllers/classUnitController');

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ FAIL: ${label}${detail ? ` — ${detail}` : ''}`); }
}

function makeRes() {
  return {
    statusCode: 200, body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

async function consume(remaining) {
  state = { remaining, updates: 0, commits: 0, rollbacks: 0, consumed: false };
  const req = {
    body: { batch_student_id: 12, live_class_id: 99, units_consumed: 1, notes: 'test' },
    user: { id: 5, role: 'admin', tenant_id: 1 },
  };
  const res = makeRes();
  await consumeUnit(req, res);
  return res;
}

(async () => {
  console.log('\nmanual unit consumption credit guard');

  const insufficient = await consume(0.5);
  check('insufficient credits answers 400, not a DB-error 500', insufficient.statusCode === 400,
    `status=${insufficient.statusCode} body=${JSON.stringify(insufficient.body)}`);
  check('insufficient credits uses an explicit error code',
    insufficient.body && insufficient.body.code === 'INSUFFICIENT_UNITS');
  check('no balance UPDATE is attempted', state.updates === 0);
  check('the transaction is rolled back', state.rollbacks === 1 && state.commits === 0);

  const sufficient = await consume(2);
  check('a student with credits still consumes normally', sufficient.statusCode === 200 && state.updates === 1,
    `status=${sufficient.statusCode} body=${JSON.stringify(sufficient.body)}`);
  check('a successful consume commits', state.commits === 1 && state.rollbacks === 0);

  const updatesBeforeReplay = state.updates;
  state.remaining = 0.2; // the replay must not need credits
  const replayReq = {
    body: { batch_student_id: 12, live_class_id: 99, units_consumed: 1 },
    user: { id: 5, role: 'admin', tenant_id: 1 },
  };
  const replayRes = makeRes();
  await consumeUnit(replayReq, replayRes);
  check('a replayed completion stays idempotent without more credits',
    replayRes.statusCode === 200 && state.updates === updatesBeforeReplay);

  console.log(`\n${failed ? 'FAILED' : 'PASSED'}: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('Test harness crashed:', err);
  process.exit(1);
});
