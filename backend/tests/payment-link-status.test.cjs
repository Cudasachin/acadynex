/**
 * payment-link-status.test.cjs — R-14 / F-41.
 *
 * The PUBLIC /pay/:token/verify endpoint used to check only that a stored
 * Razorpay order id, IF present, matched the posted one. That left two holes:
 *
 *   1. an expired or cancelled link could still be flipped to `paid`, and
 *   2. a link with NO stored order id accepted any order id at all.
 *
 * POST /pay/:token/order already refuses anything whose effectiveStatus() is
 * not `active`. /verify must apply the same rule (while staying idempotent for
 * a link that was already legitimately completed) and must bind the payment to
 * a STORED order id rather than trusting the client.
 *
 * No database and no live gateway: module-cache stubs replace the pool, the
 * scope helper and paymentController's `_internals` before the link controller
 * is required — the same pattern as tests/payment-integrity.test.cjs.
 *
 * Run: node tests/payment-link-status.test.cjs
 */

'use strict';

const crypto = require('crypto');
const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');
const scopePath = path.join(backendRoot, 'src', 'middleware', 'scope.js');
const pcPath = path.join(backendRoot, 'src', 'controllers', 'paymentController.js');

process.env.RAZORPAY_KEY_ID = 'rzp_test_link_status';
process.env.RAZORPAY_KEY_SECRET = 'link_status_secret_not_real';

const TOKEN = 'a'.repeat(48);
const ORDER_ID = 'order_link_status_1';
const OTHER_ORDER_ID = 'order_link_status_other';
const PAYMENT_ID = 'pay_link_status_1';

function signFor(orderId) {
  return crypto
    .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
    .update(`${orderId}|${PAYMENT_ID}`)
    .digest('hex');
}

let state;
function resetState() {
  state = {
    link: null,
    bookings: 0,
    updates: 0,
    queries: [],
    gatewayPayment: {
      id: PAYMENT_ID,
      status: 'captured',
      order_id: ORDER_ID,
      amount: 500000,
      currency: 'INR',
    },
  };
}
resetState();

require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      state.queries.push(s);
      if (/FROM payment_links pl/.test(s)) {
        return { rows: state.link ? [state.link] : [] };
      }
      if (/UPDATE payment_links SET status = 'paid'/.test(s)) {
        state.updates++;
        // Emulate `WHERE id = $3 AND status = 'active'`: an already-paid link
        // produces zero rows and the controller reports idempotent success.
        return { rows: state.link && state.link.status === 'active' ? [{ id: state.link.id }] : [] };
      }
      return { rows: [] };
    },
    connect: async () => ({ query: async () => ({ rows: [] }), release() {} }),
  },
};
require.cache[scopePath] = {
  id: scopePath,
  filename: scopePath,
  loaded: true,
  exports: { tenantIdOf: () => 1 },
};
require.cache[pcPath] = {
  id: pcPath,
  filename: pcPath,
  loaded: true,
  exports: {
    _internals: {
      getRazorpay: () => ({
        payments: { fetch: async () => state.gatewayPayment },
        orders: { create: async () => ({ id: ORDER_ID }) },
      }),
      bookWebhookCapture: async () => { state.bookings++; return { booked: true }; },
    },
  },
};

const controller = require('../src/controllers/paymentLinkController');

let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

function linkRow(overrides = {}) {
  return {
    id: 17,
    token: TOKEN,
    tenant_id: 1,
    student_id: 501,
    batch_id: 7,
    amount: '5000.00',
    status: 'active',
    expires_at: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    paid_at: null,
    razorpay_order_id: ORDER_ID,
    razorpay_payment_id: null,
    student_name: 'A Student',
    batch_name: 'Test Batch',
    institute_name: 'Test Institute',
    ...overrides,
  };
}

function makeRes() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.payload = body; return this; },
  };
}

async function verify(link, postedOrderId = ORDER_ID) {
  resetState();
  state.link = link;
  const res = makeRes();
  await controller.verify({
    params: { token: TOKEN },
    body: {
      razorpay_order_id: postedOrderId,
      razorpay_payment_id: PAYMENT_ID,
      razorpay_signature: signFor(postedOrderId),
    },
  }, res);
  return res;
}

(async () => {
  console.log('\n=== payment link verify: status / expiry / order binding ===\n');

  // ── RED: the two holes this task closes ────────────────────────────────────
  const expired = await verify(linkRow({
    status: 'active',
    expires_at: new Date(Date.now() - 1000).toISOString(),
  }));
  check('an EXPIRED link cannot be marked paid (410)', expired.statusCode === 410,
    `${expired.statusCode} ${JSON.stringify(expired.payload)}`);
  check('an expired link books no payment', state.bookings === 0, `bookings=${state.bookings}`);
  check('an expired link writes no paid status', state.updates === 0, `updates=${state.updates}`);

  const cancelled = await verify(linkRow({ status: 'cancelled' }));
  check('a CANCELLED link cannot be marked paid (410)', cancelled.statusCode === 410,
    `${cancelled.statusCode} ${JSON.stringify(cancelled.payload)}`);
  check('a cancelled link books no payment', state.bookings === 0, `bookings=${state.bookings}`);

  const unbound = await verify(linkRow({ razorpay_order_id: null }));
  check('a link with NO stored order id rejects the posted order (400)', unbound.statusCode === 400,
    `${unbound.statusCode} ${JSON.stringify(unbound.payload)}`);
  check('an unbound link books no payment', state.bookings === 0, `bookings=${state.bookings}`);
  check('an unbound link writes no paid status', state.updates === 0, `updates=${state.updates}`);

  // ── controls: the guards must not break the real flow ──────────────────────
  const active = await verify(linkRow());
  check('a legitimately active link still confirms (200)', active.statusCode === 200 && active.payload.success === true,
    `${active.statusCode} ${JSON.stringify(active.payload)}`);
  check('a legitimate confirmation books exactly once and marks the link paid',
    state.bookings === 1 && state.updates === 1, `bookings=${state.bookings} updates=${state.updates}`);

  const paid = await verify(linkRow({
    status: 'paid',
    paid_at: new Date(Date.now() - 1000).toISOString(),
    razorpay_payment_id: PAYMENT_ID,
  }));
  check('an already-COMPLETED link still returns idempotent success', paid.statusCode === 200 && paid.payload.success === true,
    `${paid.statusCode} ${JSON.stringify(paid.payload)}`);
  check('an already-paid link is reported as already recorded, not as a new payment',
    paid.payload.message === 'Payment already recorded', JSON.stringify(paid.payload));
  check('the marking UPDATE still carries the active-status idempotency guard',
    state.queries.some((q) => /UPDATE payment_links SET status = 'paid'/.test(q) && /status = 'active'/.test(q)),
    state.queries.filter((q) => /UPDATE payment_links/.test(q)).join(' | '));

  const mismatch = await verify(linkRow({ razorpay_order_id: 'order_stored_other' }));
  check('an order id that differs from the stored one is still rejected (400)', mismatch.statusCode === 400,
    `${mismatch.statusCode} ${JSON.stringify(mismatch.payload)}`);
  check('a mismatched order books no payment', state.bookings === 0, `bookings=${state.bookings}`);

  console.log(`\n${failed ? 'FAILED' : 'PASSED'}: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('Test harness crashed:', err);
  process.exit(1);
});
