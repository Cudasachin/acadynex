/**
 * payment-integrity.test.cjs — the money-path gate for installment payments.
 *
 * Regression cover for a hole where signature verification was conditional on
 * the caller supplying `razorpay_signature`: omitting the field skipped
 * verification entirely and booked a `completed` payment + unlocked class
 * access with one curl. These tests pin the new behaviour:
 *
 *   - a missing signature is REJECTED (fail closed)
 *   - a forged signature is REJECTED
 *   - a signature that is valid but for a cheaper payment is REJECTED
 *   - a `order_mock_` id cannot be used while live keys are configured
 *   - an already-paid installment cannot be paid twice
 *   - a genuinely captured payment IS booked exactly once
 *   - with no live keys configured, online verification is refused with 503
 *     (the manual-payment path is the only fallback)
 *
 * No database and no live gateway: `config/database.js` and `razorpay` are
 * replaced from the module cache before the controller is required, exactly as
 * tests/plugnmeet-webhook.test.cjs does.
 *
 * Run: node tests/payment-integrity.test.cjs
 */

'use strict';

const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');
const fssPath = path.join(backendRoot, 'src', 'services', 'financialSyncService.js');
const razorpayPath = require.resolve('razorpay');

const SECRET = 'test_key_secret_not_real';
const INSTALLMENT = {
  id: 41,
  batch_id: 7,
  student_id: 501,
  installment_number: 2,
  amount: '5000.00',
  status: 'pending',
  due_date: '2026-10-01',
  grace_period_days: 5,
  batch_name: 'Class 10 Science — Morning',
  batch_price: '10000.00',
  batch_tenant_id: 1,
  total_classes: 40,
};

// Binding notes a legitimate createInstallmentItemOrder writes. The verify
// endpoint now requires ALL of these unconditionally (a part-payment order
// omits installment_id/student_id and used to slip through).
const BIND_NOTES = {
  installment_id: String(INSTALLMENT.id),
  student_id: String(INSTALLMENT.student_id),
  batch_id: String(INSTALLMENT.batch_id),
};

/** Everything the handler reads from Postgres, answered by SQL shape. */
let state;
function makeClient() {
  return {
    query: async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();

      if (/^SELECT fi\.\*.*FROM fee_installments fi/.test(s)) {
        state.reads.push('installment');
        if (!state.installmentExists) return { rows: [] };
        return { rows: [{ ...INSTALLMENT, ...state.installmentOverride }] };
      }
      if (/SELECT status FROM fee_installments WHERE id = \$1 FOR UPDATE/.test(s)) {
        state.locks++;
        return { rows: [{ status: state.installmentOverride.status ?? INSTALLMENT.status }] };
      }
      if (/SELECT id FROM payments WHERE transaction_id = \$1/.test(s)) {
        state.idempotencyChecks++;
        return { rows: state.duplicatePayment ? [{ id: 123 }] : [] };
      }
      if (/INSERT INTO payments/.test(s)) {
        // Parse the column list instead of assuming positions: adding
        // tenant_id shifted every value and made this mock lie about which
        // number it was checking.
        const columns = (s.match(/\(([^)]+)\)\s*VALUES/i)?.[1] || '')
          .split(',').map((c) => c.trim());
        const row = {};
        columns.forEach((col, idx) => { row[col] = params[idx]; });
        state.paymentInserts.push({
          amount: row.amount,
          baseAmount: row.base_amount,
          convenienceFee: row.convenience_fee,
          gstOnFee: row.gst_on_fee,
          totalAmount: row.total_amount,
          transactionId: row.transaction_id,
          tenantId: row.tenant_id,
        });
        return { rows: [{ id: 999 }] };
      }
      if (/UPDATE fee_installments/.test(s)) {
        state.installmentUpdates++;
        return { rows: [] };
      }
      if (/COUNT\(\*\) as cnt FROM fee_installments/.test(s)) {
        return { rows: [{ cnt: String(state.overdueCount) }] };
      }
      if (/UPDATE batch_students SET access_status/.test(s)) {
        state.accessUnlocks++;
        return { rows: [] };
      }
      return { rows: [] };
    },
    release: () => {},
  };
}

