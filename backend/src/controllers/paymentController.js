const Razorpay = require('razorpay');
const crypto = require('crypto');
const pool = require('../config/database');
const {
  fromPaise,
  toPaise,
  splitInstallments,
  splitBatchRupeeInstallments,
  addUtcMonthsClamped,
  batchSpanMonths,
  unlockUnitsForFraction,
} = require('../utils/money');
const { isAdminOnly } = require('../middleware/auth');
const { notify, notifyFeeReceipt } = require('../services/notificationService');
const { tenantIdOf, canViewStudent, canAccessBatch } = require('../middleware/scope');
const { 
  recordPayment, 
  processRefund, 
  checkIdempotency,
  syncStudentFinancials,
  recomputeStudentFinancials,
  applyPaymentToInstallments,
  reconcileInstallmentsToNetPaid,
} = require('../services/financialSyncService');
const {
  computeChargeQuote,
  toPublicQuote,
  chargeNotes,
  legacyQuote,
  resolveChargeFromNotes,
  getMinimumAmount,
} = require('../services/paymentChargeService');

// Lazy Razorpay client — the LMS must boot even when payment keys are not
// configured (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET empty). Payment endpoints
// return 503 until the keys are set.
let _razorpay = null;
function getRazorpay() {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  // A cached client is only valid while both keys are still configured; this
  // keeps a live process from serving orders after the keys are removed and
  // lets tests exercise the unconfigured path in the same process.
  if (_razorpay) {
    if (keyId && keySecret) return _razorpay;
    _razorpay = null;
    return null;
  }
  if (!keyId || !keySecret) return null;
  _razorpay = new Razorpay({ key_id: keyId, key_secret: keySecret });
  return _razorpay;
}

function onlinePaymentAvailable() {
  return Boolean(getRazorpay());
}

/**
 * Enrollment confirmation. Runs only after the money has committed; every query
 * here is read-only against the pool, and notify() cannot reject into the caller.
 */
async function notifyEnrollmentConfirmation({
  userId,
  batchId,
  batchName,
  amountPaid,
  classesUnlocked,
  batchStudent = {},
  newAccount = false,
}) {
  let user = null;
  try {
    const found = await pool.query('SELECT name, email, tenant_id FROM users WHERE id = $1', [userId]);
    user = found.rows[0] || null;
  } catch {
    return;
  }
  if (!user) return;

  await notify({
    userId,
    title: 'Enrollment confirmed',
    message: `You are enrolled in ${batchName || 'your batch'}.`,
    type: 'success',
    referenceId: batchId,
    referenceType: 'batch',
    tenantId: user.tenant_id,
    // A new account cannot reach the dashboard without credentials, so this one
    // row is delivered on the request path instead of waiting for the drain cron.
    email: {
      template: 'enrollment_confirmation',
      sendNow: newAccount,
      data: {
        name: user.name,
        batchName,
        amountPaid,
        unitsGranted: classesUnlocked,
        balanceDue: batchStudent.due_amount ?? batchStudent.balance_due ?? null,
        paymentMethod: 'razorpay',
        paidAt: new Date(),
      },
    },
  });

}

/**
 * Verify a Razorpay payment against an installment. Fails CLOSED.
 *
 * Returns null when the payment may be booked, otherwise { status, error }.
 * The previous shape of this check made the HMAC test conditional on the
 * signature being present, so omitting `razorpay_signature` from the body
 * skipped verification entirely and unlocked paid access for free.
 *
 * With live keys configured: the signature is mandatory, the payment is
 * re-read from Razorpay (captured + same order), and the captured amount must
 * equal the installment amount — so neither a forged body nor a cheap order
 * for a different installment can satisfy an expensive one. `order_mock_`
 * ids are accepted only when no live keys exist (local development).
 */
async function verifyRazorpayPaymentAgainstInstallment(inst, creds, expectedPaiseOverride = null) {
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = creds || {};
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  const isMockOrder =
    typeof razorpay_order_id === 'string' && razorpay_order_id.startsWith('order_mock_');

  if (!keySecret) {
    return isMockOrder
      ? null
      : { status: 503, error: 'Payments are not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET.' };
  }

  if (isMockOrder) {
    return { status: 400, error: 'Cannot verify a mock order against live payment keys.' };
  }
  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return { status: 400, error: 'Missing Razorpay payment verification fields.' };
  }

  const expected = crypto
    .createHmac('sha256', keySecret)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest('hex');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const receivedBuf = Buffer.from(String(razorpay_signature), 'utf8');
  if (expectedBuf.length !== receivedBuf.length || !crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
    return { status: 400, error: 'Invalid payment signature' };
  }

  const rzp = getRazorpay();
  let payment;
  try {
    payment = await rzp.payments.fetch(razorpay_payment_id);
  } catch (error) {
    console.error('Razorpay payment fetch failed:', error.message);
    return { status: 502, error: 'Could not confirm the payment with Razorpay. Please retry.' };
  }

  if (!payment || payment.status !== 'captured') {
    return { status: 400, error: 'Payment has not been captured by Razorpay.' };
  }
  if (payment.order_id !== razorpay_order_id) {
    return { status: 400, error: 'Payment does not belong to this order.' };
  }

  const expectedPaise = (expectedPaiseOverride === null || expectedPaiseOverride === undefined)
    ? toPaise(inst.amount)
    : Math.round(Number(expectedPaiseOverride) || 0);
  if (Number(payment.amount) !== expectedPaise) {
    console.error(
      `Amount mismatch for installment ${inst.id}: expected ${expectedPaise} paise, Razorpay reports ${payment.amount}`
    );
    return { status: 400, error: 'Paid amount does not match this installment.' };
  }

  return null;
}

// Exported for tests: this is the money-path gate and must stay verifiable
// without a database or a live gateway.
exports.verifyRazorpayPaymentAgainstInstallment = verifyRazorpayPaymentAgainstInstallment;

// ─────────────────────────────────────────────────────────────────────────────
// FEE QUOTE — the single source of truth for a part payment's charges
// ─────────────────────────────────────────────────────────────────────────────
/**
 * GET /api/payments/quote?batch_id=<id>&amount=<rupees>
 *
 * Returns the server-computed split for a part payment:
 *   base_amount, convenience_fee, gst_on_fee, total_payable, currency,
 *   min_amount, max_amount, charge_rate_percent, gst_percent
 *
 * `max_amount` is the outstanding balance recomputed from the ledger (the same
 * function the financial sync uses). The client sends only the base amount and
 * the batch; it can never choose the total that is charged.
 *
 * The requested amount is CLAMPED to [min_amount, max_amount] rather than
 * rejected. The bounds are the server's, so an out-of-range input cannot make
 * the quote (or the order that follows it) charge or credit anything outside
 * what the ledger owes.
 *
 * Staff may quote for a student by passing `student_id`; a student may only
 * quote their own enrolment.
 */
exports.getQuote = async (req, res) => {
  try {
    const batchId = parseInt(req.query.batch_id, 10);
    if (!Number.isInteger(batchId) || batchId <= 0) {
      return res.status(400).json({ error: 'A valid batch_id is required' });
    }

    const tenantId = tenantIdOf(req.user);
    let studentId = req.user.id;

    if (req.query.student_id !== undefined && String(req.query.student_id).trim() !== '') {
      const requestedStudentId = parseInt(req.query.student_id, 10);
      if (!Number.isInteger(requestedStudentId) || requestedStudentId <= 0) {
        return res.status(400).json({ error: 'student_id must be a valid user id' });
      }
      studentId = requestedStudentId;

      // A quote reveals a student's outstanding balance. Staff must be allowed
      // to see that student before the balance is disclosed; the membership
      // check below then pins it to this batch.
      if (String(studentId) !== String(req.user.id) && !(await canViewStudent(req.user, studentId))) {
        return res.status(403).json({ error: 'You cannot quote a payment for this student' });
      }
      // Staff must also work with THIS batch: a teacher who shares some other
      // batch with the student has no business reading this batch's balance.
      if (!(await canAccessBatch(req.user, batchId))) {
        return res.status(403).json({ error: 'You do not have access to this batch' });
      }
    }

    // Membership, not merely a batch lookup.
    const member = await pool.query(
      `SELECT 1
         FROM batch_students bs
         JOIN batches b ON b.id = bs.batch_id
        WHERE bs.batch_id = $1 AND bs.student_id = $2
          AND bs.tenant_id = $3 AND b.tenant_id = $3
          AND b.deleted_at IS NULL
        LIMIT 1`,
      [batchId, studentId, tenantId]
    );
    if (member.rows.length === 0) {
      return res.status(403).json({ error: 'Student is not enrolled in this batch' });
    }

    // Same recompute as every payment mutation: due_amount is derived from the
    // ledger, not from a client-supplied or cached number.
    const financials = await recomputeStudentFinancials(pool, batchId, studentId);
    const maxPaise = toPaise(financials.due_amount);
    if (maxPaise <= 0) {
      return res.status(400).json({
        error: 'There is no outstanding balance for this batch.',
        max_amount: 0,
      });
    }

    const minAmount = getMinimumAmount(financials.due_amount);
    const minPaise = Math.min(toPaise(minAmount), maxPaise);

    const rawAmount = req.query.amount;
    let basePaise;
    if (rawAmount === undefined || rawAmount === null || String(rawAmount).trim() === '') {
      basePaise = maxPaise;
    } else {
      const amountNumber = Number(String(rawAmount).replace(/,/g, '').trim());
      if (!Number.isFinite(amountNumber)) {
        return res.status(400).json({ error: 'amount must be a number of rupees' });
      }
      basePaise = toPaise(amountNumber);
      // Clamp: never below the accepted minimum, never above what is owed.
      basePaise = Math.min(Math.max(basePaise, minPaise), maxPaise);
    }

    const quote = computeChargeQuote(fromPaise(basePaise));

    return res.json({
      ...toPublicQuote(quote),
      min_amount: minAmount,
      max_amount: fromPaise(maxPaise),
      online_payment_available: onlinePaymentAvailable(),
    });
  } catch (error) {
    console.error('Payment quote error:', error);
    if (error instanceof RangeError) {
      return res.status(400).json({ error: error.message });
    }
    return res.status(500).json({ error: 'Failed to compute the payment quote' });
  }
};

