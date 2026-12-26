/**
 * batch-financial-tx.test.cjs — assigning a student must sync under ONE
 * transaction, with the row lock held from BEGIN to COMMIT.
 *
 * WHY THIS TEST EXISTS
 * ---------------------------------------------------------------------------
 * assignStudent() used to write the skeleton enrollment with `pool.query()`
 * and then call `syncStudentFinancials(pool, ...)`. The service acquires its
 * own client and BEGINs only when it is given NO client, so passing the pool
 * meant:
 *
 *   1. the INSERT was committed before the sync started (a failed sync left a
 *      half-provisioned enrollment), and
 *   2. the SELECT ... FOR UPDATE lock was released after each statement, so a
 *      concurrent payment could interleave with the recompute.
 *
 * The fake client below models the batch_students row lock: it refuses a
 * FOR UPDATE read unless BEGIN has been issued on that same client, and it
 * refuses to answer the upsert outside a transaction. The fake POOL refuses
 * FOR UPDATE outright. Running the old controller therefore produces a 500,
 * not a 201, and the RED failure names the exact bug.
 *
 * No database: the pool and the platform-sync service are replaced from the
 * module cache before the controller is required, house style.
 *
 * Run: node tests/batch-financial-tx.test.cjs
 */

'use strict';

const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
const srcRoot = path.join(backendRoot, 'src');
const dbPath = path.join(srcRoot, 'config', 'database.js');
const platformSyncPath = path.join(srcRoot, 'services', 'platformSyncService.js');

let activeHarness = null;

function makeHarness({ failOnFinancialWrite = false } = {}) {
  const sqlLog = [];
  const poolLog = [];
  const student = {
    status: 'active',
    access_status: 'locked',
    paid_amount: '0.00',
    due_amount: '10000.00',
    granted_units: '0',
    remaining_units: '0',
    ledger_granted_units: null,
  };
  let inTx = false;

  const client = {
    query: async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      sqlLog.push(s);

      if (s === 'BEGIN') {
        inTx = true;
        return { rows: [] };
      }
      if (s === 'COMMIT' || s === 'ROLLBACK') {
        inTx = false;
        return { rows: [] };
      }
      if (/^INSERT INTO batch_students/.test(s)) {
        if (!inTx) throw new Error('upsert executed outside a transaction');
        return { rows: [] };
      }
      // The lock-aware guard: the service's locked read is only legal on a
      // client that already owns a transaction.
      if (/FROM batch_students[\s\S]*FOR UPDATE/.test(s)) {
        if (!inTx) throw new Error('FOR UPDATE read outside a transaction');
        return { rows: [{ ...student }] };
      }
      if (/SELECT is_demo_batch, tenant_id, total_classes FROM batches/.test(s)) {
        if (!inTx) throw new Error('batch financial read outside a transaction');
        return { rows: [{ is_demo_batch: false, tenant_id: 1, total_classes: '40' }] };
      }
      if (/SELECT (b\.)?price, (b\.)?total_classes, (b\.)?tenant_id/.test(s) && /FROM batches/.test(s)) {
        return { rows: [{ price: '10000', total_classes: '40', tenant_id: 1, locked_price: '10000', recorded_paid: '0' }] };
      }
      if (/FROM payments/.test(s)) return { rows: [{ total_paid: '0', total_units: '0' }] };
      if (/FROM unit_adjustments/.test(s)) return { rows: [{ adj: '0' }] };
      if (/FROM class_unit_consumption/.test(s)) return { rows: [{ used_units: '0' }] };
      if (/FROM fee_installments/.test(s)) return { rows: [] };
      if (/^UPDATE batch_students SET/.test(s)) {
        if (!inTx) throw new Error('financial write outside a transaction');
        if (failOnFinancialWrite) throw new Error('simulated sync failure');
        return { rows: [{ ...student, remaining_units: '0' }] };
      }
      return { rows: [] };
    },
    release: () => {},
  };

  const pool = {
    query: async (sql) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      poolLog.push(s);
      // The old bug: calling the service with the pool issues FOR UPDATE
      // outside any transaction. Refuse it so the regression is visible.
      if (/FOR UPDATE/.test(s)) throw new Error('FOR UPDATE read on the pool (no transaction)');
      if (/FROM batches/.test(s)) {
        return { rows: [{ price: '10000', is_demo_batch: false, tenant_id: 1 }] };
      }
      if (/FROM users WHERE id = \$1 AND tenant_id/.test(s)) {
        return { rows: [{ id: 501 }] };
      }
      return { rows: [] };
    },
    connect: async () => client,
  };

  return { client, pool, sqlLog, poolLog, student };
}

require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: (...args) => activeHarness.pool.query(...args),
    connect: () => activeHarness.pool.connect(),
  },
};

require.cache[platformSyncPath] = {
  id: platformSyncPath,
  filename: platformSyncPath,
  loaded: true,
  exports: new Proxy({}, { get: () => async () => ({}) }),
};

const { assignStudent } = require('../src/controllers/batchController');

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

function resStub() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.payload = data; return this; },
  };
}

const req = () => ({
  params: { id: '7' },
  body: { student_id: 501 },
  user: { id: 3, role: 'admin', tenant_id: 1 },
});

async function run() {
  console.log('\nassignStudent — upsert and sync share one client transaction');
  {
    activeHarness = makeHarness();
    const res = resStub();
    await assignStudent(req(), res);

    const { sqlLog, poolLog } = activeHarness;
    const at = (pred) => sqlLog.findIndex(pred);
    const begin = at((s) => s === 'BEGIN');
    const upsert = at((s) => /^INSERT INTO batch_students/.test(s));
    const lock = at((s) => /FROM batch_students.*FOR UPDATE/.test(s));
    const commit = at((s) => s === 'COMMIT');

    check('the request succeeds (no lock/transaction error)', res.statusCode === 201,
      `status=${res.statusCode} payload=${JSON.stringify(res.payload)}`);
    check('BEGIN is issued on a client', begin !== -1);
    check('the upsert runs inside the transaction', begin !== -1 && upsert > begin,
      `begin=${begin} upsert=${upsert}`);
    check('the locked read runs after the upsert, still inside the transaction',
      lock !== -1 && lock > upsert && commit !== -1 && lock < commit,
      `upsert=${upsert} lock=${lock} commit=${commit}`);
    check('COMMIT closes the same transaction', commit !== -1 && commit > lock);
    check('no locked read is issued on the pool',
      poolLog.every((s) => !/FOR UPDATE/.test(s)), poolLog.join(' | '));
  }

  console.log('\nassignStudent — a failed sync rolls the upsert back');
  {
    activeHarness = makeHarness({ failOnFinancialWrite: true });
    const res = resStub();
    await assignStudent(req(), res);

    const { sqlLog } = activeHarness;
    check('a sync failure is a 500, not a half-provisioned 201', res.statusCode === 500,
      `status=${res.statusCode}`);
    check('ROLLBACK is issued', sqlLog.includes('ROLLBACK'), sqlLog.join(' | '));
    check('no COMMIT after a failed sync', !sqlLog.includes('COMMIT'), sqlLog.join(' | '));
  }

  console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
