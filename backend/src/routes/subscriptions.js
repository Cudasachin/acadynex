'use strict';

/**
 * subscriptions.js — plans + lifecycle + self-serve + Razorpay webhook (flag: billing.subscriptions).
 *
 * Cron (server.js, node-cron + cronMutex): `0 * * * *` → runDunning(pool).
 * Add near the other hourly jobs: require('./routes/subscriptions').runDunning.
 */

const express = require('express');
const crypto = require('crypto');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));

const pool = require('../config/database');
const { auth, authorize, requirePermission } = require('../middleware/auth');
const { tenantIdOf } = require('../middleware/scope');
const svc = require('../services/subscriptionService');

// F-44: a missing feature-flag module must break the boot, not bypass the
// billing flag by degrading to a no-op middleware.
const { requireFlag } = require('../services/featureFlags');
const flagCheck = requireFlag('billing.subscriptions');

// ── Plans (public list for checkout; admin writes) ─────────────────────────────

router.get('/plans', auth, flagCheck, async (req, res) => {
  try {
    const plans = await svc.listPlans(pool, tenantIdOf(req.user), { activeOnly: req.query.all !== '1' });
    res.json({ plans });
  } catch (err) {
    console.error('❌ [SUBS] list plans failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/plans', auth, authorize('admin', 'sub_admin'), requirePermission('payments', 'write'), flagCheck, async (req, res) => {
  try {
    const plan = await svc.createPlan(pool, tenantIdOf(req.user), req.body || {}, req.user && req.user.id);
    res.status(201).json({ plan });
  } catch (err) {
    if (err instanceof RangeError) return res.status(400).json({ error: err.message });
    if (err.code === 'FLAG_DISABLED') return res.status(403).json({ error: err.message });
    console.error('❌ [SUBS] create plan failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── Self-serve ─────────────────────────────────────────────────────────────────

router.get('/mine', auth, flagCheck, async (req, res) => {
  try {
    const sub = await svc.getMySubscription(pool, tenantIdOf(req.user), req.user.id);
    res.json({ subscription: sub });
  } catch (err) {
    console.error('❌ [SUBS] mine failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/subscribe', auth, flagCheck, async (req, res) => {
  try {
    const body = req.body || {};
    const studentId = req.user.role === 'student' ? req.user.id : body.studentId;
    const sub = await svc.subscribe(pool, tenantIdOf(req.user),
      { studentId, planId: body.planId, trialDays: body.trialDays || 0 }, req.user.id);
    res.status(201).json({ subscription: sub });
  } catch (err) {
    if (err instanceof RangeError) return res.status(400).json({ error: err.message });
    if (err.code === 'FLAG_DISABLED') return res.status(403).json({ error: err.message });
    console.error('❌ [SUBS] subscribe failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

async function ownSub(req, res, fn) {
  try {
    const cur = await svc.getMySubscription(pool, tenantIdOf(req.user), req.user.id);
    const id = Number(req.params.id);
    // Staff admins may act on any subscription in the tenant; every other
    // role (student, teacher, parent, channel_partner) is owner-only, so a
    // teacher cannot pause/cancel someone else's subscription.
    const privileged = req.user.role === 'admin' || req.user.role === 'sub_admin';
    if (!privileged && (!cur || cur.id !== id)) {
      return res.status(403).json({ error: 'Not your subscription' });
    }
    const out = await fn(id);
    res.json(out && out.subscription ? out : { subscription: out });
  } catch (err) {
    if (err instanceof RangeError) return res.status(400).json({ error: err.message });
    if (err.code === 'FLAG_DISABLED') return res.status(403).json({ error: err.message });
    console.error('❌ [SUBS] lifecycle failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
}

router.post('/:id/upgrade', auth, flagCheck, (req, res) =>
  ownSub(req, res, (id) => svc.changePlan(pool, tenantIdOf(req.user), id, (req.body || {}).planId, { actorId: req.user.id })));

router.post('/:id/downgrade', auth, flagCheck, (req, res) =>
  ownSub(req, res, (id) => svc.changePlan(pool, tenantIdOf(req.user), id, (req.body || {}).planId, { actorId: req.user.id })));

router.post('/:id/pause', auth, flagCheck, (req, res) =>
  ownSub(req, res, (id) => svc.pauseSubscription(pool, tenantIdOf(req.user), id, req.user.id)));

router.post('/:id/cancel', auth, flagCheck, (req, res) =>
  ownSub(req, res, (id) => svc.cancelSubscription(pool, tenantIdOf(req.user), id, req.user.id)));

// ── Razorpay webhook (no auth; signature-checked, inbox-idempotent) ────────────
// NOTE: exact-byte verification needs rawBodyCapture() on this path (server.js
// allowlist covers only the legacy webhook mounts). Until that one-liner
// lands, req.rawBody is absent behind the global express.json() and the
// signature is checked over the re-serialized JSON below — req.rawBody is
// preferred whenever present.

function rawPayload(req) {
  const b = req.body;
  if (Buffer.isBuffer(b)) return JSON.parse(b.toString('utf8'));
  if (typeof b === 'string') return JSON.parse(b);
  return b || {};
}

// Constant-time compare, cf. paymentController checkout-signature check.
function verifyRazorpaySignature(req, secret) {
  const sig = req.headers['x-razorpay-signature'];
  if (!sig) return false;
  const raw = Buffer.isBuffer(req.rawBody) && req.rawBody.length
    ? req.rawBody
    : Buffer.from(JSON.stringify(req.body || {}));
  const expectedBuf = Buffer.from(crypto.createHmac('sha256', secret).update(raw).digest('hex'), 'utf8');
  const receivedBuf = Buffer.from(String(sig), 'utf8');
  return expectedBuf.length === receivedBuf.length && crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

router.post('/webhooks/razorpay', flagCheck, async (req, res) => {
  try {
    const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!secret) {
      // Fail CLOSED like paymentController: an unverifiable webhook is refused.
      return res.status(503).json({ error: 'Webhooks are not configured. Set RAZORPAY_WEBHOOK_SECRET.' });
    }
    if (!verifyRazorpaySignature(req, secret)) return res.status(401).json({ error: 'Bad webhook signature' });
    const payload = rawPayload(req);
    // Hint only — the service adopts the subscription row's own tenant, so a
    // forged ?tenant_id= cannot move another tenant's subscription.
    const tenantId = Number(req.query.tenant_id) || null;
    const out = await svc.handleRazorpayWebhook(pool, tenantId, {
      eventId: req.headers['x-razorpay-event-id'] || payload.id || payload.event_id,
      event: payload.event || null,
      payload,
    });
    res.json(out);
  } catch (err) {
    console.error('❌ [SUBS] webhook failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── MRR / churn (admin) ────────────────────────────────────────────────────────

router.get('/metrics/mrr', auth, authorize('admin', 'sub_admin'), requirePermission('payments', 'read'), flagCheck, async (req, res) => {
  try {
    const t = tenantIdOf(req.user);
    const r = await pool.query(
      `SELECT s.status, p.billing_cycle, p.amount_minor, p.currency, COUNT(*)::int AS n
         FROM subscriptions s JOIN subscription_plans p ON p.id = s.plan_id
        WHERE s.tenant_id = $1 GROUP BY 1,2,3,4`, [t]);
    const months = { weekly: 0.23, monthly: 1, quarterly: 3, half_yearly: 6, yearly: 12 };
    let mrrMinor = 0;
    const byStatus = {};
    for (const row of r.rows) {
      byStatus[row.status] = (byStatus[row.status] || 0) + row.n;
      if (['active', 'past_due', 'trial'].includes(row.status)) {
        mrrMinor += Math.round((row.amount_minor * row.n) / (months[row.billing_cycle] || 1));
      }
    }
    res.json({ mrr_minor_monthly: mrrMinor, by_status: byStatus, note: 'mixed-currency sums need fx conversion; per-plan currency in rows' });
  } catch (err) {
    console.error('❌ [SUBS] mrr failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

router.runDunning = svc.runDunning;

module.exports = router;