// Create Razorpay order for batch enrollment (NEW - batch-based)
exports.createBatchOrder = async (req, res) => {
  try {
    const { batch_id, payment_type = 'full', user_id } = req.body;
    
    if (!batch_id) {
      return res.status(400).json({ error: 'batch_id is required' });
    }
    
    // Get batch details
    // Tenant-scoped: without the predicate a student of one institute could
    // create a Razorpay order against another institute's batch and its price.
    const batchResult = await pool.query(
      `SELECT b.*, c.title as course_title, c.language, c.level
       FROM batches b
       JOIN courses c ON b.course_id = c.id
       WHERE b.id = $1 AND b.tenant_id = $2`,
      [batch_id, tenantIdOf(req.user)]
    );
    
    if (batchResult.rows.length === 0) {
      return res.status(404).json({ error: 'Batch not found' });
    }
    
    const batch = batchResult.rows[0];
    
    // Half/partial self-enrollment shortcut is removed; only 'full' or batch-configured 'monthly' EMIs are allowed.
    if (payment_type === 'partial' || payment_type === '50-50') {
      return res.status(400).json({
        error: 'Half-payment option has been removed. Please pay in full or select the batch Monthly EMI plan.',
        code: 'PARTIAL_PLAN_REMOVED',
      });
    }
    if (payment_type !== 'full' && payment_type !== 'monthly') {
      return res.status(400).json({ error: 'Invalid payment plan selected.' });
    }

    // Check existing enrollment snapshot so mid-batch price hikes never affect already-enrolled monthly students.
    const isPrivilegedPayer = req.user && (req.user.role === 'admin' || req.user.role === 'sub_admin');
    const payerId = (isPrivilegedPayer && user_id) ? user_id : (req.user ? req.user.id : null);
    let existingEnrollment = null;
    if (payerId) {
      const enrRes = await pool.query(
        `SELECT total_course_price, paid_amount, pending_amount, payment_status,
                locked_payment_months, locked_monthly_amount
           FROM batch_students
          WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3
          LIMIT 1`,
        [batch_id, payerId, tenantIdOf(req.user)]
      );
      existingEnrollment = enrRes.rows[0] || null;
    }

    const contractPrice = (existingEnrollment && parseFloat(existingEnrollment.total_course_price) > 0)
      ? parseFloat(existingEnrollment.total_course_price)
      : parseFloat(batch.price || 0);
    const totalPaise = toPaise(contractPrice);
    if (!(totalPaise > 0)) {
      return res.status(400).json({ error: 'This batch has no price set. Contact admin to enroll you directly.' });
    }

    if (existingEnrollment) {
      if (existingEnrollment.payment_status === 'completed') {
        return res.status(400).json({ error: 'You have already completed full payment for this batch.' });
      }
      const alreadyPaidPaise = toPaise(existingEnrollment.paid_amount || 0);
      if (alreadyPaidPaise >= totalPaise) {
        return res.status(400).json({ error: 'No remaining balance due on this batch.' });
      }
    }

    let basePaise = totalPaise;
    const totalClasses = parseInt(batch.total_classes) || 0;
    let classes_unlocked = totalClasses;
    let installmentIndex = null;

    if (payment_type === 'monthly') {
      const lockedMonths = parseInt(existingEnrollment?.locked_payment_months, 10) || 0;
      const batchMonths = parseInt(batch.payment_months, 10) || 0;
      const months = lockedMonths >= 2 ? lockedMonths : batchMonths;
      if (months < 2) {
        return res.status(400).json({
          error: 'Monthly EMI plan is not enabled for this batch.',
          code: 'MONTHLY_NOT_ENABLED',
        });
      }
      const parts = splitBatchRupeeInstallments(totalPaise, months);
      const paidCountRes = await pool.query(
        `SELECT COUNT(*) as cnt FROM payments
          WHERE user_id = $1 AND batch_id = $2
            AND tenant_id = $3
            AND payment_type IN ('installment', 'monthly')
            AND payment_status IN ('completed', 'partial')`,
        [payerId, batch_id, tenantIdOf(req.user)]
      );
      const paidCount = parseInt(paidCountRes.rows[0]?.cnt || 0, 10);
      if (paidCount >= parts.length) {
        return res.status(400).json({ error: `All ${parts.length} monthly EMIs for this batch are already completed.` });
      }
      installmentIndex = paidCount;
      basePaise = parts[installmentIndex];
      if (existingEnrollment) {
        const remainingPaise = Math.max(0, totalPaise - toPaise(existingEnrollment.paid_amount || 0));
        if (remainingPaise > 0 && basePaise > remainingPaise) basePaise = remainingPaise;
      }
      classes_unlocked = unlockUnitsForFraction(fromPaise(basePaise), contractPrice, totalClasses);
    } else if (existingEnrollment && toPaise(existingEnrollment.paid_amount || 0) > 0) {
      const remainingPaise = Math.max(0, totalPaise - toPaise(existingEnrollment.paid_amount || 0));
      basePaise = remainingPaise;
      classes_unlocked = unlockUnitsForFraction(fromPaise(basePaise), contractPrice, totalClasses);
    }

    // Server-computed total: this is the only amount the gateway ever sees.
    const quote = computeChargeQuote(fromPaise(basePaise));

    // Create Razorpay order
    const options = {
      amount: quote.total_payable_paise, // base + convenience fee + GST (paise)
      currency: 'INR',
      receipt: `batch_${batch_id}_${Date.now()}`,
      // Razorpay notes are string→string. Nulls and numbers are accepted by
      // some SDK versions and rejected by others, so serialise explicitly.
      // The charge breakdown is persisted here so verify books the BASE as the
      // student credit instead of the gateway's gross capture.
      notes: {
        batch_id: String(batch_id),
        user_id: user_id ? String(user_id) : 'guest',
        payment_type: String(payment_type),
        installment_index: installmentIndex === null ? '' : String(installmentIndex),
        classes_unlocked: String(classes_unlocked),
        course_title: String(batch.course_title || ''),
        language: String(batch.language || ''),
        ...chargeNotes(quote),
      },
    };

    const rzp = getRazorpay();
    if (!rzp) return res.status(503).json({ error: 'Payments are not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to enable payments.' });
    const order = await rzp.orders.create(options);

    res.json({
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      key_id: process.env.RAZORPAY_KEY_ID,
      batch_id: batch_id,
      payment_type: payment_type,
      classes_unlocked: classes_unlocked,
      base_amount: quote.base_amount,
      convenience_fee: quote.convenience_fee,
      gst_on_fee: quote.gst_on_fee,
      total_amount: quote.total_payable,
      charge_rate_percent: quote.charge_rate_percent,
      gst_percent: quote.gst_percent,
      batch_name: batch.name,
      course_title: batch.course_title
    });
  } catch (error) {
    console.error('Create batch order error:', error);
    res.status(500).json({ error: 'Failed to create payment order' });
  }
};

/**
 * Legacy enrollment order. LEGACY — new flows use createBatchOrder.
 *
 * This used to be an UNauthenticated route, so anyone on the internet could
 * mint arbitrary Razorpay orders against our live merchant account: the amount
 * came straight from the request body with no server-side price lookup, which
 * makes it an open order-creation endpoint (and a source of junk/duplicate
 * orders in the Razorpay dashboard). It is now authenticated AND the amount is
 * derived from the enrollment the caller actually owns, so it can no longer be
 * pointed at an arbitrary value.
 */
exports.createEnrollmentOrder = async (req, res) => {
  try {
    const { enrollment_id: enrollmentId, currency = 'INR' } = req.body;
    if (!enrollmentId) {
      return res.status(400).json({ error: 'enrollment_id is required' });
    }

    // Resolve the price server-side. Never trust a client-supplied amount.
    const enrollment = await pool.query(
      `SELECT e.id, e.course_id, e.payment_status,
              COALESCE(c.price, 0)::numeric AS course_price
         FROM enrollments e
         LEFT JOIN courses c ON c.id = e.course_id
        WHERE e.id = $1`,
      [enrollmentId]
    );
    if (enrollment.rows.length === 0) {
      return res.status(404).json({ error: 'Enrollment not found' });
    }

    // Students may only pay for their own enrollment; staff may act on any.
    const isOwner = String(enrollment.rows[0].user_id) === String(req.user.id);
    const isStaff = ['admin', 'sub_admin', 'teacher', 'channel_partner'].includes(req.user.role);
    if (!isOwner && !isStaff) {
      return res.status(403).json({ error: 'You cannot pay for this enrollment' });
    }

    const amount = parseFloat(enrollment.rows[0].course_price);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({
        error: 'This course has no price configured. Contact your administrator.',
      });
    }

    const rzp = getRazorpay();
    if (!rzp) return res.status(503).json({ error: 'Payments are not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to enable payments.' });

    const quote = computeChargeQuote(amount);
    const order = await rzp.orders.create({
      amount: quote.total_payable_paise,
      currency,
      receipt: `enrollment_${enrollmentId}_${Date.now()}`,
      notes: {
        enrollment_id: String(enrollmentId),
        user_id: String(req.user.id),
        source: 'legacy_enrollment',
        ...chargeNotes(quote),
      },
    });

    res.json({
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      key_id: process.env.RAZORPAY_KEY_ID,
      base_amount: quote.base_amount,
      convenience_fee: quote.convenience_fee,
      gst_on_fee: quote.gst_on_fee,
      total_amount: quote.total_payable,
      charge_rate_percent: quote.charge_rate_percent,
      gst_percent: quote.gst_percent,
    });
  } catch (error) {
    console.error('Create enrollment order error:', error);
    res.status(500).json({ error: 'Failed to create payment order' });
  }
};


