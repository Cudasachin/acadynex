/**
 * refund-intent.test.cjs — R-06 / F-18: the Razorpay refund must never be
 * issued while a DB transaction is open.
 *
 * Contract pinned here:
 *   - a refund intent row is written to `payment_audit_log` INSIDE the first
 *     transaction and COMMITTED before `payments.refund()` is called;
 *   - a DB failure before that commit means NO gateway call at all;
 *   - a gateway failure is reconciled by a compensating ledger update to
 *     `refund_failed`, so the attempt is visible and can be retried;
 *   - a DB failure after the gateway succeeded leaves the intent `pending`
 *     for reconciliation (no silent money-without-ledger state);
 *   - pending intents count towards the refundable amount, so an in-flight
 *     refund cannot be duplicated while the gateway call is outstanding;
 *   - the success/error response contract stays exactly as it was.
 *
 * No live gateway, no real keys, no database: config/database,
 * services/financialSyncService and razorpay are replaced from the module
 * cache before the controller is required.
 *
 * Run: node tests/refund-intent.test.cjs
 */

'use strict';

const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');
const fssPath = path.join(backendRoot, 'src', 'services', 'financialSyncService.js');
const razorpayPath = require.resolve('razorpay');

const { toPaise } = require('../src/utils/money');

const ADMIN = { id: 9, role: 'admin', tenant_id: 7 };
const SUB_ADMIN = { id: 10, role: 'sub_admin', tenant_id: 7 };
const ORIGINAL = {
  id: 314,
  user_id: 501,
  batch_id: 7,
  course_id: 3,
  tenant_id: 7,
  amount: '1000.00',
  payment_status: 'completed',
  payment_method: 'razorpay',
  transaction_id: 'pay_real_314',
  classes_unlocked: '40',
  payment_notes: 'original note',
};

let state;

function resetState() {
  state = {
    events: [],
    txnOpen: false,
    commits: 0,
    rollbacks: 0,
    paymentRow: { ...ORIGINAL },
    priorRefunds: [],
    pendingIntentPaise: 0,
    intentRows: [],
    paymentUpdates: [],
    refundInserts: [],
    gatewayCalls: [],
    gatewayThrows: false,
    gatewayDescription: null,
    gatewayErrorCode: null,
    gatewayRefund: { id: 'rfnd_gateway_1', status: 'processed' },
    failIntentInsert: false,
    failReconcileLedger: false,
    syncs: 0,
  };
}

function rowFrom(sql, params) {
  // Map each column through the VALUE expression, not by position: the refund
  // INSERT reuses $5 and hard-codes several columns, so index === column index
  // would make this mock lie about which value landed where.
  const s = String(sql).replace(/\s+/g, ' ').trim();
  const cols = (s.match(/\(([^)]+)\)\s*VALUES/i)?.[1] || '')
    .split(',').map((c) => c.trim());
  const valuesExpr = s.match(/VALUES\s*\(([^)]+)\)/i)?.[1] || '';
  const values = valuesExpr.split(',').map((v) => v.trim());
  const row = {};
  cols.forEach((col, idx) => {
    const expr = values[idx] || '';
    const placeholder = /^\$(\d+)$/.exec(expr);
    if (placeholder) row[col] = params[Number(placeholder[1]) - 1];
    else row[col] = expr.replace(/^'|'$/g, '');
  });
  return row;
}

