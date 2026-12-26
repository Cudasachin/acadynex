'use strict';

/**
 * paymentLinkController — shareable, expiring payment links.
 *
 * A link is a capability: a 48-hex token bound to one student, one cohort and
 * one amount. It carries NO product access. Whoever holds it can see the amount
 * and pay it; nothing else about the student is exposed.
 *
 * Money is booked by `bookWebhookCapture` — the same function every other online
 * payment uses. The link only supplies the attribution the Razorpay order notes
 * need (`batch_id`, `user_id`, `payment_link_id`) plus the charge breakdown, so
 * there is exactly one ledger writer and one idempotency key.
 */

const crypto = require('crypto');
const pool = require('../config/database');
const { tenantIdOf } = require('../middleware/scope');
const {
  computeChargeQuote,
  toPublicQuote,
  chargeNotes,
  getMinimumAmount,
} = require('../services/paymentChargeService');
const { _internals } = require('./paymentController');

const { getRazorpay, bookWebhookCapture } = _internals;

const DEFAULT_EXPIRY_DAYS = 7;
const MAX_EXPIRY_DAYS = 60;

function publicBase(req) {
  const configured = String(process.env.LMS_PUBLIC_URL || '').trim();
  if (configured) return configured.replace(/\/+$/, '');
  const host = typeof req.get === 'function' ? req.get('host') : null;
  return host ? req.protocol + '://' + host : '';
}

function toRupees(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function effectiveStatus(row) {
  if (!row) return null;
  if (row.status === 'active' && row.expires_at && new Date(row.expires_at).getTime() < Date.now()) {
    return 'expired';
  }
  return row.status;
}

/** A payload safe to put on an unauthenticated page. */
function publicView(row, quote) {
  return {
    status: effectiveStatus(row),
    student_name: row.student_name || 'Student',
    batch_name: row.batch_name || null,
    note: row.note || null,
    institute_name: row.institute_name || 'Acadynex',
    amount: toRupees(row.amount),
    quote: toPublicQuote(quote),
    expires_at: row.expires_at,
    paid_at: row.paid_at || null,
  };
}

const LINK_SELECT = `
  SELECT pl.*,
         u.name  AS student_name,
         b.name  AS batch_name,
         COALESCE(t.institute_name, t.name, 'Acadynex') AS institute_name
    FROM payment_links pl
    JOIN users u ON u.id = pl.student_id
    LEFT JOIN batches b ON b.id = pl.batch_id
    LEFT JOIN tenants t ON t.id = pl.tenant_id
`;

// ── POST /payment-links — create ─────────────────────────────────────────────
exports.createLink = async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const studentId = Number(req.body && req.body.student_id);
    const batchId = req.body && req.body.batch_id ? Number(req.body.batch_id) : null;
    const note = req.body && req.body.note ? String(req.body.note).trim().slice(0, 255) : null;
    const days = Math.min(
      Math.max(Number(req.body && req.body.expires_in_days) || DEFAULT_EXPIRY_DAYS, 1),
      MAX_EXPIRY_DAYS
    );

    if (!Number.isInteger(studentId) || studentId <= 0) {
      return res.status(400).json({ error: 'A student is required' });
    }
    if (batchId !== null && (!Number.isInteger(batchId) || batchId <= 0)) {
      return res.status(400).json({ error: 'Invalid batch id' });
    }

    const student = await pool.query(
      `SELECT id, name FROM users
        WHERE id = $1 AND tenant_id = $2 AND role = 'student' AND deleted_at IS NULL`,
      [studentId, tenantId]
    );
    if (student.rows.length === 0) return res.status(404).json({ error: 'Student not found' });

    let outstanding = null;
    if (batchId) {
      const enrolment = await pool.query(
        `SELECT COALESCE(pending_amount, due_amount, 0) AS pending
           FROM batch_students
          WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3
            AND status IN ('active', 'deactivated', 'completed')`,
        [batchId, studentId, tenantId]
      );
      if (enrolment.rows.length === 0) {
        return res.status(400).json({ error: 'That student is not enrolled in this cohort' });
      }
      outstanding = toRupees(enrolment.rows[0].pending);
    }

    const requested = req.body && req.body.amount !== undefined && req.body.amount !== null && req.body.amount !== ''
      ? toRupees(req.body.amount)
      : outstanding;

    if (!requested || requested <= 0) {
      return res.status(400).json({ error: 'Enter the amount to collect' });
    }
    const minimum = getMinimumAmount(outstanding === null ? requested : outstanding);
    if (minimum > 0 && requested < minimum) {
      return res.status(400).json({ error: 'The amount is below the minimum the gateway accepts (₹' + minimum + ')' });
    }
    if (outstanding !== null && requested > outstanding + 0.005) {
      return res.status(400).json({ error: 'The amount is more than this student owes on the cohort (₹' + outstanding + ')' });
    }

    const token = crypto.randomBytes(24).toString('hex');
    const inserted = await pool.query(
      `INSERT INTO payment_links
         (token, tenant_id, student_id, batch_id, amount, note, created_by, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, NOW() + make_interval(days => $8::int))
       RETURNING *`,
      [token, tenantId, studentId, batchId, requested, note, req.user.id, days]
    );

    const row = inserted.rows[0];
    res.status(201).json({
      message: 'Payment link created',
      link: {
        id: row.id,
        token: row.token,
        url: publicBase(req) + '/pay/' + row.token,
        amount: toRupees(row.amount),
        student_name: student.rows[0].name,
        status: row.status,
        expires_at: row.expires_at,
      },
    });
  } catch (error) {
    console.error('Create payment link error:', error);
    res.status(500).json({ error: 'Could not create the payment link' });
  }
};