// Verify payment and record (BATCH-BASED - NEW)
exports.verifyBatchPayment = async (req, res) => {
  const client = await pool.connect();
  
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      batch_id,
      payment_type = 'full',
      user_id: provided_user_id,
      invitation_token,
      full_name,
      email,
      phone
    } = req.body;
    
    // A missing key used to make createHmac throw, so an unconfigured
    // deployment answered 500 instead of the documented 503.
    const rzp = getRazorpay();
    if (!rzp) {
      return res.status(503).json({ error: 'Payments are not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to enable payments.' });
    }

    // Verify signature (constant-time, unlike the previous string compare).
    const sign = `${razorpay_order_id}|${razorpay_payment_id}`;
    const expectedSign = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(sign)
      .digest('hex');
    const expectedBuf = Buffer.from(expectedSign, 'utf8');
    const receivedBuf = Buffer.from(String(razorpay_signature || ''), 'utf8');
    if (expectedBuf.length !== receivedBuf.length || !crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
      return res.status(400).json({ error: 'Invalid payment signature' });
    }

    // Fetch payment from Razorpay to get the exact captured amount (paise).
    // This prevents any split/rounding drift between frontend/backend.
    const rpPayment = await rzp.payments.fetch(razorpay_payment_id);
    if (rpPayment?.status !== 'captured') {
      return res.status(400).json({ error: 'Payment has not been captured by Razorpay.' });
    }
    if (String(rpPayment?.order_id || '') !== String(razorpay_order_id)) {
      return res.status(400).json({ error: 'Payment does not belong to this order.' });
    }
    if (String(rpPayment?.currency || 'INR').toUpperCase() !== 'INR') {
      return res.status(400).json({ error: 'Payment currency is not INR.' });
    }
    const paidNowPaise = Math.round(Number(rpPayment?.amount || 0));
    if (!paidNowPaise || paidNowPaise <= 0) {
      return res.status(400).json({ error: 'Invalid payment amount' });
    }

    // Fetch Razorpay order BEFORE opening the database transaction so external
    // network latency never pins a DB connection or advisory lock.
    let rzpOrder;
    try {
      rzpOrder = await rzp.orders.fetch(razorpay_order_id);
    } catch (orderErr) {
      console.error('Order binding fetch failed:', orderErr.message);
      return res.status(400).json({
        error: 'Could not verify the payment order. Please start the payment again.',
        code: 'ORDER_VERIFY_FAILED',
      });
    }

    // ── IDEMPOTENCY CHECK: Prevent duplicate payment processing ─────────────
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [razorpay_payment_id]);

    const existingPayment = await checkIdempotency(client, razorpay_payment_id);
    if (existingPayment) {
      await client.query('COMMIT');
      console.log(`⚠️ Payment ${razorpay_payment_id} already processed (idempotent)`);
      return res.json({
        success: true,
        message: 'Payment already processed',
        payment: existingPayment,
        idempotent: true,
      });
    }
    
    // Get batch details
    const batchResult = await client.query(
      `SELECT b.*, c.title as course_title, c.language, c.level
       FROM batches b
       JOIN courses c ON b.course_id = c.id
       WHERE b.id = $1 AND b.tenant_id = $2`,
      [batch_id, tenantIdOf(req.user)]
    );
    
    if (batchResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Batch not found' });
    }
    
    const batch = batchResult.rows[0];

    // ── Bind the Razorpay order to this batch ───────────────────────────────
    // The order created by createBatchOrder carries `notes.batch_id` and the
    // amount that was priced for THAT batch. The verify call used to trust the
    // `batch_id` in the request body, so a student could create a ₹1 order
    // against a cheap batch and then post it here with `batch_id` = a ₹1,00,000
    // batch: the ₹1 was booked against the expensive batch, the student was
    // enrolled in it, and the revenue report for the expensive batch showed a
    // ₹1 collection. Both the batch and the amount are now checked against the
    // order the gateway actually holds.
    let chargeInfo = null;
    let orderUserId = null;
    let lockedEnrollmentPrice = null;
    let lockedPaymentMonths = null;
    try {
      orderUserId = rzpOrder?.notes?.user_id ?? null;
      const orderBatchId = String(rzpOrder?.notes?.batch_id ?? '');
      if (orderBatchId && orderBatchId !== String(batch_id)) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: 'This payment order was created for a different batch. Please start the payment again.',
          code: 'ORDER_BATCH_MISMATCH',
        });
      }
      const orderPaymentType = String(rzpOrder?.notes?.payment_type || '');
      if (orderPaymentType && orderPaymentType !== String(payment_type)) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: 'This payment order was created for a different payment plan. Please start the payment again.',
          code: 'ORDER_PAYMENT_TYPE_MISMATCH',
        });
      }

      // Check existing student enrollment snapshot if payer is already known
      const preUserId = Number(rzpOrder?.notes?.user_id) || (req.user ? req.user.id : null);
      if (preUserId) {
        const preBs = await client.query(
          `SELECT total_course_price, paid_amount, locked_payment_months
             FROM batch_students
            WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3
            LIMIT 1`,
          [batch_id, preUserId, batch.tenant_id || tenantIdOf(req.user)]
        );
        if (preBs.rows[0]) {
          if (parseFloat(preBs.rows[0].total_course_price) > 0) {
            lockedEnrollmentPrice = parseFloat(preBs.rows[0].total_course_price);
          }
          if (parseInt(preBs.rows[0].locked_payment_months, 10) > 0) {
            lockedPaymentMonths = parseInt(preBs.rows[0].locked_payment_months, 10);
          }
        }
      }

      const effectivePrice = lockedEnrollmentPrice || parseFloat(batch.price || 0);
      const totalPaise = toPaise(effectivePrice);
      let expectedBasePaise = totalPaise;
      if (payment_type === 'partial' || payment_type === '50-50') {
        expectedBasePaise = splitInstallments(totalPaise, 2)[0];
      } else if (payment_type === 'monthly') {
        const months = Math.max(1, lockedPaymentMonths || parseInt(batch.payment_months) || 1);
        const parts = splitBatchRupeeInstallments(totalPaise, months);
        let index = Number(rzpOrder?.notes?.installment_index);
        if (!Number.isInteger(index) || index < 0) {
          const noteUserId = Number(rzpOrder?.notes?.user_id);
          const payerId = Number.isFinite(noteUserId) && noteUserId > 0
            ? noteUserId
            : (req.user ? req.user.id : null);
          const paidCountRes = await client.query(
            `SELECT COUNT(*)::int AS cnt FROM payments
              WHERE user_id = $1 AND batch_id = $2 AND tenant_id = $3
                AND payment_type IN ('installment', 'monthly')
                AND payment_status IN ('completed', 'partial')`,
            [payerId, batch_id, tenantIdOf(req.user)]
          );
          index = Math.min(paidCountRes.rows[0]?.cnt || 0, parts.length - 1);
        }
        expectedBasePaise = parts[Math.min(index, parts.length - 1)];
      }

      const orderCharge = resolveChargeFromNotes(rzpOrder?.notes, paidNowPaise);
      if (!orderCharge || orderCharge.base_paise !== expectedBasePaise) {
        // Also allow settled remainder if already partially paid under full settlement
        const orderPaidRemaining = payment_type === 'full' && orderCharge && orderCharge.base_paise <= totalPaise && orderCharge.base_paise > 0;
        if (!orderPaidRemaining) {
          await client.query('ROLLBACK');
          return res.status(400).json({
            error: 'Payment amount does not match this batch. Please start the payment again.',
            code: 'ORDER_AMOUNT_MISMATCH',
          });
        }
      }
      if (Number(rzpOrder?.amount || 0) !== orderCharge.total_payable_paise
          || paidNowPaise !== orderCharge.total_payable_paise) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: 'Payment amount does not match this batch. Please start the payment again.',
          code: 'ORDER_AMOUNT_MISMATCH',
        });
      }
      chargeInfo = orderCharge;
    } catch (orderErr) {
      await client.query('ROLLBACK');
      console.error('Order binding check failed:', orderErr.message);
      return res.status(400).json({
        error: 'Could not verify the payment order. Please start the payment again.',
        code: 'ORDER_VERIFY_FAILED',
      });
    }

    // Determine user. An account may only pay for ITSELF unless it is a
    // privileged payer — previously any authenticated caller could pass an
    // arbitrary `user_id` or `email` and book a paid enrolment (or a free
    // account creation) on behalf of someone else.
    const isPrivilegedPayer = req.user && (req.user.role === 'admin' || req.user.role === 'sub_admin');
    let userId = isPrivilegedPayer ? (provided_user_id || (req.user ? req.user.id : null)) : (req.user ? req.user.id : null);
    let isNewUser = false;

    // If no user, check if we need to create one
    if (!userId && email && isPrivilegedPayer) {
      // Normalize email before lookup/creation
      const normalizedEmail = email.trim().toLowerCase();

      // Check if user exists (case-insensitive). Email is globally unique, so
      // an account that already exists in ANOTHER institute must not be
      // silently enrolled into this one — and the new row must carry the
      // batch's tenant, not the column default.
      const existingUser = await client.query(
        'SELECT id, tenant_id FROM users WHERE LOWER(email) = $1',
        [normalizedEmail]
      );

      if (existingUser.rows.length > 0) {
        if (Number(existingUser.rows[0].tenant_id) !== Number(batch.tenant_id)) {
          await client.query('ROLLBACK');
          return res.status(409).json({
            error: 'This email belongs to an account in another institute.',
            code: 'EMAIL_OTHER_TENANT',
          });
        }
        userId = existingUser.rows[0].id;
      } else {
        // Create new user
        const bcrypt = require('bcryptjs');
        const tempPassword = crypto.randomBytes(9).toString('base64url');
        const hashedPassword = await bcrypt.hash(tempPassword, 10);

        const newUser = await client.query(
          `INSERT INTO users (name, email, password, phone, role, tenant_id)
           VALUES ($1, $2, $3, $4, 'student', $5)
           RETURNING id, name, email`,
          [full_name || 'Student', normalizedEmail, hashedPassword, phone, batch.tenant_id]
        );

        userId = newUser.rows[0].id;
        isNewUser = true;
        req.createdUserCredentials = {
          email: normalizedEmail,
          temporary_password: tempPassword,
        };
      }
    }
    
    if (!userId) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'User identification required' });
    }

    // The order was minted for a specific payer; a different account must not
    // consume it (the notes are server-written, so this is an identity bind,
    // not a client-supplied total).
    if (orderUserId && String(orderUserId) !== 'guest' && String(orderUserId) !== String(userId)) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'This payment order belongs to a different student. Please start the payment again.',
        code: 'ORDER_USER_MISMATCH',
      });
    }

    // ── Core business logic ──────────────────────────────────────────────────
    // Batch price = TOTAL course fee. Units = classes the student can attend.
    // Formula: units_for_this_payment = floor((paidNow / totalCoursePrice) * totalClasses)
    // We NEVER replace existing units — we add only the increment for this payment.
    const totalCoursePrice = lockedEnrollmentPrice || parseFloat(batch.price) || 0;
    const totalClasses = parseInt(batch.total_classes) || 0;

    const basePaidPaise = chargeInfo ? chargeInfo.base_paise : paidNowPaise;
    if (!(basePaidPaise > 0)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Invalid payment amount' });
    }
    const paidNow = fromPaise(basePaidPaise);
    const charge = chargeInfo || legacyQuote(basePaidPaise);

    // Calculate units earned by THIS payment only
    let classes_unlocked = totalClasses;
    if (totalCoursePrice > 0 && totalClasses > 0) {
      classes_unlocked = unlockUnitsForFraction(paidNow, totalCoursePrice, totalClasses);
    } else if (payment_type === 'monthly') {
      const months = Math.max(1, lockedPaymentMonths || parseInt(batch.payment_months) || 1);
      classes_unlocked = Math.round((totalClasses / months) * 100) / 100;
    }

    let batchStudent;

    // ── Record payment record first ──────────────────────────────────────────
    const paymentResult = await client.query(
      `INSERT INTO payments
       (user_id, batch_id, tenant_id, amount, base_amount, convenience_fee, gst_on_fee, total_amount,
        payment_method, payment_status, transaction_id,
        payment_type, classes_unlocked, notes,
        total_fee, paid_amount, due_amount, verified_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, NOW())
       RETURNING *`,
      [
        userId,
        batch_id,
        batch.tenant_id,
        paidNow,
        charge.base_amount,
        charge.convenience_fee,
        charge.gst_on_fee,
        charge.total_payable,
        'razorpay',
        'completed',
        razorpay_payment_id,
        payment_type,
        classes_unlocked,
        `Razorpay Order: ${razorpay_order_id}`,
        totalCoursePrice,
        paidNow, // will be corrected by sync
        0, // will be corrected by sync
      ]
    );

    // ── Create or sync batch_student enrollment ──────────────────────────────
    // Check if already enrolled
    const existingEnrollment = await client.query(
      'SELECT id FROM batch_students WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3',
      [batch_id, userId, batch.tenant_id]
    );

    if (existingEnrollment.rows.length === 0) {
      // Create initial skeleton record locking contract price & monthly terms at enrollment
      const snapMonths = parseInt(batch.payment_months, 10) || 0;
      const snapMonthly = parseFloat(batch.monthly_amount) || 0;
      await client.query(
        `INSERT INTO batch_students
         (batch_id, student_id, tenant_id, enrolled_by, status, access_status, payment_status,
          total_course_price, locked_payment_months, locked_monthly_amount)
         VALUES ($1, $2, $3, $4, 'deactivated', 'locked', 'pending', $5, $6, $7)`,
        [
          batch_id,
          userId,
          batch.tenant_id,
          req.user.id,
          totalCoursePrice,
          snapMonths > 0 ? snapMonths : null,
          snapMonthly > 0 ? snapMonthly : null,
        ]
      );
    }

    // Generate/settle scheduled monthly installments cleanly when paying monthly
    if (payment_type === 'monthly') {
      const months = Math.max(1, lockedPaymentMonths || parseInt(batch.payment_months, 10) || 1);
      const existingInst = await client.query(
        `SELECT id, amount, paid_amount, status FROM fee_installments
          WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3
          ORDER BY installment_number ASC FOR UPDATE`,
        [batch_id, userId, batch.tenant_id]
      );
      if (existingInst.rows.length === 0 && months >= 2 && totalCoursePrice > 0) {
        const parts = splitBatchRupeeInstallments(toPaise(totalCoursePrice), months);
        const startAnchor = new Date();
        const maxDateStr = batch.end_date ? new Date(batch.end_date).toISOString().slice(0, 10) : null;
        for (let idx = 0; idx < parts.length; idx++) {
          const amtRupees = fromPaise(parts[idx]);
          let dueStr = addUtcMonthsClamped(startAnchor, idx).toISOString().slice(0, 10);
          if (maxDateStr && dueStr > maxDateStr) dueStr = maxDateStr;
          const isFirstPaid = idx === 0;
          await client.query(
            `INSERT INTO fee_installments
             (batch_id, student_id, tenant_id, installment_number, amount, paid_amount, due_date,
              grace_period_days, status, paid_at, payment_id, payment_method, notes)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 5, $8, $9, $10, $11, $12)`,
            [
              batch_id,
              userId,
              batch.tenant_id,
              idx + 1,
              amtRupees,
              isFirstPaid ? amtRupees : 0,
              dueStr,
              isFirstPaid ? 'paid' : 'pending',
              isFirstPaid ? new Date() : null,
              isFirstPaid ? paymentResult.rows[0].id : null,
              isFirstPaid ? 'razorpay' : null,
              `Monthly EMI ${idx + 1} of ${parts.length}`,
            ]
          );
        }
      } else if (existingInst.rows.length > 0) {
        await applyPaymentToInstallments(client, {
          batchId: batch_id,
          studentId: userId,
          tenantId: batch.tenant_id,
          paidPaise: basePaidPaise,
          paymentId: paymentResult.rows[0].id,
          paymentMethod: 'razorpay',
          paidAt: new Date(),
        });
      }
    }

    // Now use the central sync service to compute the truth from the ledger (payments table)
    batchStudent = await syncStudentFinancials(client, batch_id, userId);

    // Also create/update legacy enrollments record for backward compat with admin views
    const enrollmentCheck = await client.query(
      'SELECT id FROM enrollments WHERE user_id = $1 AND course_id = $2 AND tenant_id = $3',
      [userId, batch.course_id, batch.tenant_id]
    );

    if (enrollmentCheck.rows.length === 0) {
      await client.query(
        `INSERT INTO enrollments (user_id, course_id, tenant_id, payment_status, payment_amount, payment_date, payment_method, is_active)
         VALUES ($1, $2, $3, $4, $5, NOW(), 'razorpay', true)`,
        [userId, batch.course_id, batch.tenant_id, batchStudent.payment_status, batchStudent.paid_amount]
      );
    } else {
      await client.query(
        `UPDATE enrollments SET
           payment_status = $1,
           payment_amount = COALESCE(payment_amount, 0) + $2,
           payment_date = NOW(),
           payment_method = 'razorpay',
           is_active = true
         WHERE id = $3 AND tenant_id = $4`,
        [batchStudent.payment_status, paidNow, enrollmentCheck.rows[0].id, batch.tenant_id]
      );
    }
    
    // ── Auto-convert demo user to regular student on payment ─────────────────
    // If the paying user is a demo account, promote them to a regular student
    // now that they've made a real payment. This clears the demo expiry and
    // removes the demo flag so they get full access without a time limit.
    let convertedFromDemo = false;
    const demoCheck = await client.query(
      'SELECT is_demo FROM users WHERE id = $1',
      [userId]
    );
    if (demoCheck.rows[0]?.is_demo) {
      await client.query(
        `UPDATE users
         SET is_demo = false,
             demo_expires_at = NULL,
             demo_batch_id = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [userId]
      );
      // Mark the demo request as converted so admin dashboard reflects it.
      //
      // Tenant-scoped: the UPDATE used to carry no tenant predicate, so a
      // payment in institute A also flipped the conversion flag on any lead
      // row in ANY institute that pointed at the same demo account id. The
      // lead row is the CRM's record of who was sold to and by whom, and it
      // must not be edited from another tenant's payment.
      await client.query(
        `UPDATE demo_requests
         SET converted_to_user = true, converted_at = NOW()
         WHERE demo_user_id = $1
           AND tenant_id = $2
           AND (converted_to_user IS NULL OR converted_to_user = false)`,
        [userId, batch.tenant_id ?? 1]
      );
      convertedFromDemo = true;
      console.log(`✅ Demo user ${userId} auto-converted to regular student after payment for batch ${batch_id}`);
    }

    await client.query('COMMIT');

    const { generateToken } = require('../utils/jwt');
    const authToken = isNewUser ? generateToken(userId) : null;

    // After COMMIT and off the money path: notify() swallows its own failures, so
    // an SMTP outage can never delay or roll back a payment that already cleared.
    // Every confirmed payment earns a receipt mail, including part payments where
    // the enrollment confirmation above does not describe what happened.
    await notifyFeeReceipt({
      payment: paymentResult.rows[0],
      tenantId: batch.tenant_id ?? null,
    });

    await notifyEnrollmentConfirmation({
      userId,
      batchId: batch_id,
      batchName: batch.name,
      amountPaid: paidNow,
      classesUnlocked: classes_unlocked,
      batchStudent,
      newAccount: isNewUser,
    });

    res.json({
      success: true,
      message: 'Payment verified and enrollment created successfully',
      payment: paymentResult.rows[0],
      enrollment: {
        batch_student_id: batchStudent.id,
        batch_id: batch_id,
        batch_name: batch.name,
        course_title: batch.course_title,
        total_units: batchStudent.total_units,
        remaining_units: batchStudent.remaining_units,
        classes_unlocked: classes_unlocked
      },
      is_new_user: isNewUser,
      token: authToken,
      credentials: req.createdUserCredentials || null,
      converted_from_demo: convertedFromDemo,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Verify batch payment error:', error);
    res.status(500).json({ error: 'Failed to verify payment: ' + error.message });
  } finally {
    client.release();
  }
};


// Get payment details
exports.getPaymentDetails = async (req, res) => {
  try {
    const { payment_id } = req.params;

    // This used to hand Razorpay any payment id a caller typed in — card last4,
    // customer email and amount for someone else's transaction. The id must
    // exist in our ledger for this user unless the caller is privileged.
    const isPrivilegedCaller = req.user.role === 'admin' || req.user.role === 'sub_admin';
    // "Privileged" is a role inside ONE institute. An admin of institute B has no
    // business pulling institute A's card last4 from Razorpay, so staff still have
    // to point at a row in their own ledger — the check is the same for everyone,
    // only the predicate differs.
    const owned = isPrivilegedCaller
      ? await pool.query(
          `SELECT id FROM payments
            WHERE (transaction_id = $1 OR CAST(id AS TEXT) = $1) AND tenant_id = $2`,
          [payment_id, tenantIdOf(req.user)]
        )
      : await pool.query(
          'SELECT id FROM payments WHERE transaction_id = $1 AND user_id = $2 AND tenant_id = $3',
          [payment_id, req.user.id, tenantIdOf(req.user)]
        );
    if (owned.rows.length === 0) {
      return res.status(404).json({ error: 'Payment not found' });
    }

        const rzp = getRazorpay();
    if (!rzp) return res.status(503).json({ error: 'Payments are not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to enable payments.' });
    const payment = await rzp.payments.fetch(payment_id);
    
    res.json({ payment });
  } catch (error) {
    console.error('Get payment details error:', error);
    res.status(500).json({ error: 'Failed to fetch payment details' });
  }
};

const { verifyRazorpaySignature } = require('../utils/webhookSignature');

/** The middleware parses JSON, but a direct controller call may not have. */
function readWebhookBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  if (Buffer.isBuffer(req.rawBody) || typeof req.rawBody === 'string') {
    try {
      return JSON.parse(req.rawBody.toString());
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Book (or reconcile) a gateway-captured payment from a webhook payload.
 *
 * The browser normally calls /verify-* immediately after checkout, but a
 * closed tab leaves the money captured with no ledger row — and no course
 * credit. This is the recovery path.
 *
 * The attributed breakdown comes from the order notes the server wrote at
 * order time (Razorpay does not copy order notes onto the payment entity).
 * `amount` on the ledger row is the BASE amount, so the convenience fee and
 * GST can never buy class units; the financial sync is then called exactly as
 * the verify endpoints call it.
 *
 * Idempotent: keyed on the gateway payment id under the same advisory lock the
 * verify endpoints use, so a webhook racing a verify cannot double-book.
 */
async function bookWebhookCapture(payload, rzp) {
  if (!payload?.id) return 'ignored';

  let notes = (payload.notes && typeof payload.notes === 'object') ? { ...payload.notes } : {};
  if (rzp && payload.order_id) {
    try {
      const order = await rzp.orders.fetch(payload.order_id);
      if (order && Number(order.amount) !== Number(payload.amount)) {
        console.error(`Webhook capture ${payload.id}: order amount ${order.amount} != captured ${payload.amount}`);
        return 'amount_mismatch';
      }
      notes = { ...(order?.notes || {}), ...notes };
    } catch (orderErr) {
      // Keep going with payment notes: the ledger row (if any) is already
      // attributable, and refusing here would make Razorpay retry forever.
      console.error('Webhook order fetch failed:', orderErr.message);
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [payload.id]);

    const existing = await client.query(
      `SELECT id, user_id, batch_id, amount, payment_status
         FROM payments WHERE transaction_id = $1 FOR UPDATE`,
      [payload.id]
    );

    if (existing.rows.length > 0) {
      const row = existing.rows[0];
      if (row.payment_status !== 'pending') {
        await client.query('COMMIT');
        return 'already_recorded';
      }
      // A pending row was written by an earlier path; the capture completes
      // it. Itemise it from the server-written order notes (only when its
      // credit amount matches the notes, so a legacy gross row is not
      // reinterpreted), then complete it.
      const capturedPaise = Math.round(Number(payload.amount) || 0);
      const charge = resolveChargeFromNotes(notes, capturedPaise);
      const rowAmountPaise = toPaise(row.amount);
      if (charge && charge.total_payable_paise === capturedPaise && charge.base_paise === rowAmountPaise) {
        await client.query(
          `UPDATE payments
              SET payment_status = 'completed',
                  verified_at = COALESCE(verified_at, NOW()),
                  base_amount = $2,
                  convenience_fee = $3,
                  gst_on_fee = $4,
                  total_amount = $5
            WHERE id = $1`,
          [row.id, charge.base_amount, charge.convenience_fee, charge.gst_on_fee, charge.total_payable]
        );
      } else {
        await client.query(
          `UPDATE payments
              SET payment_status = 'completed',
                  verified_at = COALESCE(verified_at, NOW())
            WHERE id = $1`,
          [row.id]
        );
      }
      if (row.batch_id && row.user_id) {
        await syncStudentFinancials(client, row.batch_id, row.user_id);
      }
      await client.query('COMMIT');
      return 'reconciled';
    }

    // No ledger row at all: the order notes are the only server-written
    // attribution available. Never guess a batch or a student.
    const batchId = parseInt(notes.batch_id, 10);
    const studentId = parseInt(notes.user_id ?? notes.student_id, 10);
    if (!Number.isInteger(batchId) || batchId <= 0 || !Number.isInteger(studentId) || studentId <= 0) {
      await client.query('ROLLBACK');
      console.error(`Webhook capture ${payload.id}: no batch/student attribution in notes`);
      return 'unattributed';
    }

    const batchRes = await client.query(
      'SELECT id, price, total_classes, tenant_id FROM batches WHERE id = $1 AND deleted_at IS NULL',
      [batchId]
    );
    if (batchRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return 'batch_not_found';
    }
    const batch = batchRes.rows[0];
    const tenantId = Number(batch.tenant_id) || 1;

    const payerRes = await client.query('SELECT tenant_id FROM users WHERE id = $1', [studentId]);
    if (payerRes.rows.length === 0 || (Number(payerRes.rows[0].tenant_id) || 1) !== tenantId) {
      await client.query('ROLLBACK');
      return 'payer_not_found';
    }

    const capturedPaise = Math.round(Number(payload.amount) || 0);
    const charge = resolveChargeFromNotes(notes, capturedPaise);
    if (!charge || charge.total_payable_paise !== capturedPaise) {
      await client.query('ROLLBACK');
      console.error(`Webhook capture ${payload.id}: charge breakdown could not be reconciled`);
      return 'unreconciled';
    }

    const baseRupees = charge.base_amount;
    // Prefer any existing locked enrollment price on re-payments
    const existingEnr = await client.query(
      'SELECT total_course_price FROM batch_students WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3',
      [batchId, studentId, tenantId]
    );
    const lockedBsPrice = existingEnr.rows[0] ? parseFloat(existingEnr.rows[0].total_course_price) : 0;
    const batchPrice = (lockedBsPrice > 0 ? lockedBsPrice : parseFloat(batch.price)) || 0;
    const totalClasses = parseInt(batch.total_classes, 10) || 0;
    const classesUnlocked = unlockUnitsForFraction(baseRupees, batchPrice, totalClasses);

    // A first payment for a batch the student was not yet enrolled in still
    // needs an enrollment row locking contract price for the sync to update.
    await client.query(
      `INSERT INTO batch_students
         (batch_id, student_id, tenant_id, status, access_status, payment_status, total_course_price)
       VALUES ($1, $2, $3, 'deactivated', 'locked', 'pending', $4)
       ON CONFLICT (batch_id, student_id) DO NOTHING`,
      [batchId, studentId, tenantId, batchPrice]
    );

    const inserted = await client.query(
      `INSERT INTO payments
         (user_id, batch_id, tenant_id, amount, base_amount, convenience_fee, gst_on_fee, total_amount,
          payment_method, payment_status, transaction_id, payment_type, classes_unlocked, notes,
          total_fee, paid_amount, due_amount, verified_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'razorpay', 'completed', $9, $10, $11, $12, $13, $4, 0, NOW())
       ON CONFLICT (transaction_id) DO NOTHING
       RETURNING id`,
      [
        studentId,
        batchId,
        tenantId,
        baseRupees,
        charge.base_amount,
        charge.convenience_fee,
        charge.gst_on_fee,
        charge.total_payable,
        payload.id,
        String(notes.payment_type || 'installment'),
        classesUnlocked,
        `Razorpay webhook capture: ${payload.order_id || ''}`,
        batchPrice,
      ]
    );

    if (inserted.rows.length === 0) {
      await client.query('COMMIT');
      return 'already_recorded';
    }

    // A scheduled installment or payment link paid through the gateway is settled too,
    // so the grace/overdue ledger and payment_links state never drift on closed tabs.
    if (notes.installment_id) {
      const installmentId = parseInt(notes.installment_id, 10);
      if (Number.isInteger(installmentId) && installmentId > 0) {
        await client.query(
          `UPDATE fee_installments
              SET status = 'paid', paid_amount = amount, paid_at = NOW(), payment_id = $1, payment_method = 'razorpay'
            WHERE id = $2 AND student_id = $3 AND tenant_id = $4 AND status <> 'paid'`,
          [inserted.rows[0].id, installmentId, studentId, tenantId]
        );
      }
    } else if (notes.payment_type === 'installment') {
      await applyPaymentToInstallments(client, {
        batchId,
        studentId,
        tenantId,
        paidPaise: toPaise(baseRupees),
        paymentId: inserted.rows[0].id,
        paymentMethod: 'razorpay',
        paidAt: new Date(),
      });
    }

    if (notes.payment_link_id) {
      const linkId = parseInt(notes.payment_link_id, 10);
      if (Number.isInteger(linkId) && linkId > 0) {
        await client.query(
          `UPDATE payment_links
              SET status = 'paid', paid_at = COALESCE(paid_at, NOW()),
                  razorpay_payment_id = $1, payment_id = $2
            WHERE id = $3 AND tenant_id = $4 AND status = 'active'`,
          [payload.id, inserted.rows[0].id, linkId, tenantId]
        );
      }
    }

    // The ledger row's `amount` is the base, so this credits the course fee
    // only. The platform fee never buys a class.
    await syncStudentFinancials(client, batchId, studentId);
    await client.query('COMMIT');
    return 'booked';
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// Webhook handler for Razorpay events
exports.handleWebhook = async (req, res) => {
  try {
    const webhookSignature = req.headers['x-razorpay-signature'];
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

    // Razorpay signs the RAW request bytes. Verifying against
    // JSON.stringify(req.body) is not the same string, and with the secret
    // unset createHmac('sha256','') used to throw a 500 for every delivery —
    // so webhooks silently never worked. Fail closed and say why.
    if (!webhookSecret) {
      console.error('RAZORPAY_WEBHOOK_SECRET is not configured — rejecting webhook delivery');
      return res.status(503).json({ error: 'Webhook verification is not configured' });
    }
    if (!webhookSignature) {
      return res.status(400).json({ error: 'Missing webhook signature' });
    }

    if (!verifyRazorpaySignature(req.rawBody, webhookSignature, webhookSecret)) {
      return res.status(400).json({ error: 'Invalid webhook signature' });
    }

    const body = readWebhookBody(req);
    if (!body) {
      return res.status(400).json({ error: 'Invalid webhook body' });
    }

    const event = body.event;
    const payload = body.payload?.payment?.entity;

    // Handle different events
    switch (event) {
      case 'payment.captured': {
        // Gateway-authoritative completion. Books a missing ledger row (tab
        // closed before verify) with the same base + fee + GST breakdown the
        // order carried, then runs the normal financial sync. Idempotent for
        // every replay and for a webhook racing the verify call.
        const outcome = await bookWebhookCapture(payload, getRazorpay());
        console.log(`Payment captured: ${payload?.id} (${outcome})`);
        break;
      }

      case 'payment.failed': {
        if (!payload?.id) break;
        // Only a still-pending attempt may fail. A later/replayed failure
        // event must not demote a payment that has already been captured and
        // booked — that would erase a paid enrollment from the ledger.
        const failed = await pool.query(
          `UPDATE payments
              SET payment_status = 'failed'
            WHERE transaction_id = $1
              AND payment_status = 'pending'
            RETURNING id`,
          [payload.id]
        );
        console.log(`Payment failed: ${payload.id}`, failed.rows.length ? '(marked failed)' : '(ignored: not pending)');
        break;
      }

      default:
        console.log('Unhandled event:', event);
    }

    res.json({ status: 'ok' });
  } catch (error) {
    console.error('Webhook error:', error);
    res.status(500).json({ error: 'Webhook processing failed' });
  }
};

/**
 * Reconcile a refund whose intent was already committed but whose gateway call
 * failed. This runs in its OWN transaction — rolling back the intent would
 * erase the evidence that a refund was attempted. If the update itself fails,
 * the row stays `refund_pending`, which is a visible, reconcilable state.
 */
async function failRefundIntent(client, intentId, detail) {
  let begun = false;
  try {
    await client.query('BEGIN');
    begun = true;
    await client.query(
      `UPDATE payment_audit_log
          SET new_status = 'refund_failed',
              notes = COALESCE(notes, '') || ' | ' || $1
        WHERE id = $2 AND action = 'REFUND_INTENT' AND new_status = 'refund_pending'`,
      [`Gateway rejected the refund: ${detail}`, intentId]
    );
    await client.query('COMMIT');
  } catch (error) {
    if (begun) {
      try { await client.query('ROLLBACK'); } catch { /* nothing to roll back */ }
    }
    throw error;
  }
}

// Refund payment
exports.refundPayment = async (req, res) => {
  const client = await pool.connect();

  try {
    const { payment_id, amount, reason } = req.body;

    // Only the institute owner can refund. requireAdminOnly/isAdminOnly is the
    // same rule the route guards use — authorize('admin') would not have
    // blocked a sub_admin, because that helper maps sub_admin onto admin.
    if (!isAdminOnly(req.user)) {
      return res.status(403).json({
        error: 'Access denied. This action is restricted to the institute owner (admin).',
        code: 'ADMIN_ONLY',
      });
    }

    if (!payment_id) {
      return res.status(400).json({ error: 'payment_id is required' });
    }

    await client.query('BEGIN');

    // Get original payment details — locked, so a second refund click (or a
    // retry after a failure) cannot refund the same payment twice.
    const paymentRes = await client.query(
      // Tenant-scoped: the refund pushes money back through the SHARED
      // Razorpay merchant account, so an admin of institute A could refund
      // institute B's payment — institute B's money goes back and B's ledger
      // then shows the student as refunded. The row is locked for the duration.
      'SELECT * FROM payments WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
      [payment_id, tenantIdOf(req.user)]
    );

    if (paymentRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Payment not found' });
    }

    const originalPayment = paymentRes.rows[0];

    if (originalPayment.payment_status !== 'completed' && originalPayment.payment_status !== 'partial') {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: `A '${originalPayment.payment_status}' payment cannot be refunded.`,
      });
    }

    // Refund amount is resolved server-side from the ledger, never from the
    // caller's float. Prior partial refunds reduce the remaining refundable
    // amount; without that, a cash payment could be refunded twice.
    const paidPaise = toPaise(originalPayment.amount);
    const priorRefunds = await client.query(
      `SELECT COALESCE(SUM(ABS(amount)), 0) AS refunded
         FROM payments
        WHERE tenant_id = $1 AND payment_type = 'refund'
          AND transaction_id LIKE $2`,
      [tenantIdOf(req.user), `rfnd_${payment_id}_%`]
    );
    const alreadyRefundedPaise = toPaise(priorRefunds.rows[0]?.refunded || 0);

    // An intent is committed BEFORE the gateway is called (see below), so the
    // original row lock is no longer held while the money moves. Count those
    // pending intents here to preserve the old "never refund twice" guard:
    // `payment_audit_log` has no tenant column, but payment_id is a global
    // serial and the user id is pinned too, so this cannot cross tenants.
    const pendingIntents = await client.query(
      `SELECT COALESCE(SUM(ABS(new_amount)), 0) AS pending
         FROM payment_audit_log
        WHERE payment_id = $1
          AND user_id = $2
          AND action = 'REFUND_INTENT'
          AND new_status = 'refund_pending'`,
      [payment_id, originalPayment.user_id]
    );
    const committedRefundPaise = alreadyRefundedPaise
      + toPaise(pendingIntents.rows[0]?.pending || 0);
    const remainingPaise = paidPaise - committedRefundPaise;
    if (remainingPaise <= 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'This payment has already been fully refunded.' });
    }

    // `amount: 0` is falsy; the old check treated it as "refund everything".
    const requestedPaise = (amount === undefined || amount === null || amount === '')
      ? remainingPaise
      : toPaise(amount);
    if (!(requestedPaise > 0) || requestedPaise > remainingPaise) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: `Refund amount must be between ₹0.01 and ₹${fromPaise(remainingPaise).toFixed(2)}.`,
      });
    }

    // Only a real Razorpay payment can be pushed back through the gateway;
    // cash/bank receipts are refunded in the ledger alone.
    const isGatewayPayment =
      originalPayment.payment_method === 'razorpay' &&
      typeof originalPayment.transaction_id === 'string' &&
      originalPayment.transaction_id.startsWith('pay_');

    let refund = null;
    let intentId = null;
    if (isGatewayPayment) {
      const rzp = getRazorpay();
      if (!rzp) {
        await client.query('ROLLBACK');
        return res.status(503).json({ error: 'Payments are not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to enable payments.' });
      }

      // ── REFUND INTENT (F-18 / R-06) ───────────────────────────────────────
      // The gateway call used to sit between BEGIN and COMMIT: a DB failure
      // later in this handler rolled back the ledger AFTER the money had
      // moved. Record the intent in the existing `payment_audit_log` (no new
      // table or migration), COMMIT it, and only then ask Razorpay to move
      // money. If the DB fails before that COMMIT, the gateway is never
      // called; if the gateway fails afterwards, the compensating update below
      // leaves a reconcilable `refund_failed` intent behind.
      const intentRes = await client.query(
        `INSERT INTO payment_audit_log
           (payment_id, user_id, batch_id, action, old_status, new_status,
            old_amount, new_amount, performed_by, notes)
         VALUES ($1, $2, $3, 'REFUND_INTENT', $4, 'refund_pending', $5, $6, $7, $8)
         RETURNING id`,
        [
          payment_id,
          originalPayment.user_id,
          originalPayment.batch_id,
          originalPayment.payment_status,
          originalPayment.amount,
          -fromPaise(requestedPaise),
          req.user.id,
          JSON.stringify({
            tenant_id: tenantIdOf(req.user),
            amount_paise: requestedPaise,
            original_transaction_id: originalPayment.transaction_id,
            reason: reason || null,
          }),
        ]
      );
      intentId = intentRes.rows[0]?.id ?? null;
      await client.query('COMMIT');

      try {
        refund = await rzp.payments.refund(originalPayment.transaction_id, {
          amount: requestedPaise,
          speed: 'optimum',
          notes: { reason: reason || 'Refunded by administrator', refunded_by: String(req.user.id) },
        });
      } catch (gatewayError) {
        // A definitive rejection means the gateway refused before moving money.
        // A timeout/network error is ambiguous: Razorpay may still have processed
        // the refund, so the intent MUST stay refund_pending to block a second
        // attempt and be reconciled against the gateway later.
        const detail = gatewayError.error?.description || gatewayError.message;
        const gatewayStatus = Number(gatewayError.statusCode || gatewayError.httpStatusCode || gatewayError.status || 0);
        const gatewayCode = String(gatewayError.error?.code || gatewayError.code || '').toUpperCase();
        const transportLike = /timeout|timed out|econn|enotfound|socket|network|aborted|etimedout/i
          .test(String(gatewayError.message || ''));
        const definitive = (!transportLike && gatewayStatus >= 400 && gatewayStatus < 500)
          || /BAD_REQUEST|VALIDATION|INVALID|INSUFFICIENT|ALREADY_REFUNDED/i.test(gatewayCode);
        console.error(`Razorpay refund ${definitive ? 'rejected' : 'outcome uncertain'}:`, gatewayError.message);

        if (definitive && intentId != null) {
          try {
            await failRefundIntent(client, intentId, detail);
          } catch (reconcileError) {
            console.error(
              `Could not reconcile refund intent ${intentId} — it remains refund_pending and needs review:`,
              reconcileError.message
            );
          }
        }
        if (!definitive) {
          return res.status(502).json({
            error: 'Refund could not be confirmed with Razorpay and may have been processed. '
              + 'It is recorded as pending and must be reconciled before retrying: ' + detail,
          });
        }
        return res.status(502).json({
          error: 'Razorpay rejected the refund and no money was moved: ' + detail,
        });
      }

      // The intent is safely committed; open a fresh transaction for the
      // actual ledger. If anything here fails the intent stays pending, so a
      // gateway success with a failed DB write is still reconcilable.
      await client.query('BEGIN');
    }

    // ── LEDGER ───────────────────────────────────────────────────────────────
    // A PARTIAL refund used to flip the whole row to 'refunded'. The financial
    // recompute sums only rows with status 'completed'/'partial', so refunding
    // ₹1 of a ₹10 000 payment wiped the entire ₹10 000 from the ledger: the
    // student lost every class they had paid for and their invoice flipped to
    // "₹10 000 due".
    //
    // Refunds are now recorded as their own NEGATIVE ledger row and the
    // original charge is left alone, which is how a partial refund has to be
    // accounted for. The recompute sums `payment_status IN ('completed',
    // 'partial')` plus `payment_type = 'refund'`, so the net is right.
    //
    // A FULL refund keeps the old shape (the original row is marked
    // 'refunded' and drops out of the sum) so that installs which already have
    // fully-refunded rows keep behaving exactly as before.
    const isFullRefund = requestedPaise === paidPaise;
    const refundNote = `${reason ? reason + ' — ' : ''}Refunded ₹${fromPaise(requestedPaise).toFixed(2)}` +
      (refund?.id ? ` (Razorpay ${refund.id})` : ' (ledger only)');

    if (isFullRefund) {
      // `payments` has no `updated_at` column (see 000_complete_schema.sql) —
      // writing one used to throw here AFTER the gateway refund, rolling the
      // ledger back while the money had already left.
      await client.query(
        `UPDATE payments SET
           payment_status = 'refunded',
           payment_notes = COALESCE(payment_notes, '') || ' | ' || $1,
           payment_date = payment_date
         WHERE id = $2 AND tenant_id = $3`,
        [refundNote, payment_id, tenantIdOf(req.user)]
      );
    } else {
      // Partial: keep the original charge intact, subtract the refunded part.
      //
      // The unit reversal is proportional to the money REFUNDED against the
      // money CHARGED, applied to the units that charge granted. The previous
      // formula divided by the whole course fee, so refunding half of a
      // half-payment removed only a quarter of its units.
      const chargedRupees = fromPaise(paidPaise);
      const grantedUnits = Number(originalPayment.classes_unlocked) || 0;
      const refundedRupees = fromPaise(requestedPaise);
      const refundedUnits = chargedRupees > 0
        ? Math.round((refundedRupees / chargedRupees) * grantedUnits * 100) / 100
        : 0;

      await client.query(
        `UPDATE payments SET
           payment_notes = COALESCE(payment_notes, '') || ' | ' || $1,
           payment_date = payment_date
         WHERE id = $2 AND tenant_id = $3`,
        [refundNote, payment_id, tenantIdOf(req.user)]
      );

      await client.query(
        `INSERT INTO payments
           (user_id, batch_id, course_id, tenant_id, amount, base_amount, convenience_fee, gst_on_fee, total_amount,
            payment_method, payment_status, transaction_id, payment_type, classes_unlocked, notes, verified_at)
         VALUES ($1, $2, $3, $4, $5, $5, 0, 0, $5, $6, 'refunded', $7, 'refund', $8, $9, NOW())`,
        [
          originalPayment.user_id,
          originalPayment.batch_id,
          originalPayment.course_id,
          originalPayment.tenant_id,
          -refundedRupees,
          originalPayment.payment_method,
          `rfnd_${payment_id}_${Date.now()}`,
          -refundedUnits,
          refundNote,
        ]
      );
    }

    // ── SYNCHRONIZE FINANCIALS ──────────────────────────────────────────────
    // Recompute all totals from payment ledger (this handles unit calculation)
    if (originalPayment.batch_id && originalPayment.user_id) {
      const recomputed = await recomputeStudentFinancials(client, originalPayment.batch_id, originalPayment.user_id);
      const netPaid = Number(recomputed?.paid_amount);
      if (typeof reconcileInstallmentsToNetPaid === 'function') {
        await reconcileInstallmentsToNetPaid(client, {
          batchId: originalPayment.batch_id,
          studentId: originalPayment.user_id,
          tenantId: originalPayment.tenant_id || tenantIdOf(req.user),
          netPaidPaise: Number.isFinite(netPaid) ? Math.max(0, Math.round(netPaid * 100)) : 0,
        });
      }

      const updatedBatchStudent = await syncStudentFinancials(
        client,
        originalPayment.batch_id,
        originalPayment.user_id
      );

      console.log(
        `💰 Refund processed — payment ${payment_id}, ` +
        `student ${originalPayment.user_id}, batch ${originalPayment.batch_id}: ` +
        `paid ₹${updatedBatchStudent.paid_amount}, due ₹${updatedBatchStudent.due_amount}, ` +
        `status=${updatedBatchStudent.payment_status}`
      );
    }

    // Close out the intent in the SAME transaction as the ledger write. If the
    // ledger fails, the row stays refund_pending — the money may have moved, so
    // that is the state an operator must reconcile, not a silent success.
    if (isGatewayPayment && intentId != null) {
      await client.query(
        `UPDATE payment_audit_log
            SET new_status = 'refund_completed',
                notes = COALESCE(notes, '') || ' | ' || $1
          WHERE id = $2 AND action = 'REFUND_INTENT' AND new_status = 'refund_pending'`,
        [refund?.id ? `Razorpay refund ${refund.id}` : 'Gateway refund completed', intentId]
      );
    }

    await client.query('COMMIT');

    // Invalidate cache
    const cache = require('../utils/cache');
    cache.invalidate(`student-batches:${originalPayment.user_id}`);
    cache.invalidate(`my-classes:${originalPayment.user_id}`);

    res.json({
      success: true,
      message: refund
        ? 'Refund processed successfully'
        : 'Refund recorded in the ledger (no gateway transaction involved)',
      refund,
      gateway_refund_pending: isGatewayPayment && refund && refund.status !== 'processed',
      refunded_amount: fromPaise(requestedPaise),
      payment_id,
    });
  } catch (error) {
    // There may be no transaction left to roll back (the DB may have failed
    // before BEGIN, or the intent commit may already have succeeded). A failed
    // ROLLBACK must not mask the 500 response.
    try { await client.query('ROLLBACK'); } catch { /* nothing to roll back */ }
    console.error('Refund error:', error);
    res.status(500).json({ error: 'Failed to process refund' });
  } finally {
    client.release();
  }
};

// Create Razorpay order for existing installment/part payment
exports.createInstallmentOrder = async (req, res) => {
  try {
    const { batch_id, amount } = req.body;
    const userId = req.user.id;

    if (!batch_id) {
      return res.status(400).json({ error: 'batch_id is required' });
    }
    const requestedAmount = Number(String(amount).replace(/,/g, '').trim());
    if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
      return res.status(400).json({ error: 'Valid amount is required' });
    }
    const basePaise = toPaise(requestedAmount);

    // Get batch and enrollment details to verify
    const enrollResult = await pool.query(
      `SELECT bs.*, b.price as batch_price, b.total_classes, c.title as course_title, c.language
       FROM batch_students bs
       JOIN batches b ON bs.batch_id = b.id
       JOIN courses c ON b.course_id = c.id
       WHERE bs.batch_id = $1 AND bs.student_id = $2 AND bs.tenant_id = $3
         AND b.tenant_id = $3`,
      [batch_id, userId, tenantIdOf(req.user)]
    );

    if (enrollResult.rows.length === 0) {
      return res.status(404).json({ error: 'Enrollment not found' });
    }

    const enrollment = enrollResult.rows[0];

    // The amount the student may pay is bounded by the ledger, not by the
    // browser. Same recompute as the quote endpoint, so a client cannot pay
    // ₹1 on a ₹1,00,000 batch and cannot overpay the outstanding balance.
    const financials = await recomputeStudentFinancials(pool, batch_id, userId);
    const outstandingPaise = toPaise(financials.due_amount);
    if (outstandingPaise <= 0) {
      return res.status(400).json({ error: 'There is no outstanding balance for this batch.' });
    }
    const minimumAmount = getMinimumAmount(financials.due_amount);
    if (basePaise < toPaise(minimumAmount)) {
      return res.status(400).json({ error: `The minimum part payment is ₹${minimumAmount.toFixed(2)}.` });
    }
    if (basePaise > outstandingPaise) {
      return res.status(400).json({
        error: `The amount exceeds the outstanding balance of ₹${fromPaise(outstandingPaise).toFixed(2)}.`,
      });
    }

    // Server-computed gross: base + convenience fee + GST.
    const quote = computeChargeQuote(fromPaise(basePaise));

    // Create Razorpay order
    const options = {
      amount: quote.total_payable_paise,
      currency: 'INR',
      receipt: `inst_${batch_id}_${Date.now()}`,
      notes: {
        batch_id: batch_id.toString(),
        user_id: userId.toString(),
        payment_type: 'installment',
        course_title: enrollment.course_title,
        language: enrollment.language,
        ...chargeNotes(quote),
      },
    };

    const rzp = getRazorpay();
    if (!rzp) return res.status(503).json({ error: 'Payments are not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to enable payments.' });
    const order = await rzp.orders.create(options);

    res.json({
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      key_id: process.env.RAZORPAY_KEY_ID,
      batch_id: batch_id,
      course_title: enrollment.course_title,
      base_amount: quote.base_amount,
      convenience_fee: quote.convenience_fee,
      gst_on_fee: quote.gst_on_fee,
      total_amount: quote.total_payable,
      charge_rate_percent: quote.charge_rate_percent,
      gst_percent: quote.gst_percent,
    });
  } catch (error) {
    console.error('Create installment order error:', error);
    res.status(500).json({ error: 'Failed to create payment order' });
  }
};