function makeClient() {
  return {
    query: async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();

      if (s === 'BEGIN') {
        state.events.push('begin');
        state.txnOpen = true;
        return { rows: [] };
      }
      if (s === 'COMMIT') {
        state.events.push('commit');
        state.txnOpen = false;
        state.commits++;
        return { rows: [] };
      }
      if (s === 'ROLLBACK') {
        state.events.push('rollback');
        state.txnOpen = false;
        state.rollbacks++;
        return { rows: [] };
      }
      if (/^SELECT \* FROM payments WHERE id = \$1 AND tenant_id = \$2 FOR UPDATE/.test(s)) {
        state.events.push('payment-lock');
        const found = Number(params[0]) === state.paymentRow.id
          && Number(params[1]) === state.paymentRow.tenant_id;
        return { rows: found ? [{ ...state.paymentRow }] : [] };
      }
      if (/FROM payments/.test(s) && /SUM\(ABS\(amount\)\)/.test(s)) {
        state.events.push('prior-refunds');
        const paise = state.priorRefunds.reduce((sum, r) => sum + toPaise(r.amount), 0);
        return { rows: [{ refunded: (paise / 100).toFixed(2) }] };
      }
      if (/FROM payment_audit_log/.test(s) && /sum\(abs\(new_amount\)\)/i.test(s)) {
        state.events.push('pending-intents');
        return { rows: [{ pending: (state.pendingIntentPaise / 100).toFixed(2) }] };
      }
      if (/^INSERT INTO payment_audit_log/.test(s)) {
        state.events.push('intent-insert');
        if (state.failIntentInsert) {
          throw new Error('simulated DB failure before the intent could be committed');
        }
        state.intentRows.push(rowFrom(s, params));
        state.pendingIntentPaise += Math.abs(Number(params[5]) || 0) * 100;
        return { rows: [{ id: 9001 }] };
      }
      if (/^UPDATE payment_audit_log/.test(s)) {
        if (/refund_failed/.test(s)) {
          state.events.push('intent-failed');
          state.pendingIntentPaise = 0; // the mock now behaves like the real UPDATE
          return { rows: [] };
        }
        if (/refund_completed/.test(s)) {
          state.events.push('intent-completed');
          state.pendingIntentPaise = 0;
          return { rows: [] };
        }
        state.events.push('audit-update');
        return { rows: [] };
      }
      if (/^UPDATE payments SET/.test(s)) {
        state.events.push('payment-update');
        if (state.failReconcileLedger) {
          throw new Error('simulated DB failure after the gateway succeeded');
        }
        state.paymentUpdates.push({ sql: s, params });
        return { rows: [] };
      }
      if (/^INSERT INTO payments/.test(s)) {
        state.events.push('refund-insert');
        state.refundInserts.push(rowFrom(s, params));
        return { rows: [{ id: 9020 }] };
      }
      return { rows: [] };
    },
    release: () => { state.events.push('release'); },
  };
}

// ── Module-cache stubs, installed BEFORE requiring the controller ───────────
resetState();

require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: Object.assign(() => makeClient(), {
    connect: async () => makeClient(),
    query: async () => ({ rows: [] }),
  }),
};
require.cache[fssPath] = {
  id: fssPath,
  filename: fssPath,
  loaded: true,
  exports: {
    syncStudentFinancials: async () => {
      state.events.push('sync');
      state.syncs++;
      return { paid_amount: '500.00', due_amount: '500.00', payment_status: 'partial' };
    },
    recomputeStudentFinancials: async () => ({ paid_amount: 500 }),
    reconcileInstallmentsToNetPaid: async () => ({}),
    applyPaymentToInstallments: async () => ({}),
    recordPayment: async () => ({}),
    processRefund: async () => ({}),
    checkIdempotency: async () => null,
  },
};

function FakeRazorpay() {
  this.payments = {
    refund: async (paymentId, options) => {
      state.events.push('gateway-refund');
      state.gatewayCalls.push({ paymentId, options });
      if (state.gatewayThrows) {
        const err = new Error(state.gatewayDescription || 'gateway unavailable');
        if (state.gatewayDescription || state.gatewayErrorCode) {
          err.error = { description: state.gatewayDescription, code: state.gatewayErrorCode };
        }
        if (state.gatewayErrorCode) err.statusCode = 400;
        throw err;
      }
      return state.gatewayRefund;
    },
  };
}
require.cache[razorpayPath] = {
  id: razorpayPath,
  filename: razorpayPath,
  loaded: true,
  exports: FakeRazorpay,
};

const controller = require('../src/controllers/paymentController');

function callRefund(body, user = ADMIN) {
  const res = {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.payload = data; return this; },
  };
  return controller.refundPayment({ body, user }, res).then(() => res);
}

// ── Tiny assertion harness (house style) ────────────────────────────────────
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
function before(eventA, eventB) {
  const a = state.events.indexOf(eventA);
  const b = state.events.indexOf(eventB);
  return a !== -1 && b !== -1 && a < b;
}
async function scenario(name, fn) {
  resetState();
  console.log(`\n${name}`);
  await fn();
}