// ── GET /payment-links — list ────────────────────────────────────────────────
exports.listLinks = async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const params = [tenantId];
    let where = ' WHERE pl.tenant_id = $1';

    if (req.query.status) {
      params.push(String(req.query.status));
      where += ' AND pl.status = $' + params.length;
    }
    if (req.query.batch_id) {
      params.push(Number(req.query.batch_id));
      where += ' AND pl.batch_id = $' + params.length;
    }
    if (req.query.student_id) {
      params.push(Number(req.query.student_id));
      where += ' AND pl.student_id = $' + params.length;
    }

    const result = await pool.query(
      LINK_SELECT + where + ' ORDER BY pl.created_at DESC LIMIT 100',
      params
    );

    res.json({
      links: result.rows.map((row) => ({
        id: row.id,
        token: row.token,
        url: publicBase(req) + '/pay/' + row.token,
        student_id: row.student_id,
        student_name: row.student_name,
        batch_id: row.batch_id,
        batch_name: row.batch_name,
        amount: toRupees(row.amount),
        note: row.note,
        status: effectiveStatus(row),
        created_at: row.created_at,
        expires_at: row.expires_at,
        paid_at: row.paid_at,
      })),
    });
  } catch (error) {
    console.error('List payment links error:', error);
    res.status(500).json({ error: 'Could not load payment links' });
  }
};

// ── POST /payment-links/:id/cancel ───────────────────────────────────────────
exports.cancelLink = async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const result = await pool.query(
      `UPDATE payment_links
          SET status = 'cancelled'
        WHERE id = $1 AND tenant_id = $2 AND status = 'active'
        RETURNING id`,
      [Number(req.params.id), tenantId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Active payment link not found' });
    }
    res.json({ message: 'Payment link cancelled' });
  } catch (error) {
    console.error('Cancel payment link error:', error);
    res.status(500).json({ error: 'Could not cancel the payment link' });
  }
};

// ── GET /pay/:token — PUBLIC ─────────────────────────────────────────────────
exports.publicInfo = async (req, res) => {
  try {
    const token = String(req.params.token || '').toLowerCase();
    if (!/^[a-f0-9]{48}$/.test(token)) return res.status(404).json({ error: 'Payment link not found' });

    const result = await pool.query(LINK_SELECT + ' WHERE pl.token = $1', [token]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'Payment link not found' });

    const row = result.rows[0];
    const quote = computeChargeQuote(toRupees(row.amount));
    const view = publicView(row, quote);
    view.online_payment_available = Boolean(getRazorpay());
    res.json(view);
  } catch (error) {
    console.error('Public payment link info error:', error);
    res.status(500).json({ error: 'Could not load this payment link' });
  }
};

// ── POST /pay/:token/order — PUBLIC ──────────────────────────────────────────
exports.createOrder = async (req, res) => {
  try {
    const token = String(req.params.token || '').toLowerCase();
    if (!/^[a-f0-9]{48}$/.test(token)) return res.status(404).json({ error: 'Payment link not found' });

    const result = await pool.query(LINK_SELECT + ' WHERE pl.token = $1', [token]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'Payment link not found' });

    const row = result.rows[0];
    const status = effectiveStatus(row);
    if (status === 'paid') return res.status(409).json({ error: 'This link has already been paid' });
    if (status !== 'active') return res.status(410).json({ error: 'This payment link is no longer active' });

    const rzp = getRazorpay();
    if (!rzp) {
      return res.status(503).json({ error: 'Online payments are not configured for this institute. Please contact the office.' });
    }

    const quote = computeChargeQuote(toRupees(row.amount));
    const order = await rzp.orders.create({
      amount: quote.total_payable_paise,
      currency: 'INR',
      receipt: 'plink_' + row.id,
      notes: {
        tenant_id: String(row.tenant_id),
        batch_id: row.batch_id ? String(row.batch_id) : '',
        user_id: String(row.student_id),
        payment_link_id: String(row.id),
        purpose: 'payment_link',
        ...chargeNotes(quote),
      },
    });

    await pool.query('UPDATE payment_links SET razorpay_order_id = $1 WHERE id = $2', [order.id, row.id]);

    res.json({
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      key_id: process.env.RAZORPAY_KEY_ID,
      quote: toPublicQuote(quote),
      prefill: { name: row.student_name },
      institute_name: row.institute_name,
    });
  } catch (error) {
    console.error('Payment link order error:', error);
    res.status(502).json({ error: 'The payment gateway did not accept the order. Please try again.' });
  }
};