// Verify installment payment and record
exports.verifyInstallmentPayment = async (req, res) => {
  let client = null;

  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      batch_id
    } = req.body;

    const userId = req.user.id;

    // Verify signature
    const rzp = getRazorpay();
    if (!rzp) {
      return res.status(503).json({ error: 'Payments are not configured. Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to enable payments.' });
    }

    const sign = `${razorpay_order_id}|${razorpay_payment_id}`;
    const expectedSign = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(sign)
      .digest('hex');
    const expectedBuf = Buffer.from(expectedSign, 'utf8');
    const receivedBuf = Buffer.from(String(razorpay_signature || ''), 'utf8');
    if (expectedBuf.length !== receivedBuf.length || !crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
      return res.status(400).json({ error: 'Invalid payment signature' });
    }

    // Fetch payment & order BEFORE checking out a DB connection
    const rpPayment = await rzp.payments.fetch(razorpay_payment_id);
    if (rpPayment?.status !== 'captured') {
      return res.status(400).json({ error: 'Payment has not been captured by Razorpay.' });
    }
    if (String(rpPayment?.order_id || '') !== String(razorpay_order_id)) {
      return res.status(400).json({ error: 'Payment does not belong to this order.' });
    }
    if (String(rpPayment?.currency || 'INR').toUpperCase() !== 'INR') {
      return res.status(400).json({ error: 'Payment currency is not INR.' });
    }
    const paidNowPaise = Math.round(Number(rpPayment?.amount || 0));
    if (!paidNowPaise || paidNowPaise <= 0) {
      return res.status(400).json({ error: 'Invalid payment amount' });
    }

    let rzpOrder;
    try {
      rzpOrder = await rzp.orders.fetch(razorpay_order_id);
    } catch (orderErr) {
      console.error('Installment order fetch failed:', orderErr.message);
      return res.status(502).json({ error: 'Could not confirm the payment order with Razorpay. Please retry.' });
    }
    if (Number(rzpOrder?.amount || 0) !== paidNowPaise) {
      return res.status(400).json({ error: 'Payment amount does not match the order.' });
    }
    const orderNotes = rzpOrder?.notes || {};
    if (orderNotes.batch_id && String(orderNotes.batch_id) !== String(batch_id)) {
      return res.status(400).json({ error: 'This payment order was created for a different batch.' });
    }
    if (orderNotes.user_id && String(orderNotes.user_id) !== String(userId)) {
      return res.status(403).json({ error: 'This payment order belongs to a different student.' });
    }
    if (orderNotes.payment_type && String(orderNotes.payment_type) !== 'installment') {
      return res.status(400).json({ error: 'This payment order is not a part payment.' });
    }

    const orderCharge = resolveChargeFromNotes(orderNotes, paidNowPaise);
    if (!orderCharge || orderCharge.total_payable_paise !== paidNowPaise) {
      return res.status(400).json({ error: 'Could not reconcile the payment charges. Please start the payment again.' });
    }
    const basePaidPaise = orderCharge.base_paise;
    if (!(basePaidPaise > 0)) {
      return res.status(400).json({ error: 'Invalid payment amount' });
    }

    client = await pool.connect();
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [razorpay_payment_id]);

    const existingPayment = await checkIdempotency(client, razorpay_payment_id);
    if (existingPayment) {
      await client.query('COMMIT');
      return res.json({
        success: true,
        message: 'Payment already processed',
        payment: existingPayment,
        idempotent: true
      });
    }

    // Get batch & enrollment details
    const enrollResult = await client.query(
      `SELECT bs.*, b.price as batch_price, b.total_classes, b.tenant_id AS batch_tenant_id,
              c.title as course_title, c.language
       FROM batch_students bs
       JOIN batches b ON bs.batch_id = b.id
       JOIN courses c ON b.course_id = c.id
       WHERE bs.batch_id = $1 AND bs.student_id = $2 AND bs.tenant_id = $3
         AND b.tenant_id = $3`,
      [batch_id, userId, tenantIdOf(req.user)]
    );

    if (enrollResult.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Enrollment not found' });
    }

    const enrollment = enrollResult.rows[0];
    const totalCoursePrice = (parseFloat(enrollment.total_course_price) > 0
      ? parseFloat(enrollment.total_course_price)
      : parseFloat(enrollment.batch_price)) || 0;
    const totalClasses = parseInt(enrollment.total_classes) || 0;

    // Serialise verifies for this student/batch so two different orders cannot
    // both pass the outstanding check before either inserts.
    await client.query(
      `SELECT id FROM batch_students
        WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3
        FOR UPDATE`,
      [batch_id, userId, enrollment.batch_tenant_id]
    );

    // The base portion is what settles the course fee. Re-check it against the
    // ledger under the transaction so a second order cannot overpay.
    const financials = await recomputeStudentFinancials(client, batch_id, userId);
    const outstandingPaise = toPaise(financials.due_amount);
    if (basePaidPaise > outstandingPaise) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: `This payment would exceed the outstanding balance of ₹${fromPaise(outstandingPaise).toFixed(2)}.`,
      });
    }

    const paidNow = fromPaise(basePaidPaise);
    const classes_unlocked = totalClasses > 0 && totalCoursePrice > 0
      ? unlockUnitsForFraction(paidNow, totalCoursePrice, totalClasses)
      : totalClasses;

    // Record payment record. `amount` is the BASE — the only part that counts
    // toward the course fee; the gross capture is preserved in total_amount.
    const paymentResult = await client.query(
      `INSERT INTO payments
       (user_id, batch_id, tenant_id, amount, base_amount, convenience_fee, gst_on_fee, total_amount,
        payment_method, payment_status, transaction_id,
        payment_type, classes_unlocked, notes,
        total_fee, paid_amount, due_amount, verified_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, NOW())
       RETURNING *`,
      [
        userId,
        batch_id,
        enrollment.batch_tenant_id,
        paidNow,
        orderCharge.base_amount,
        orderCharge.convenience_fee,
        orderCharge.gst_on_fee,
        orderCharge.total_payable,
        'razorpay',
        'completed',
        razorpay_payment_id,
        'installment',
        classes_unlocked,
        `Razorpay Installment: ${razorpay_order_id}`,
        totalCoursePrice,
        paidNow,
        0
      ]
    );

    await applyPaymentToInstallments(client, {
      batchId: batch_id,
      studentId: userId,
      tenantId: enrollment.batch_tenant_id,
      paidPaise: basePaidPaise,
      paymentId: paymentResult.rows[0].id,
      paymentMethod: 'razorpay',
      paidAt: new Date(),
    });

    // Sync financials
    const batchStudent = await syncStudentFinancials(client, batch_id, userId);

    // Update legacy enrollments table for compatibility
    await client.query(
      `UPDATE enrollments SET
         payment_status = $1,
         payment_amount = COALESCE(payment_amount, 0) + $2,
         payment_date = NOW(),
         payment_method = 'razorpay',
         is_active = true
       WHERE user_id = $3
         AND course_id = (SELECT course_id FROM batches WHERE id = $4 AND tenant_id = $5)
         AND tenant_id = $5`,
      [batchStudent.payment_status, paidNow, userId, batch_id, enrollment.batch_tenant_id]
    );

    await client.query('COMMIT');

    // Invalidate cache
    const cache = require('../utils/cache');
    cache.invalidate(`student-batches:${userId}`);
    cache.invalidate(`my-classes:${userId}`);

    res.json({
      success: true,
      message: 'Installment payment verified successfully',
      payment: paymentResult.rows[0],
      charges: {
        base_amount: orderCharge.base_amount,
        convenience_fee: orderCharge.convenience_fee,
        gst_on_fee: orderCharge.gst_on_fee,
        total_paid: orderCharge.total_payable,
      },
      enrollment: {
        batch_student_id: batchStudent.id,
        batch_id: batch_id,
        total_units: batchStudent.total_units,
        remaining_units: batchStudent.remaining_units,
        classes_unlocked: classes_unlocked
      }
    });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Verify installment payment error:', error);
    res.status(500).json({ error: 'Failed to verify installment payment: ' + error.message });
  } finally {
    if (client) client.release();
  }
};