(async () => {
  process.env.RAZORPAY_KEY_ID = 'test_key_id_not_real';
  process.env.RAZORPAY_KEY_SECRET = 'test_key_secret_not_real';

  await scenario('Gateway failure: intent is committed first, then reconciled as failed', async () => {
    state.gatewayThrows = true;
    state.gatewayDescription = 'insufficient balance';
    state.gatewayErrorCode = 'BAD_REQUEST_ERROR';
    const res = await callRefund({ payment_id: 314, amount: 500, reason: 'customer request' });

    check('502 with the existing gateway-rejection message',
      res.statusCode === 502 && /rejected the refund and no money was moved/.test(res.payload?.error || ''),
      `got ${res.statusCode} ${JSON.stringify(res.payload)}`);
    check('intent row written inside the transaction', state.intentRows.length === 1);
    check('intent is a refund_pending audit row with the requested amount',
      state.intentRows[0]?.new_status === 'refund_pending'
      && state.intentRows[0]?.action === 'REFUND_INTENT'
      && Number(state.intentRows[0]?.new_amount) === -500,
      JSON.stringify(state.intentRows[0]));
    check('intent is committed BEFORE the gateway is called',
      before('intent-insert', 'commit') && before('commit', 'gateway-refund'),
      state.events.join(' → '));
    check('gateway attempted exactly once', state.gatewayCalls.length === 1);
    check('gateway amount is the server-resolved paise',
      state.gatewayCalls[0]?.options?.amount === 50000,
      JSON.stringify(state.gatewayCalls[0]?.options));
    check('compensating ledger update marks the intent refund_failed',
      before('gateway-refund', 'intent-failed'));
    check('no money row was written for the failed refund',
      state.refundInserts.length === 0
      && state.paymentUpdates.every((u) => !/payment_status = 'refunded'/.test(u.sql)),
      JSON.stringify(state.events));
    check('no financial sync ran', state.syncs === 0);
    check('the transaction was not left open', state.txnOpen === false);

    // A failed intent releases its hold on the refundable amount: the same
    // admin can retry and reach the gateway again.
    state.gatewayThrows = false;
    const retry = await callRefund({ payment_id: 314, amount: 500 });
    check('failed intent can be retried', retry.statusCode === 200 && state.gatewayCalls.length === 2,
      `got ${retry.statusCode} ${JSON.stringify(retry.payload)}`);
  });

  await scenario('Ambiguous gateway timeout: intent stays pending and blocks a retry', async () => {
    state.gatewayThrows = true;
    state.gatewayDescription = 'request to Razorpay timed out after 10s';
    state.gatewayErrorCode = null;
    const res = await callRefund({ payment_id: 314, amount: 1000 });

    check('502 is still returned with an uncertainty message',
      res.statusCode === 502 && /could not be confirmed|timed out|uncertain/i.test(res.payload?.error || ''),
      `got ${res.statusCode} ${JSON.stringify(res.payload)}`);
    check('the intent is NOT marked failed on an ambiguous timeout',
      !state.events.includes('intent-failed'), state.events.join(' → '));
    check('the pending intent still holds the refundable amount',
      state.intentRows.length === 1 && state.intentRows[0].new_status === 'refund_pending');
    check('no money row was written', state.refundInserts.length === 0 && state.syncs === 0);

    const retry = await callRefund({ payment_id: 314, amount: 1000 });
    check('a retry is refused while the gateway outcome is unknown',
      retry.statusCode !== 200 && state.gatewayCalls.length === 1,
      `got ${retry.statusCode} ${JSON.stringify(retry.payload)}; pendingPaise=${state.pendingIntentPaise}; events=${state.events.join(' → ')}`);
  });

  await scenario('DB failure before commit: no gateway call, no money moved', async () => {
    state.failIntentInsert = true;
    const res = await callRefund({ payment_id: 314, amount: 500 });

    check('500 with the unchanged generic error', res.statusCode === 500
      && res.payload?.error === 'Failed to process refund',
      `got ${res.statusCode} ${JSON.stringify(res.payload)}`);
    check('gateway was never called', state.gatewayCalls.length === 0, state.events.join(' → '));
    check('intent insert was attempted', state.events.includes('intent-insert'));
    check('transaction was rolled back, not committed',
      state.rollbacks >= 1 && !state.events.includes('commit'), state.events.join(' → '));
    check('no money row was written', state.refundInserts.length === 0 && state.paymentUpdates.length === 0);
  });

  await scenario('Success (partial): response contract intact, ledger written after the gateway', async () => {
    const res = await callRefund({ payment_id: 314, amount: 500, reason: 'customer request' });

    check('200 with the unchanged success payload',
      res.statusCode === 200
      && res.payload?.success === true
      && res.payload?.message === 'Refund processed successfully'
      && res.payload?.refunded_amount === 500
      && res.payload?.payment_id === 314
      && res.payload?.refund?.id === 'rfnd_gateway_1',
      JSON.stringify(res.payload));
    check('gateway_refund_pending is reported from the gateway status',
      res.payload?.gateway_refund_pending === false);
    check('gateway called once before any money row',
      state.gatewayCalls.length === 1 && before('gateway-refund', 'refund-insert'),
      state.events.join(' → '));
    check('exactly one negative refund row', state.refundInserts.length === 1
      && Number(state.refundInserts[0]?.amount) === -500,
      JSON.stringify(state.refundInserts));
    check('refund row is tagged with the original payment id',
      String(state.refundInserts[0]?.transaction_id || '').startsWith('rfnd_314_'),
      String(state.refundInserts[0]?.transaction_id));
    check('intent finalized as refund_completed', state.events.includes('intent-completed'));
    check('financials synced once', state.syncs === 1);
    check('no transaction left open', state.txnOpen === false);
  });

  await scenario('Success (full): original row keeps its refunded shape; intent is finalized', async () => {
    const res = await callRefund({ payment_id: 314 });

    check('200 and full refund amount', res.statusCode === 200
      && res.payload?.refunded_amount === 1000,
      JSON.stringify(res.payload));
    check('original payment marked refunded',
      state.paymentUpdates.some((u) => /payment_status = 'refunded'/.test(u.sql)));
    check('full refund still has no separate negative row', state.refundInserts.length === 0);
    check('gateway was called before the ledger update', before('gateway-refund', 'payment-update'));
    check('intent finalized as refund_completed', state.events.includes('intent-completed'));
  });

  await scenario('In-flight pending intent blocks a second refund', async () => {
    state.pendingIntentPaise = toPaise(ORIGINAL.amount); // a gateway call is outstanding
    const res = await callRefund({ payment_id: 314, amount: 100 });

    check('rejected with 400 instead of issuing a second refund', res.statusCode === 400,
      JSON.stringify(res.payload));
    check('gateway not called', state.gatewayCalls.length === 0);
    check('no new intent row', state.intentRows.length === 0);
  });

  await scenario('DB failure AFTER the gateway succeeded leaves a pending intent', async () => {
    state.failReconcileLedger = true;
    const res = await callRefund({ payment_id: 314, amount: 500 });

    check('500 (the money may have moved; this needs reconciliation)', res.statusCode === 500,
      JSON.stringify(res.payload));
    check('gateway was called exactly once', state.gatewayCalls.length === 1);
    check('intent was committed before the gateway',
      before('intent-insert', 'commit') && before('commit', 'gateway-refund'),
      state.events.join(' → '));
    check('intent remains pending, not silently marked failed',
      !state.events.includes('intent-failed') && !state.events.includes('intent-completed'),
      state.events.join(' → '));
    check('reconcile transaction rolled back', state.rollbacks >= 1 && state.txnOpen === false);
  });

  await scenario('Unchanged guards: admin-only, cash ledger-only, missing keys fail closed', async () => {
    const denied = await callRefund({ payment_id: 314, amount: 500 }, SUB_ADMIN);
    check('sub_admin still gets 403 ADMIN_ONLY', denied.statusCode === 403
      && denied.payload?.code === 'ADMIN_ONLY', JSON.stringify(denied.payload));
    check('no gateway/ledger work for a non-owner', state.gatewayCalls.length === 0 && state.intentRows.length === 0);

    resetState();
    state.paymentRow = { ...ORIGINAL, payment_method: 'cash' };
    const cash = await callRefund({ payment_id: 314, amount: 500 });
    check('cash refund stays ledger-only with its original message',
      cash.statusCode === 200
      && cash.payload?.message === 'Refund recorded in the ledger (no gateway transaction involved)',
      JSON.stringify(cash.payload));
    check('cash refund writes the money row but never calls the gateway',
      cash.statusCode === 200 && state.refundInserts.length === 1 && state.gatewayCalls.length === 0,
      state.events.join(' → '));

    resetState();
    delete process.env.RAZORPAY_KEY_SECRET;
    const unconfigured = await callRefund({ payment_id: 314, amount: 500 });
    check('missing keys still return 503 before any intent is written',
      unconfigured.statusCode === 503 && state.intentRows.length === 0,
      `got ${unconfigured.statusCode} ${JSON.stringify(unconfigured.payload)}`);
    process.env.RAZORPAY_KEY_SECRET = 'test_key_secret_not_real';
  });

  console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('Test harness crashed:', err);
  process.exit(1);
});