// ── POST /pay/:token/verify — PUBLIC ─────────────────────────────────────────
/**
 * Synchronous confirmation after Checkout. The webhook remains the reliable
 * path; this exists so the payer sees a result immediately instead of waiting
 * for a delivery. Both end in `bookWebhookCapture`, which is idempotent on the
 * Razorpay payment id, so a double confirmation cannot double-book.
 */
exports.verify = async (req, res) => {
  try {
    const token = String(req.params.token || '').toLowerCase();
    if (!/^[a-f0-9]{48}$/.test(token)) return res.status(404).json({ error: 'Payment link not found' });

    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keySecret) return res.status(503).json({ error: 'Online payments are not configured for this institute.' });

    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ error: 'Missing payment confirmation fields' });
    }

    const result = await pool.query(LINK_SELECT + ' WHERE pl.token = $1', [token]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'Payment link not found' });
    const row = result.rows[0];

    // Apply the same effective-status gate POST /pay/:token/order applies (R-14):
    // a link that expired or was cancelled after its order was created must not
    // be flipped to paid by a late confirmation. An already-paid link is still
    // allowed through so a duplicate confirmation stays idempotent — the
    // guarded UPDATE below returns zero rows and the caller sees success.
    const status = effectiveStatus(row);
    if (status !== 'active' && status !== 'paid') {
      return res.status(410).json({ error: 'This payment link is no longer active' });
    }

    // Bind unconditionally to the order this LINK created (F-41). The old
    // `if (row.razorpay_order_id && ...)` skipped the check entirely when no
    // order id was stored, letting any posted order id book a payment.
    if (!row.razorpay_order_id || row.razorpay_order_id !== razorpay_order_id) {
      return res.status(400).json({ error: 'That payment does not belong to this link' });
    }

    const expected = crypto
      .createHmac('sha256', keySecret)
      .update(razorpay_order_id + '|' + razorpay_payment_id)
      .digest('hex');
    const expectedBuf = Buffer.from(expected, 'utf8');
    const receivedBuf = Buffer.from(String(razorpay_signature), 'utf8');
    if (expectedBuf.length !== receivedBuf.length || !crypto.timingSafeEqual(expectedBuf, receivedBuf)) {
      return res.status(400).json({ error: 'Invalid payment signature' });
    }

    const rzp = getRazorpay();
    if (!rzp) return res.status(503).json({ error: 'Online payments are not configured for this institute.' });

    const payment = await rzp.payments.fetch(razorpay_payment_id);
    if (!payment || payment.order_id !== razorpay_order_id) {
      return res.status(400).json({ error: 'That payment does not belong to this order' });
    }
    if (payment.status !== 'captured') {
      return res.status(409).json({ error: 'The payment has not been captured yet. If money left your account, it will be reconciled automatically.' });
    }

    const outcome = await bookWebhookCapture(payment, rzp);

    const marked = await pool.query(
      `UPDATE payment_links
          SET status = 'paid',
              paid_at = COALESCE(paid_at, NOW()),
              razorpay_payment_id = $1,
              payment_id = (SELECT id FROM payments WHERE transaction_id = $1 AND tenant_id = $2 LIMIT 1)
        WHERE id = $3 AND status = 'active'
        RETURNING id`,
      [razorpay_payment_id, row.tenant_id, row.id]
    );

    if (marked.rows.length === 0) {
      // Already marked by the webhook or another tab; the booking above is
      // idempotent, so this is success, not a conflict.
      return res.json({ success: true, message: 'Payment already recorded', outcome });
    }

    res.json({ success: true, message: 'Payment recorded', outcome });
  } catch (error) {
    console.error('Payment link verify error:', error);
    res.status(500).json({ error: 'Could not confirm the payment. If money left your account, it will be reconciled automatically.' });
  }
};