// ============================================
// PROFESSIONAL GST FEE RECEIPT (POLISH 3)
// ============================================

exports.getPaymentReceipt = async (req, res) => {
  try {
    const { id } = req.params;

    const isNumeric = /^\d+$/.test(id);
    const paymentQuery = `
      SELECT p.*,
             u.id as student_id, u.name as student_name, u.email as student_email, u.phone as student_phone,
             b.name as batch_name, b.start_date as batch_start_date, b.price as batch_price,
             c.title as course_title, c.language as course_language, c.level as course_level
      FROM payments p
      JOIN users u ON p.user_id = u.id
      LEFT JOIN batches b ON p.batch_id = b.id
      LEFT JOIN courses c ON (p.course_id = c.id OR b.course_id = c.id)
      WHERE ${isNumeric ? 'p.id = $1' : 'p.transaction_id = $1'}
        AND p.tenant_id = $2
    `;

    const payRes = await pool.query(paymentQuery, [id, tenantIdOf(req.user)]);
    if (payRes.rows.length === 0) {
      return res.status(404).json({ error: 'Payment record not found' });
    }

    const payment = payRes.rows[0];

    // Authorization check.
    //
    // This only restricted `student`, so a teacher could read the GST receipt
    // of ANY student of the institute (email, phone, base amount, CGST/SGST,
    // due amount, transaction id). The scope helper already encodes the right
    // rule: a student sees only themselves, staff see only students who share
    // one of their batches, and a privileged user is still tenant-bound.
    const { canViewStudent } = require('../middleware/scope');
    if (!(await canViewStudent(req.user, payment.user_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    const year = new Date(payment.payment_date || payment.created_at).getFullYear();
    const receiptSerial = payment.receipt_number || `REC-${year}-${String(payment.id).padStart(5, '0')}`;

    if (!payment.receipt_number) {
      await pool.query('UPDATE payments SET receipt_number = $1 WHERE id = $2', [receiptSerial, payment.id]).catch(() => {});
    }

    // Institute identity on a GST receipt must belong strictly to this tenant,
    // never inheriting another tenant's GSTIN/tax registration.
    const settingsRes = await pool.query(
      `SELECT key, value FROM system_settings
        WHERE key LIKE 'institute_%' AND tenant_id = $1`,
      [require('../middleware/scope').tenantIdOf(req.user)]
    );
    const settings = {};
    settingsRes.rows.forEach(r => { settings[r.key] = r.value; });

    // Never print a made-up GSTIN. A tax invoice without a real registration
    // is a compliance problem for the institute; until it is configured this
    // is a plain fee receipt with no tax split.
    const gstin = String(settings.institute_gstin || '').trim();
    const gstRegistered = Boolean(gstin);
    const institute = {
      name: settings.institute_name || 'Acadynex',
      address: settings.institute_address || '',
      phone: settings.institute_phone || '',
      email: settings.institute_email || '',
      gstin: gstin || null,
      gst_registered: gstRegistered,
      cgst_rate: gstRegistered ? parseFloat(settings.institute_tax_rate_cgst || '9') : 0,
      sgst_rate: gstRegistered ? parseFloat(settings.institute_tax_rate_sgst || '9') : 0,
      authorized_signatory: settings.institute_authorized_signatory || 'Authorised Signatory'
    };

    const totalPaid = parseFloat(payment.amount || 0);
    const taxRate = (institute.cgst_rate + institute.sgst_rate) / 100;
    const baseAmount = Math.round((totalPaid / (1 + taxRate)) * 100) / 100;
    const totalTax = Math.round((totalPaid - baseAmount) * 100) / 100;
    const cgstAmount = Math.round((totalTax / 2) * 100) / 100;
    const sgstAmount = Math.round((totalTax - cgstAmount) * 100) / 100;

    res.json({
      receipt: {
        receipt_number: receiptSerial,
        payment_id: payment.id,
        date: payment.payment_date || payment.created_at,
        payment_method: payment.payment_method || 'Razorpay / Online',
        transaction_id: payment.transaction_id || `TXN-${payment.id}`,
        payment_status: payment.payment_status || 'completed',
        total_amount: totalPaid,
        base_amount: baseAmount,
        cgst_rate: institute.cgst_rate,
        cgst_amount: cgstAmount,
        sgst_rate: institute.sgst_rate,
        sgst_amount: sgstAmount,
        total_fee: parseFloat(payment.total_fee || 0),
        due_amount: parseFloat(payment.due_amount || 0),
        notes: payment.notes || payment.payment_notes || 'Course Tuition & Live Classroom Access'
      },
      student: {
        id: payment.student_id,
        name: payment.student_name,
        email: payment.student_email,
        phone: payment.student_phone || '—'
      },
      batch: {
        name: payment.batch_name || 'Enrolled Course Cohort',
        course_title: payment.course_title || 'Live Interactive Course',
        language: payment.course_language,
        level: payment.course_level
      },
      institute
    });
  } catch (error) {
    console.error('Get payment receipt error:', error);
    res.status(500).json({ error: 'Server error generating fee receipt' });
  }
};

// ============================================================
// AUTOMATED FEE INSTALLMENTS & GRACE PERIOD LOCKOUT (Next Wave)
// ============================================================

// Get current student's installment schedules across enrolled batches
exports.getMyInstallments = async (req, res) => {
  try {
    const studentId = req.user.id;

    // Resolved once: every query below is keyed on (student, batch),
    // which is exactly how a second institute's rows slipped in.
    const tenant = tenantIdOf(req.user);

    // Get enrolled batches with pricing (locked contract price + duration boundaries)
    const enrollments = await pool.query(
      `SELECT bs.batch_id, bs.total_course_price, bs.paid_amount, bs.pending_amount,
              bs.payment_status, bs.access_status, bs.status as enrollment_status,
              bs.enrolled_at, bs.locked_payment_months, bs.locked_monthly_amount,
              b.name as batch_name, b.price as batch_price, b.start_date as batch_start_date,
              b.end_date as batch_end_date, b.payment_months as batch_payment_months,
              b.monthly_amount as batch_monthly_amount,
              c.title as course_title, c.language, c.level
       FROM batch_students bs
       JOIN batches b ON bs.batch_id = b.id
       JOIN courses c ON b.course_id = c.id
       WHERE bs.student_id = $1 AND b.tenant_id = $2 AND bs.status IN ('active', 'completed')
       ORDER BY bs.enrolled_at DESC`,
      [studentId, tenantIdOf(req.user)]
    );

    const resultBatches = [];

    for (const b of enrollments.rows) {
      // Evaluate overdue grace status for this batch
      await pool.query(
        `UPDATE fee_installments
         SET status = 'overdue'
         WHERE student_id = $1 AND batch_id = $2 AND tenant_id = $3
           AND status IN ('pending', 'partial')
           AND CURRENT_DATE > (due_date + grace_period_days * INTERVAL '1 day')`,
        [studentId, b.batch_id, tenant]
      );

      // Check if there are overdue installments past grace
      const overdueCheck = await pool.query(
        `SELECT COUNT(*) as overdue_count
         FROM fee_installments
         WHERE student_id = $1 AND batch_id = $2 AND tenant_id = $3 AND status = 'overdue'`,
        [studentId, b.batch_id, tenant]
      );
      const isLockedDueToOverdue = parseInt(overdueCheck.rows[0].overdue_count, 10) > 0;

      // If overdue past grace and not already locked, enforce lockout
      if (isLockedDueToOverdue && b.access_status !== 'locked' && b.enrollment_status !== 'completed') {
        await pool.query(
          `UPDATE batch_students SET access_status = 'locked' WHERE student_id = $1 AND batch_id = $2 AND tenant_id = $3`,
          [studentId, b.batch_id, tenant]
        );
        b.access_status = 'locked';
      }

      // Fetch installments for this batch (including partial progress + remaining balance)
      const installmentsRes = await pool.query(
        `SELECT fi.id, fi.installment_number, fi.amount, COALESCE(fi.paid_amount, 0) AS paid_amount,
                GREATEST(0, fi.amount - COALESCE(fi.paid_amount, 0)) AS remaining_amount,
                fi.due_date, fi.grace_period_days,
                fi.status, fi.paid_at, fi.payment_method, fi.notes,
                CASE
                  WHEN fi.status = 'paid' THEN 0
                  WHEN CURRENT_DATE > (fi.due_date + fi.grace_period_days * INTERVAL '1 day')::DATE THEN
                    -1 * (CURRENT_DATE - (fi.due_date + fi.grace_period_days * INTERVAL '1 day')::DATE)
                  ELSE
                    ((fi.due_date + fi.grace_period_days * INTERVAL '1 day')::DATE - CURRENT_DATE)
                END as grace_days_remaining
         FROM fee_installments fi
         WHERE fi.student_id = $1 AND fi.batch_id = $2 AND fi.tenant_id = $3
         ORDER BY fi.installment_number ASC`,
        [studentId, b.batch_id, tenant]
      );

      resultBatches.push({
        ...b,
        is_locked: b.access_status === 'locked' || isLockedDueToOverdue,
        is_locked_due_to_grace: isLockedDueToOverdue,
        installments: installmentsRes.rows
      });
    }

    res.json({ batches: resultBatches });
  } catch (error) {
    console.error('Get my installments error:', error);
    res.status(500).json({ error: 'Server error loading installments' });
  }
};

// Admin/Teacher: Get installment schedule for a specific student in a batch
exports.getBatchStudentInstallments = async (req, res) => {
  try {
    const { batchId, studentId } = req.params;

    // The query was tenant-scoped but not batch-scoped: a teacher of batch A
    // could read the fee-installment schedule (and the student's email/phone)
    // of a student enrolled in batch B. The scope helper enforces "this teacher
    // actually works with this batch".
    const { canAccessBatch } = require('../middleware/scope');
    if (!(await canAccessBatch(req.user, batchId))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    const enrollmentRes = await pool.query(
      `SELECT bs.*, b.name as batch_name, b.price as batch_price, u.name as student_name, u.email, u.phone
       FROM batch_students bs
       JOIN batches b ON bs.batch_id = b.id
       JOIN users u ON bs.student_id = u.id
       WHERE bs.batch_id = $1 AND bs.student_id = $2 AND bs.tenant_id = $3`,
      [batchId, studentId, tenantIdOf(req.user)]
    );

    if (enrollmentRes.rows.length === 0) {
      return res.status(404).json({ error: 'Student enrollment not found' });
    }

    const enrollment = enrollmentRes.rows[0];

    const installmentsRes = await pool.query(
      `SELECT fi.*,
              -- see the same CASE above: timestamp minus date is an interval
              CASE
                WHEN fi.status = 'paid' THEN 0
                WHEN CURRENT_DATE > (fi.due_date + fi.grace_period_days * INTERVAL '1 day')::DATE THEN
                  -1 * (CURRENT_DATE - (fi.due_date + fi.grace_period_days * INTERVAL '1 day')::DATE)
                ELSE
                  ((fi.due_date + fi.grace_period_days * INTERVAL '1 day')::DATE - CURRENT_DATE)
              END as grace_days_remaining
       FROM fee_installments fi
       WHERE fi.batch_id = $1 AND fi.student_id = $2 AND fi.tenant_id = $3
       ORDER BY fi.installment_number ASC`,
      [batchId, studentId, tenantIdOf(req.user)]
    );

    res.json({
      enrollment,
      installments: installmentsRes.rows
    });
  } catch (error) {
    console.error('Get batch student installments error:', error);
    res.status(500).json({ error: 'Server error loading student installments' });
  }
};

// Admin: Save or generate installment schedule for a student
exports.saveInstallmentSchedule = async (req, res) => {
  const client = await pool.connect();
  try {
    const { batchId, studentId } = req.params;
    const { installments } = req.body; // array of { installment_number, amount, due_date, grace_period_days, notes }

    if (!Array.isArray(installments) || installments.length === 0) {
      return res.status(400).json({ error: 'Installments array is required' });
    }

    await client.query('BEGIN');

    // The batch and the enrolment must both belong to this institute. Without
    // this, one admin's "generate schedule" click rewrote another institute's
    // fee ledger — the delete below is destructive and unscoped.
    const belongs = await client.query(
      `SELECT b.start_date, b.end_date, b.payment_months, b.monthly_amount, b.price, b.is_demo_batch,
              bs.total_course_price, bs.paid_amount, bs.locked_payment_months
         FROM batches b
         JOIN batch_students bs ON bs.batch_id = b.id AND bs.student_id = $2
        WHERE b.id = $1 AND b.tenant_id = $3 AND b.deleted_at IS NULL
        LIMIT 1`,
      [Number(batchId), Number(studentId), tenantIdOf(req.user)]
    );
    if (belongs.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Student is not enrolled in this batch' });
    }
    const meta = belongs.rows[0];
    const spanMonths = batchSpanMonths(meta.start_date, meta.end_date);
    const configuredMaxMonths = parseInt(meta.locked_payment_months, 10) || parseInt(meta.payment_months, 10) || 0;
    const endIso = meta.end_date ? new Date(meta.end_date).toISOString().slice(0, 10) : null;

    if (spanMonths !== null && spanMonths <= 1 && installments.length > 1) {
      // Allow split dates ONLY if all due dates stay within the 1-month batch end_date
      const anyPastEnd = endIso && installments.some((i) => String(i.due_date || '').slice(0, 10) > endIso);
      if (anyPastEnd) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: `This is a 1-month batch ending ${endIso}. Multi-month EMIs past the batch end date are not allowed.`,
        });
      }
    }
    if (configuredMaxMonths >= 2) {
      const paidCntRes = await client.query(
        `SELECT COUNT(*)::int AS c FROM fee_installments
          WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3 AND status = 'paid'`,
        [batchId, studentId, tenantIdOf(req.user)]
      );
      const totalAllowed = configuredMaxMonths;
      if ((paidCntRes.rows[0].c + installments.length) > totalAllowed) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: `This batch allows at most ${totalAllowed} monthly EMI(s) for this student.`,
        });
      }
    }

    // Remove any non-paid pending installments to replace them with the new schedule
    await client.query(
      `DELETE FROM fee_installments
       WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3 AND status IN ('pending', 'overdue', 'partial')`,
      [batchId, studentId, tenantIdOf(req.user)]
    );

    const paidNumbersRes = await client.query(
      `SELECT installment_number FROM fee_installments
        WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3 AND status = 'paid'`,
      [batchId, studentId, tenantIdOf(req.user)]
    );
    const seenNumbers = new Set(paidNumbersRes.rows.map((r) => Number(r.installment_number)));
    let incomingSumPaise = 0;

    for (const inst of installments) {
      const number = Number(inst.installment_number);
      const amount = Number(inst.amount);
      const dueDate = new Date(inst.due_date);
      const dueIso = String(inst.due_date || '').slice(0, 10);
      if (!Number.isInteger(number) || number < 1 || seenNumbers.has(number)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Installment numbers must be unique positive integers.' });
      }
      if (!Number.isFinite(amount) || amount <= 0) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Installment ${number} must have a positive amount.` });
      }
      if (Number.isNaN(dueDate.getTime())) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `Installment ${number} has an invalid due date.` });
      }
      if (endIso && dueIso > endIso) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: `Installment #${number} due date (${dueIso}) cannot be after the batch end date (${endIso}).`,
        });
      }
      seenNumbers.add(number);
      incomingSumPaise += toPaise(amount);

      const graceDays = Number.isFinite(Number(inst.grace_period_days))
        ? Math.max(0, Math.trunc(Number(inst.grace_period_days)))
        : 5;

      await client.query(
        `INSERT INTO fee_installments
         (batch_id, student_id, tenant_id, installment_number, amount, paid_amount, due_date, grace_period_days, status, notes)
         VALUES ($1, $2, $3, $4, $5, 0, $6, $7, 'pending', $8)`,
        [
          batchId,
          studentId,
          tenantIdOf(req.user),
          number,
          amount,
          inst.due_date,
          graceDays,
          inst.notes || `Installment ${number}`
        ]
      );
    }

    const contractPrice = (parseFloat(meta.total_course_price) > 0 ? parseFloat(meta.total_course_price) : parseFloat(meta.price)) || 0;
    const paidFeePaise = toPaise(meta.paid_amount || 0);
    const maxSchedulablePaise = Math.max(0, toPaise(contractPrice) - paidFeePaise);
    if (toPaise(contractPrice) > 0 && incomingSumPaise > maxSchedulablePaise + 100) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: `Installment total (₹${fromPaise(incomingSumPaise).toFixed(2)}) exceeds the student's remaining balance (₹${fromPaise(maxSchedulablePaise).toFixed(2)}).`,
      });
    }

    await client.query('COMMIT');
    res.json({ message: 'Installment schedule saved successfully' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Save installment schedule error:', error);
    res.status(500).json({ error: 'Failed to save installment schedule' });
  } finally {
    client.release();
  }
};

