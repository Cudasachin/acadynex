/**
 * batch-order-binding.test.cjs — batch payment verification must bind the
 * captured payment to the Razorpay ORDER's batch and payment plan.
 *
 * The order is re-fetched from the gateway and its server-written notes are the
 * authority. A typo (`rpzOrder` instead of `rzpOrder`) made the whole guard throw
 * inside its try/catch, so every live-key verification answered
 * `ORDER_VERIFY_FAILED` instead of the specific mismatch code. These two tests
 * pin both mismatch branches and would fail again if the typo returned.
 *
 * No database and no live gateway: module-cache stubs replace `razorpay`,
 * `config/database` and `services/financialSyncService` before the controller
 * is required, following tests/payment-integrity.test.cjs.
 *
 * Run: node tests/batch-order-binding.test.cjs
 */

'use strict';

const crypto = require('crypto');
const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');
const fssPath = path.join(backendRoot, 'src', 'services', 'financialSyncService.js');
const notifPath = path.join(backendRoot, 'src', 'services', 'notificationService.js');
const razorpayPath = require.resolve('razorpay');

process.env.RAZORPAY_KEY_ID = 'rzp_test_binding_guard';
process.env.RAZORPAY_KEY_SECRET = 'binding_guard_secret_not_real';

const ORDER_ID = 'order_binding_1';
const PAYMENT_ID = 'pay_binding_1';
const EXPECTED_SIGNATURE = crypto
  .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
  .update(`${ORDER_ID}|${PAYMENT_ID}`)
  .digest('hex');

let state = { orderNotes: {}, queries: [] };

function makeClient() {
  return {
    query: async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      state.queries.push(s);
      if (s === 'BEGIN' || s === 'ROLLBACK' || s === 'COMMIT') return { rows: [] };
      if (/^SELECT pg_advisory_xact_lock/.test(s)) return { rows: [] };
      if (/FROM batches b JOIN courses c/.test(s)) {
        return {
          rows: [{
            id: 7,
            name: 'Test Batch',
            price: '10000.00',
            payment_months: 1,
            total_classes: 40,
            tenant_id: 1,
          }],
        };
      }
      throw new Error(`Unexpected SQL in binding guard test: ${s}`);
    },
    release: () => {},
  };
}

class FakeRazorpay {
  constructor() {
    this.orders = { fetch: async () => ({ id: ORDER_ID, amount: 1000000, notes: state.orderNotes }) };
    this.payments = {
      fetch: async () => ({
        id: PAYMENT_ID,
        status: 'captured',
        order_id: ORDER_ID,
        amount: 1000000,
        currency: 'INR',
      }),
    };
  }
}

require.cache[razorpayPath] = {
  id: razorpayPath, filename: razorpayPath, loaded: true, exports: FakeRazorpay,
};
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: async () => ({ rows: [] }),
    connect: async () => makeClient(),
  },
};
require.cache[fssPath] = {
  id: fssPath,
  filename: fssPath,
  loaded: true,
  exports: {
    recordPayment: async () => ({}),
    processRefund: async () => ({}),
    checkIdempotency: async () => null,
    syncStudentFinancials: async () => ({}),
    recomputeStudentFinancials: async () => ({}),
  },
};
require.cache[notifPath] = {
  id: notifPath,
  filename: notifPath,
  loaded: true,
  exports: { notify: async () => {}, notifyFeeReceipt: async () => {} },
};

const { verifyBatchPayment } = require('../src/controllers/paymentController');

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    console.log(`  ✗ FAIL: ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

async function verify(notes, paymentType) {
  state = { orderNotes: notes, queries: [] };
  const req = {
    body: {
      razorpay_order_id: ORDER_ID,
      razorpay_payment_id: PAYMENT_ID,
      razorpay_signature: EXPECTED_SIGNATURE,
      batch_id: 7,
      payment_type: paymentType,
    },
    user: { id: 42, role: 'student', tenant_id: 1 },
  };
  const res = makeRes();
  await verifyBatchPayment(req, res);
  return res;
}

(async () => {
  console.log('\nbatch payment order binding');

  const wrongBatch = await verify(
    { batch_id: '99', user_id: '42', payment_type: 'full' },
    'full',
  );
  check('order for another batch is rejected with ORDER_BATCH_MISMATCH',
    wrongBatch.statusCode === 400 && wrongBatch.body && wrongBatch.body.code === 'ORDER_BATCH_MISMATCH',
    `got ${wrongBatch.statusCode} ${JSON.stringify(wrongBatch.body)}`);

  const wrongPlan = await verify(
    { batch_id: '7', user_id: '42', payment_type: 'partial' },
    'full',
  );
  check('order for another payment plan is rejected with ORDER_PAYMENT_TYPE_MISMATCH',
    wrongPlan.statusCode === 400 && wrongPlan.body && wrongPlan.body.code === 'ORDER_PAYMENT_TYPE_MISMATCH',
    `got ${wrongPlan.statusCode} ${JSON.stringify(wrongPlan.body)}`);

  console.log(`\n${failed ? 'FAILED' : 'PASSED'}: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('Test harness crashed:', err);
  process.exit(1);
});