function resetState() {
  state = {
    reads: [],
    locks: 0,
    idempotencyChecks: 0,
    paymentInserts: [],
    installmentUpdates: 0,
    accessUnlocks: 0,
    overdueCount: 0,
    duplicatePayment: false,
    installmentExists: true,
    installmentOverride: {},
    quoteMember: true,
    quoteMembershipChecks: 0,
    dueAmount: 5000,
    gatewayPayment: { status: 'captured', amount: 500000, order_id: 'order_real_1', notes: { ...BIND_NOTES } },
    gatewayThrows: false,
  };
}

// ── Install mocks into the module cache BEFORE requiring the controller ──────
resetState();

require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: Object.assign(() => makeClient(), {
    connect: async () => makeClient(),
    query: async (sql) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      // GET /payments/quote membership lookup.
      if (/FROM batch_students bs JOIN batches b/.test(s) && /bs\.student_id = \$2/.test(s)) {
        state.quoteMembershipChecks++;
        return { rows: state.quoteMember ? [{ ok: 1 }] : [] };
      }
      return { rows: [] };
    },
  }),
};
require.cache[fssPath] = {
  id: fssPath,
  filename: fssPath,
  loaded: true,
  exports: {
    // The real service returns the updated batch_students row (RETURNING *),
    // including `access_status` — that recomputed value is now the single
    // authority for classroom access, so the mock has to carry it.
    syncStudentFinancials: async () => ({ paid_amount: '5000.00', due_amount: '5000.00', payment_status: 'partial', access_status: 'active' }),
    recomputeStudentFinancials: async () => ({
      total_course_price: 10000,
      paid_amount: 10000 - state.dueAmount,
      due_amount: state.dueAmount,
      payment_status: state.dueAmount > 0 ? 'partial' : 'completed',
      granted_units: 25,
      total_classes: 50,
      tenant_id: 1,
    }),
    recordPayment: async () => ({}),
    processRefund: async () => ({}),
    checkIdempotency: async () => null,
  },
};

function FakeRazorpay() {
  this.payments = {
    fetch: async () => {
      if (state.gatewayThrows) throw new Error('gateway unavailable');
      return state.gatewayPayment;
    },
  };
  this.orders = { create: async () => ({ id: 'order_real_1' }), fetch: async () => state.gatewayPayment };
}
require.cache[razorpayPath] = {
  id: razorpayPath,
  filename: razorpayPath,
  loaded: true,
  exports: FakeRazorpay,
};

const crypto = require('crypto');
const { deriveCreditAccess } = require('../src/utils/creditAccess');
const controller = require('../src/controllers/paymentController');

function sign(orderId, paymentId) {
  return crypto.createHmac('sha256', SECRET).update(`${orderId}|${paymentId}`).digest('hex');
}

function callHandler(body, user = { id: INSTALLMENT.student_id }) {
  const res = {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.payload = data; return this; },
  };
  const req = { body, user, params: { installmentId: String(INSTALLMENT.id) } };
  return controller.verifyInstallmentItemPayment(req, res).then(() => res);
}

function callQuote(query = {}, user = { id: INSTALLMENT.student_id, tenant_id: 1, role: 'student' }) {
  const res = {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.payload = data; return this; },
  };
  return controller.getQuote({ query, user }, res).then(() => res);
}

// ── Tiny assertion harness, matching the house style of the other tests ──────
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

async function scenario(name, fn) {
  resetState();
  console.log(`\n${name}`);
  await fn();
}