// Student/Parent: Create Razorpay order for a specific installment item
exports.createInstallmentItemOrder = async (req, res) => {
  try {
    const { installmentId } = req.params;
    const userId = req.user.id;

    const instRes = await pool.query(
      `SELECT fi.*, b.name as batch_name, c.title as course_title
       FROM fee_installments fi
       JOIN batches b ON fi.batch_id = b.id
       JOIN courses c ON b.course_id = c.id
       WHERE fi.id = $1 AND fi.student_id = $2`,
      [installmentId, userId]
    );

    if (instRes.rows.length === 0) {
      return res.status(404).json({ error: 'Installment not found' });
    }

    const inst = instRes.rows[0];
    if (inst.status === 'paid') {
      return res.status(400).json({ error: 'This installment has already been paid' });
    }

    const basePaise = toPaise(inst.amount);
    if (!(basePaise > 0)) {
      return res.status(400).json({ error: 'This installment has no payable amount' });
    }

    // The scheduled installment is fee principal; the gateway is charged the
    // same base plus the server-computed convenience fee and GST.
    const financials = await recomputeStudentFinancials(pool, inst.batch_id, userId);
    const outstandingPaise = toPaise(financials.due_amount);
    if (basePaise > outstandingPaise) {
      return res.status(400).json({
        error: `This installment exceeds the outstanding balance of ₹${fromPaise(outstandingPaise).toFixed(2)}. Contact the office.`,
      });
    }
    const quote = computeChargeQuote(fromPaise(basePaise));

    // Without gateway keys there is no online path. The old code minted an
    // `order_mock_*` id and the verify endpoint accepted it, which booked a
    // fully-paid installment for free. The API now fails closed with a 503 and
    // the student is directed to the office (manual payment).
    const rzp = getRazorpay();
    if (!rzp) {
      return res.status(503).json({
        error: 'Online payments are not configured. Please pay at the office; an administrator can record this installment.',
        code: 'PAYMENTS_NOT_CONFIGURED',
      });
    }

    const order = await rzp.orders.create({
      amount: quote.total_payable_paise,
      currency: 'INR',
      receipt: `inst_item_${inst.id}_${Date.now()}`,
      notes: {
        installment_id: inst.id.toString(),
        batch_id: inst.batch_id.toString(),
        student_id: userId.toString(),
        installment_number: inst.installment_number.toString(),
        ...chargeNotes(quote),
      }
    });

    res.json({
      order_id: order.id,
      amount: quote.total_payable_paise,
      currency: 'INR',
      key_id: process.env.RAZORPAY_KEY_ID,
      installment_id: inst.id,
      installment_number: inst.installment_number,
      batch_name: inst.batch_name,
      course_title: inst.course_title,
      base_amount: quote.base_amount,
      convenience_fee: quote.convenience_fee,
      gst_on_fee: quote.gst_on_fee,
      total_amount: quote.total_payable,
      charge_rate_percent: quote.charge_rate_percent,
      gst_percent: quote.gst_percent,
    });
  } catch (error) {
    console.error('Create installment item order error:', error);
    res.status(500).json({ error: 'Failed to create installment payment order' });
  }
};

// Student/Parent: Verify payment for specific installment & immediately unlock access
exports.verifyInstallmentItemPayment = async (req, res) => {
  let client = null;
  try {
    const { installmentId } = req.params;
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    const userId = req.user.id;

    // Read-only lookup then release immediately before external Razorpay HTTP calls
    client = await pool.connect();
    let instRes;
    try {
      instRes = await client.query(
        `SELECT fi.*, b.name as batch_name,
                COALESCE(NULLIF(bs.total_course_price, 0), b.price) as batch_price,
                b.total_classes, b.tenant_id AS batch_tenant_id
         FROM fee_installments fi
         JOIN batches b ON fi.batch_id = b.id
         LEFT JOIN batch_students bs ON bs.batch_id = fi.batch_id AND bs.student_id = fi.student_id AND bs.tenant_id = fi.tenant_id
         WHERE fi.id = $1 AND fi.student_id = $2
           AND fi.tenant_id = $3 AND b.tenant_id = $3`,
        [installmentId, userId, tenantIdOf(req.user)]
      );
    } finally {
      client.release();
      client = null;
    }

    if (instRes.rows.length === 0) {
      return res.status(404).json({ error: 'Installment not found' });
    }

    const inst = instRes.rows[0];
    const remainingDue = Math.max(0, fromPaise(toPaise(inst.amount) - toPaise(inst.paid_amount || 0)));
    const expectedBase = remainingDue > 0 ? remainingDue : parseFloat(inst.amount);

    if (inst.status === 'paid') {
      return res.status(409).json({ error: 'This installment has already been paid' });
    }

    const rzp = getRazorpay();
    if (!rzp) {
      return res.status(503).json({
        error: 'Online payments are not configured. Please pay at the office; an administrator can record this installment.',
        code: 'PAYMENTS_NOT_CONFIGURED',
      });
    }

    let rzpOrder;
    try {
      rzpOrder = await rzp.orders.fetch(razorpay_order_id);
    } catch (orderErr) {
      console.error('Installment item order fetch failed:', orderErr.message);
      return res.status(502).json({ error: 'Could not confirm the payment order with Razorpay. Please retry.' });
    }
    const notes = rzpOrder?.notes || {};
    if (String(notes.installment_id || '') !== String(inst.id)) {
      return res.status(400).json({ error: 'This payment order is not bound to this installment.' });
    }
    if (String(notes.student_id || '') !== String(userId)) {
      return res.status(403).json({ error: 'This payment order belongs to a different student.' });
    }
    if (String(notes.batch_id || '') !== String(inst.batch_id)) {
      return res.status(400).json({ error: 'This payment order belongs to a different batch.' });
    }
    const orderCharge = resolveChargeFromNotes(notes, toPaise(expectedBase));
    if (!orderCharge) {
      return res.status(400).json({ error: 'Could not reconcile the payment charges. Please start the payment again.' });
    }
    if (toPaise(orderCharge.base_amount) !== toPaise(expectedBase) && toPaise(orderCharge.base_amount) !== toPaise(inst.amount)) {
      return res.status(400).json({ error: 'Payment amount does not match this installment.' });
    }
    if (Number(rzpOrder?.amount || 0) !== orderCharge.total_payable_paise) {
      return res.status(400).json({ error: 'Payment amount does not match the order.' });
    }

    const verifyErr = await verifyRazorpayPaymentAgainstInstallment(inst, {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    }, orderCharge.total_payable_paise);
    if (verifyErr) {
      return res.status(verifyErr.status).json({ error: verifyErr.error });
    }

    client = await pool.connect();
    await client.query('BEGIN');

    // Re-read under a row lock so two concurrent verifies of the same
    // installment cannot both book a payment.
    const lockedInst = await client.query(
      `SELECT status FROM fee_installments WHERE id = $1 FOR UPDATE`,
      [inst.id]
    );
    if (lockedInst.rows[0]?.status === 'paid') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'This installment has already been paid' });
    }

    // transaction_id is UNIQUE, so a replayed payment id cannot double-book either.
    const duplicate = await client.query(
      `SELECT id FROM payments WHERE transaction_id = $1 AND tenant_id = $2`,
      [razorpay_payment_id, inst.batch_tenant_id]
    );
    if (duplicate.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'This payment has already been recorded' });
    }

    // How many classes this installment pays for.
    //
    // The insert used to omit `classes_unlocked`, so it defaulted to 0. The
    // financial recompute derives `granted_units` by SUMming that column, so
    // the student who had just paid ended up with granted=0, remaining=0 and
    // access_status='locked' — refused at the classroom door for having paid.
    // The blanket `access_status='active'` below papered over the symptom and
    // was undone by the very next sync.
    const batchPrice = parseFloat(inst.batch_price) || 0;
    const totalClasses = parseInt(inst.total_classes, 10) || 0;
    const installmentAmount = parseFloat(orderCharge.base_amount) || 0;
    const classesUnlocked = unlockUnitsForFraction(installmentAmount, batchPrice, totalClasses);

    // Create payment ledger record. Only the fee principal is student credit;
    // the convenience fee and GST are recorded for reconciliation but never
    // counted against the course price.
    const paymentRes = await client.query(
      `INSERT INTO payments
       (user_id, batch_id, tenant_id, amount, base_amount, convenience_fee, gst_on_fee, total_amount,
        payment_method, payment_status, transaction_id,
        payment_type, classes_unlocked, notes, total_fee, paid_amount, due_amount, verified_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'completed', $10, 'installment', $11, $12, $13, $14, 0, NOW())
       RETURNING id`,
      [
        userId,
        inst.batch_id,
        inst.batch_tenant_id,
        orderCharge.base_amount,
        orderCharge.base_amount,
        orderCharge.convenience_fee,
        orderCharge.gst_on_fee,
        orderCharge.total_payable,
        'razorpay',
        razorpay_payment_id || `txn_inst_${inst.id}_${Date.now()}`,
        classesUnlocked,
        `Paid Installment #${inst.installment_number}`,
        batchPrice,
        orderCharge.base_amount,
      ]
    );

    const paymentId = paymentRes.rows[0].id;

    // Mark installment as paid
    await client.query(
      `UPDATE fee_installments
       SET status = 'paid', paid_amount = amount, paid_at = NOW(), payment_id = $1, payment_method = 'razorpay'
       WHERE id = $2 AND tenant_id = $3`,
      [paymentId, inst.id, inst.batch_tenant_id]
    );

    // Sync student financial totals
    const updatedBs = await syncStudentFinancials(client, inst.batch_id, userId);

    const remainingOverdue = await client.query(
      `SELECT COUNT(*) as cnt FROM fee_installments
       WHERE student_id = $1 AND batch_id = $2 AND status = 'overdue'`,
      [userId, inst.batch_id]
    );

    const noOverdue = parseInt(remainingOverdue.rows[0].cnt, 10) === 0;
    const accessRestored = noOverdue && updatedBs && updatedBs.access_status === 'active';

    await client.query('COMMIT');

    res.json({
      message: 'Installment payment verified successfully',
      access_unlocked: accessRestored,
      payment_id: paymentId
    });
  } catch (error) {
    if (client) await client.query('ROLLBACK').catch(() => {});
    console.error('Verify installment payment error:', error);
    res.status(500).json({ error: 'Failed to verify installment payment' });
  } finally {
    if (client) client.release();
  }
};

// Body parsing is the only controller-private part of the webhook path; the
// signature helper lives in utils/webhookSignature.js so it can be tested
// without booting the database layer.
//
// `bookWebhookCapture` and `getRazorpay` are shared with the payment-link
// controller on purpose: a link must book through the SAME ledger writer as
// every other online payment, or the two paths will disagree about balances.
exports._internals = { readWebhookBody, getRazorpay, bookWebhookCapture };