(async () => {
  process.env.RAZORPAY_KEY_ID = 'test_key_id_not_real';
  process.env.RAZORPAY_KEY_SECRET = SECRET;
  const creds = (sig) => ({
    razorpay_order_id: 'order_real_1',
    razorpay_payment_id: 'pay_real_1',
    razorpay_signature: sig,
  });

  await scenario('THE OLD BUG: body with no razorpay_signature', async () => {
    const res = await callHandler({ razorpay_order_id: 'order_real_1', razorpay_payment_id: 'pay_real_1' });
    check('rejected with 400', res.statusCode === 400, `got ${res.statusCode} ${JSON.stringify(res.payload)}`);
    check('no payment booked', state.paymentInserts.length === 0);
    check('access not unlocked', state.accessUnlocks === 0 && state.paymentInserts.length === 0);
  });

  await scenario('Forged signature', async () => {
    const res = await callHandler(creds(sign('order_real_1', 'pay_SOMEONE_ELSESES')));
    check('rejected with 400', res.statusCode === 400);
    check('no payment booked', state.paymentInserts.length === 0);
  });

  await scenario('Valid signature but gateway says a smaller amount was captured', async () => {
    state.gatewayPayment = { status: 'captured', amount: 100, order_id: 'order_real_1', notes: { ...BIND_NOTES } };
    const res = await callHandler(creds(sign('order_real_1', 'pay_real_1')));
    check('rejected with 400', res.statusCode === 400, JSON.stringify(res.payload));
    check('no payment booked', state.paymentInserts.length === 0);
  });

  await scenario('Valid signature, correct amount, payment not captured', async () => {
    state.gatewayPayment = { status: 'failed', amount: 500000, order_id: 'order_real_1', notes: { ...BIND_NOTES } };
    const res = await callHandler(creds(sign('order_real_1', 'pay_real_1')));
    check('rejected with 400', res.statusCode === 400);
    check('no payment booked', state.paymentInserts.length === 0);
  });

  await scenario('Signature valid for a different order', async () => {
    state.gatewayPayment = { status: 'captured', amount: 500000, order_id: 'order_something_else', notes: { ...BIND_NOTES } };
    const res = await callHandler(creds(sign('order_real_1', 'pay_real_1')));
    check('rejected with 400', res.statusCode === 400);
    check('no payment booked', state.paymentInserts.length === 0);
  });

  await scenario('Mock order used while live keys are configured', async () => {
    const res = await callHandler({
      razorpay_order_id: 'order_mock_123',
      razorpay_payment_id: 'pay_mock_123',
      razorpay_signature: sign('order_mock_123', 'pay_mock_123'),
    });
    check('rejected with 400', res.statusCode === 400, JSON.stringify(res.payload));
    check('no payment booked', state.paymentInserts.length === 0);
  });

  await scenario('Installment already paid (replay of a real payment)', async () => {
    state.installmentOverride = { status: 'paid' };
    const res = await callHandler(creds(sign('order_real_1', 'pay_real_1')));
    check('rejected with 409', res.statusCode === 409, `got ${res.statusCode}`);
    check('no payment booked', state.paymentInserts.length === 0);
  });

  await scenario('Replay blocked by the unique transaction_id', async () => {
    state.duplicatePayment = true;
    const res = await callHandler(creds(sign('order_real_1', 'pay_real_1')));
    check('rejected with 409', res.statusCode === 409, `got ${res.statusCode}`);
    check('no payment booked', state.paymentInserts.length === 0);
  });

  await scenario('Gateway unreachable', async () => {
    state.gatewayThrows = true;
    const res = await callHandler(creds(sign('order_real_1', 'pay_real_1')));
    check('rejected with 502, not silently accepted', res.statusCode === 502, `got ${res.statusCode}`);
    check('no payment booked', state.paymentInserts.length === 0);
  });

  await scenario('A genuinely captured ₹5,000 payment', async () => {
    const res = await callHandler(creds(sign('order_real_1', 'pay_real_1')));
    check('accepted with 200', res.statusCode === 200, JSON.stringify(res.payload));
    check('exactly one payment booked', state.paymentInserts.length === 1);
    check('booked at the ledger amount, not the caller amount',
      Number(state.paymentInserts[0]?.amount) === Number(INSTALLMENT.amount));
    check('legacy order books zero gateway charges',
      Number(state.paymentInserts[0]?.convenienceFee) === 0
      && Number(state.paymentInserts[0]?.gstOnFee) === 0
      && Number(state.paymentInserts[0]?.totalAmount) === Number(INSTALLMENT.amount));
    check('booked with the installment batch tenant',
      String(state.paymentInserts[0]?.tenantId) === String(INSTALLMENT.batch_tenant_id));
    check('installment marked paid once', state.installmentUpdates === 1);
    // The access decision is the RECOMPUTED one. The handler used to force
    // `access_status = 'active'` with a blanket UPDATE, which granted classroom
    // access to a student whose recomputed balance was still locked and was
    // reversed by the very next sync. It now reports what the recompute said.
    check('class access unlocked per the recompute', res.payload?.access_unlocked === true);
    check('no blanket access_status override', state.accessUnlocks === 0);
    check('row was locked before writing', state.locks === 1);
  });

  await scenario('No live keys configured: online payment fails closed', async () => {
    delete process.env.RAZORPAY_KEY_SECRET;
    delete process.env.RAZORPAY_KEY_ID;
    const res = await callHandler({
      razorpay_order_id: 'order_mock_123',
      razorpay_payment_id: 'pay_mock_123',
    });
    check('mock order refused with 503 (it must not grant free access)',
      res.statusCode === 503, `got ${res.statusCode}`);
    check('no payment booked', state.paymentInserts.length === 0);

    resetState();
    const real = await callHandler({
      razorpay_order_id: 'order_real_1',
      razorpay_payment_id: 'pay_real_1',
    });
    check('a real order id is refused with 503 when keys are missing',
      real.statusCode === 503, `got ${real.statusCode}`);
  });

  await scenario('Fee quote: ₹1,000 part payment is charged ₹20 fee + ₹3.60 GST', async () => {
    delete process.env.PAYMENT_CHARGE_RATE;
    delete process.env.PAYMENT_GST_PERCENT;
    process.env.RAZORPAY_KEY_ID = 'test_key_id_not_real';
    process.env.RAZORPAY_KEY_SECRET = SECRET;
    const res = await callQuote({ batch_id: '7', amount: '1000' });
    check('accepted with 200', res.statusCode === 200, JSON.stringify(res.payload));
    check('base is ₹1,000', res.payload?.base_amount === 1000);
    check('fee is ₹20 (2%)', res.payload?.convenience_fee === 20);
    check('GST is ₹3.60 (18% of the fee)', res.payload?.gst_on_fee === 3.6);
    check('total is ₹1,023.60', res.payload?.total_payable === 1023.6);
    check('max_amount is the outstanding ₹5,000', res.payload?.max_amount === 5000);
    check('min_amount is ₹1', res.payload?.min_amount === 1);
    check('rates are reported', res.payload?.charge_rate_percent === 2 && res.payload?.gst_percent === 18);
    check('online payment is available', res.payload?.online_payment_available === true);
  });

  await scenario('Fee quote: client input is clamped to the server bounds', async () => {
    const over = await callQuote({ batch_id: '7', amount: '6000' });
    check('overpayment is clamped, not rejected', over.statusCode === 200, JSON.stringify(over.payload));
    check('base is clamped to the outstanding ₹5,000', over.payload?.base_amount === 5000);
    check('total is recomputed on the clamped base (₹5,118)', over.payload?.total_payable === 5118);
    const under = await callQuote({ batch_id: '7', amount: '0.50' });
    check('sub-minimum is clamped to ₹1',
      under.statusCode === 200 && under.payload?.base_amount === 1, JSON.stringify(under.payload));
    check('fee on ₹1 is ₹0.02 and GST rounds to ₹0.00',
      under.payload?.convenience_fee === 0.02 && under.payload?.gst_on_fee === 0);
  });

  await scenario('Fee quote: non-members cannot see another student\'s balance', async () => {
    state.quoteMember = false;
    const res = await callQuote({ batch_id: '7', amount: '1000' });
    check('rejected with 403', res.statusCode === 403);
    check('membership was checked', state.quoteMembershipChecks === 1);
  });

  await scenario('Charge-aware order: captured gross is booked as base + fee + GST', async () => {
    state.gatewayPayment = {
      status: 'captured',
      amount: 511800,
      order_id: 'order_real_1',
      notes: {
        ...BIND_NOTES,
        base_amount: '5000.00',
        convenience_fee: '100.00',
        gst_on_fee: '18.00',
        total_amount: '5118.00',
        charge_rate_percent: '2',
        gst_percent: '18',
      },
    };
    const res = await callHandler(creds(sign('order_real_1', 'pay_real_1')));
    check('accepted with 200', res.statusCode === 200, JSON.stringify(res.payload));
    check('exactly one payment booked', state.paymentInserts.length === 1);
    check('course-fee credit is the BASE ₹5,000', Number(state.paymentInserts[0]?.amount) === 5000);
    check('base_amount stored', Number(state.paymentInserts[0]?.baseAmount) === 5000);
    check('convenience fee stored', Number(state.paymentInserts[0]?.convenienceFee) === 100);
    check('GST stored', Number(state.paymentInserts[0]?.gstOnFee) === 18);
    check('gross capture stored', Number(state.paymentInserts[0]?.totalAmount) === 5118);
  });

  await scenario('Charge-aware order: tampered notes are refused', async () => {
    state.gatewayPayment = {
      status: 'captured',
      amount: 511800,
      order_id: 'order_real_1',
      notes: {
        ...BIND_NOTES,
        base_amount: '5000.00',
        convenience_fee: '1.00',
        gst_on_fee: '18.00',
        total_amount: '5118.00',
        charge_rate_percent: '2',
        gst_percent: '18',
      },
    };
    const res = await callHandler(creds(sign('order_real_1', 'pay_real_1')));
    check('rejected with 400', res.statusCode === 400);
    check('no payment booked', state.paymentInserts.length === 0);
  });

  await scenario('THE CROSS-ORDER BUG: ₹1 part-payment order cannot settle a ₹5,000 installment', async () => {
    // A part-payment order (createInstallmentOrder) carries user_id, NOT
    // student_id, and no installment_id. It used to skip both binding checks.
    state.gatewayPayment = {
      status: 'captured', amount: 102, order_id: 'order_real_1',
      notes: {
        batch_id: String(INSTALLMENT.batch_id), user_id: String(INSTALLMENT.student_id),
        payment_type: 'installment',
        base_amount: '1.00', convenience_fee: '0.02', gst_on_fee: '0.00',
        total_amount: '1.02', charge_rate_percent: '2', gst_percent: '18',
      },
    };
    const res = await callHandler(creds(sign('order_real_1', 'pay_real_1')));
    check('rejected (order not bound to this installment)', res.statusCode === 400, `got ${res.statusCode} ${JSON.stringify(res.payload)}`);
    check('no payment booked', state.paymentInserts.length === 0);
    check('installment NOT marked paid', state.installmentUpdates === 0);
  });

  await scenario('Cheap order WITH binding notes is still refused (base must equal installment)', async () => {
    state.gatewayPayment = {
      status: 'captured', amount: 102, order_id: 'order_real_1',
      notes: {
        ...BIND_NOTES,
        base_amount: '1.00', convenience_fee: '0.02', gst_on_fee: '0.00',
        total_amount: '1.02', charge_rate_percent: '2', gst_percent: '18',
      },
    };
    const res = await callHandler(creds(sign('order_real_1', 'pay_real_1')));
    check('rejected with 400 (amount does not match installment)', res.statusCode === 400, `got ${res.statusCode}`);
    check('no payment booked', state.paymentInserts.length === 0);
  });

  await scenario('Order bound to a different student is refused', async () => {
    state.gatewayPayment = {
      status: 'captured', amount: 500000, order_id: 'order_real_1',
      notes: { ...BIND_NOTES, student_id: '999', base_amount: '5000.00', total_amount: '5000.00' },
    };
    const res = await callHandler(creds(sign('order_real_1', 'pay_real_1')));
    check('rejected with 403', res.statusCode === 403, `got ${res.statusCode}`);
    check('no payment booked', state.paymentInserts.length === 0);
  });

  await scenario('Order bound to a different batch is refused', async () => {
    state.gatewayPayment = {
      status: 'captured', amount: 500000, order_id: 'order_real_1',
      notes: { ...BIND_NOTES, batch_id: '999', base_amount: '5000.00', total_amount: '5000.00' },
    };
    const res = await callHandler(creds(sign('order_real_1', 'pay_real_1')));
    check('rejected with 400', res.statusCode === 400, `got ${res.statusCode}`);
    check('no payment booked', state.paymentInserts.length === 0);
  });

  await scenario('Order bound to a different installment is refused', async () => {
    state.gatewayPayment = {
      status: 'captured', amount: 500000, order_id: 'order_real_1',
      notes: { ...BIND_NOTES, installment_id: '999', base_amount: '5000.00', total_amount: '5000.00' },
    };
    const res = await callHandler(creds(sign('order_real_1', 'pay_real_1')));
    check('rejected with 400', res.statusCode === 400, `got ${res.statusCode}`);
    check('no payment booked', state.paymentInserts.length === 0);
  });

  await scenario('Credit exhaustion locks, and a credit grant reactivates', async () => {
    const exhausted = deriveCreditAccess({ granted_units: 10, used_units: 10 });
    check('zero credits => locked', exhausted.access_status === 'locked');
    const fraction = deriveCreditAccess({ granted_units: 10, used_units: 9.5 });
    check('half a credit => locked (threshold is 1)', fraction.access_status === 'locked');
    const oneLeft = deriveCreditAccess({ granted_units: 10, used_units: 9 });
    check('one whole credit => active', oneLeft.access_status === 'active');
    const regranted = deriveCreditAccess({ granted_units: 12, used_units: 10 });
    check('granted units lift the lock', regranted.access_status === 'active' && regranted.remaining_units === 2);
  });

  await scenario('Admin deactivation survives a payment sync; system lock still lifts', async () => {
    const adminHeld = deriveCreditAccess({
      granted_units: 10,
      used_units: 2,
      current_status: 'deactivated',
      current_access_status: 'active',
    });
    check('admin hold stays deactivated', adminHeld.status === 'deactivated');
    check('credits are still visible', adminHeld.remaining_units === 8);

    const skeleton = deriveCreditAccess({
      granted_units: 10,
      used_units: 0,
      current_status: 'deactivated',
      current_access_status: 'locked',
    });
    check('new-enrollment skeleton is activated by its first grant', skeleton.status === 'active');
    check('skeleton access is active', skeleton.access_status === 'active');
  });

  await scenario('Fee lock holds access even with credits, and survives a sync', async () => {
    const locked = deriveCreditAccess({ granted_units: 10, used_units: 0, fee_locked: true });
    check('overdue fee locks despite full credits', locked.access_status === 'locked');

    const skeletonLocked = deriveCreditAccess({
      granted_units: 10, used_units: 0,
      current_status: 'deactivated', current_access_status: 'locked',
      fee_locked: true,
    });
    check('fee lock prevents skeleton auto-activation', skeletonLocked.status === 'deactivated');
    check('fee-locked skeleton stays locked', skeletonLocked.access_status === 'locked');

    const cleared = deriveCreditAccess({ granted_units: 10, used_units: 0, fee_locked: false });
    check('clearing the fee restores access', cleared.access_status === 'active');

    const adminHeldLocked = deriveCreditAccess({
      granted_units: 10, used_units: 0,
      current_status: 'deactivated', current_access_status: 'active',
      fee_locked: true,
    });
    check('admin hold is preserved under a fee lock', adminHeldLocked.status === 'deactivated');
  });

  console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('Test harness crashed:', err);
  process.exit(1);
});
