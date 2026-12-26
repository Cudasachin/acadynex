'use strict';

/**
 * subscriptionService.js — subscription plans + lifecycle + dunning (no routes).
 *
 * Gateway: live Razorpay client only when RAZORPAY_KEY_ID + RAZORPAY_KEY_SECRET
 * are set AND the `razorpay` dep loads; otherwise FakeGateway (in-memory) so
 * every flow works standalone. Dep API used: plans.create/fetch,
 * subscriptions.create/fetch/cancel/pause/resume (verified in dep dist).
 *
 * WEBHOOK EVENT NAMES: VERIFIED 2026-11-10 against official docs
 * (https://razorpay.com/docs/webhooks/subscriptions — mirrored at curlec.com):
 * subscription.activated/.authenticated/.cancelled/.charged/.completed/
 * .halted/.paused/.pending/.resumed/.updated. The spec's
 * "subscription.charge.succeeded" does NOT exist. handleRazorpayWebhook maps
 * the event name FIRST and falls back to payload-status linkage for unknown
 * or future events.
 *
 * Money: integer MINOR units. All SQL scoped by tenant_id.
 */

const rules = require('./features/subscriptionRules');

let Razorpay = null;
try { Razorpay = require('razorpay'); } catch { Razorpay = null; }

let isEnabled = async () => true;
try { ({ isEnabled } = require('./featureFlags')); } catch { /* fail-open */ }

let auditLog = async () => null;
try { ({ auditLog } = require('./auditLog')); } catch { /* best-effort */ }

let fxService = null;
try { fxService = require('./fxService'); } catch { fxService = null; }

const FLAG = 'billing.subscriptions';
const CYCLES = ['weekly', 'monthly', 'quarterly', 'half_yearly', 'yearly'];
const tid = (v) => Number(v) || 1;

// ── Gateway (lazy) ──────────────────────────────────────────────────────────

function liveClient() {
  if (!Razorpay || !process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) return null;
  try {
    return new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET });
  } catch (err) {
    console.warn('[SUBS] Razorpay init failed, using FakeGateway:', err.message);
    return null;
  }
}

const _fakeSubs = new Map(); // id -> { planId, status }
let _seq = 0;
const _fid = (p) => `${p}_fake_${Date.now().toString(36)}_${(_seq += 1)}`;

const FakeGateway = {
  async createPlan(p) { return { id: _fid('plan'), ...p }; },
  async createSubscription({ planId }) {
    const id = _fid('sub');
    _fakeSubs.set(id, { planId, status: 'active' });
    return { id, plan_id: planId, status: 'active' };
  },
  async fetchSubscription(id) {
    return { id, status: (_fakeSubs.get(id) || {}).status || 'active' };
  },
  async cancelSubscription(id) { _fakeSubs.set(id, { ..._fakeSubs.get(id), status: 'cancelled' }); return { id, status: 'cancelled' }; },
  async pauseSubscription(id) { _fakeSubs.set(id, { ..._fakeSubs.get(id), status: 'paused' }); return { id, status: 'paused' }; },
  async resumeSubscription(id) { _fakeSubs.set(id, { ..._fakeSubs.get(id), status: 'active' }); return { id, status: 'active' }; },
};

async function gwCreatePlan(input) {
  const c = liveClient();
  if (!c) return FakeGateway.createPlan(input);
  const period = { weekly: 'weekly', monthly: 'monthly', quarterly: 'quarterly', half_yearly: 'half-yearly', yearly: 'yearly' }[input.billingCycle] || 'monthly';
  return c.plans.create({ period, interval: 1, item: { name: String(input.name).slice(0, 200), amount: input.amountMinor, currency: input.currency } });
}

async function gwSub(op, ...args) {
  const c = liveClient();
  const id = args[0];
  if (!c || (id && String(id).includes('_fake_'))) return FakeGateway[op](...args);
  const map = { createSubscription: 'create', fetchSubscription: 'fetch', cancelSubscription: 'cancel', pauseSubscription: 'pause', resumeSubscription: 'resume' };
  return c.subscriptions[map[op]](...args);
}

// ── Helpers ─────────────────────────────────────────────────────────────────

async function guardFlag(tenantId) {
  if (!(await isEnabled(tid(tenantId), FLAG))) {
    const e = new Error(`Module disabled for tenant (${FLAG})`);
    e.code = 'FLAG_DISABLED'; e.status = 403;
    throw e;
  }
}

// invoiceService is built in parallel: dynamic require, skip-with-log fallback.
async function autoInvoice(pool, tenantId, payload) {
  let inv = null;
  try { inv = require('./invoiceService'); } catch { inv = null; }
  if (!inv || typeof inv.issueInvoice !== 'function') {
    console.log('[SUBS] invoiceService absent — skipping auto-invoice');
    return null;
  }
  try {
    // issueInvoice takes ONE options object and derives totals from `lines`
    // ([{ qty, rate_minor }]). The old positional call (pool, tenantId, payload)
    // never matched that signature, so every auto-invoice silently failed.
    const amountMinor = Math.max(0, Math.round(Number(payload && payload.amountMinor) || 0));
    if (amountMinor <= 0) return null; // nothing to invoice
    return await inv.issueInvoice({
      tenantId: tid(tenantId),
      studentId: payload.studentId,
      lines: [{ qty: 1, rate_minor: amountMinor, description: (payload && payload.memo) || 'Subscription' }],
      currency: (payload && payload.currency) || 'INR',
      gstPercent: 0, // the plan amount is the final charge; the invoice total must equal it
      meta: { source: 'subscription', memo: (payload && payload.memo) || null },
    });
  } catch (err) {
    console.warn('[SUBS] auto-invoice failed, skipped:', err.message);
    return null;
  }
}

const { addUtcMonthsClamped } = require('../utils/money');

function periodEnd(from, cycle) {
  const d = new Date(from);
  if (cycle === 'weekly') {
    d.setUTCDate(d.getUTCDate() + 7);
    return d;
  }
  return addUtcMonthsClamped(d, rules.MONTHS_PER_CYCLE[cycle] || 1);
}

// ── Plans ───────────────────────────────────────────────────────────────────

async function listPlans(pool, tenantId, { activeOnly = true } = {}) {
  const r = await pool.query(
    `SELECT * FROM subscription_plans WHERE tenant_id = $1${activeOnly ? ' AND active IS NOT FALSE' : ''} ORDER BY id`,
    [tid(tenantId)]
  );
  return r.rows;
}

async function createPlan(pool, tenantId, { name, amountMinor, currency = 'INR', billingCycle = 'monthly', features = null }, actorId = null) {
  await guardFlag(tenantId);
  const minor = Math.round(Number(amountMinor));
  if (!name || !(minor >= 0)) throw new RangeError('name + non-negative integer amountMinor required');
  const cur = String(currency).toUpperCase();
  if (!/^[A-Z]{3}$/.test(cur)) throw new RangeError('currency must be ISO-4217');
  if (!CYCLES.includes(billingCycle)) throw new RangeError(`billingCycle must be one of ${CYCLES.join(',')}`);
  if (fxService && typeof fxService.isCurrencyAllowed === 'function') {
    try { if (!(await fxService.isCurrencyAllowed(tid(tenantId), cur))) throw new RangeError(`currency ${cur} not allowed`); } catch (e) { if (e instanceof RangeError) throw e; }
  }
  const gp = await gwCreatePlan({ name, amountMinor: minor, currency: cur, billingCycle });
  const r = await pool.query(
    `INSERT INTO subscription_plans (tenant_id, name, amount_minor, currency, billing_cycle, features, razorpay_plan_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [tid(tenantId), name, minor, cur, billingCycle, features ? JSON.stringify(features) : null, gp.id || null]
  );
  await auditLog({ tenantId: tid(tenantId), actorId, action: 'subscription.plan_created', entity: 'subscription_plan', entityId: r.rows[0].id, meta: { minor, cur } });
  return r.rows[0];
}

// ── Lifecycle ───────────────────────────────────────────────────────────────

async function subscribe(pool, tenantId, { studentId, planId, trialDays = 0 }, actorId = null) {
  await guardFlag(tenantId);
  const sid = Number(studentId);
  if (!(sid > 0)) throw new RangeError('studentId required');
  const p = await pool.query('SELECT * FROM subscription_plans WHERE tenant_id = $1 AND id = $2', [tid(tenantId), planId]);
  if (!p.rows.length) throw new RangeError('plan not found');
  const plan = p.rows[0];
  const start = new Date();
  const trial = Number(trialDays) > 0;
  const status = trial ? 'trial' : 'active';
  const end = trial ? new Date(start.getTime() + Number(trialDays) * 86400000) : periodEnd(start, plan.billing_cycle);
  const gs = await gwSub('createSubscription', { planId: plan.razorpay_plan_id, plan_id: plan.razorpay_plan_id });
  const r = await pool.query(
    `INSERT INTO subscriptions (tenant_id, student_id, plan_id, status, current_period_start, current_period_end, razorpay_subscription_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [tid(tenantId), sid, plan.id, status, start.toISOString(), end.toISOString(), gs.id || null]
  );
  if (!trial) await autoInvoice(pool, tenantId, { studentId: sid, amountMinor: plan.amount_minor, currency: plan.currency, memo: `Subscription ${r.rows[0].id} — ${plan.name}` });
  await auditLog({ tenantId: tid(tenantId), actorId, action: 'subscription.created', entity: 'subscription', entityId: r.rows[0].id, meta: { planId: plan.id, status } });
  return r.rows[0];
}

async function changePlan(pool, tenantId, subscriptionId, newPlanId, { now = new Date(), actorId = null } = {}) {
  await guardFlag(tenantId);
  const s = await pool.query('SELECT * FROM subscriptions WHERE tenant_id = $1 AND id = $2', [tid(tenantId), subscriptionId]);
  if (!s.rows.length) throw new RangeError('subscription not found');
  const sub = s.rows[0];
  if (!['trial', 'active', 'past_due'].includes(sub.status)) throw new RangeError(`cannot change plan from ${sub.status}`);
  const p = await pool.query('SELECT * FROM subscription_plans WHERE tenant_id = $1 AND id = $2', [tid(tenantId), newPlanId]);
  if (!p.rows.length) throw new RangeError('new plan not found');
  const old = await pool.query('SELECT * FROM subscription_plans WHERE tenant_id = $1 AND id = $2', [tid(tenantId), sub.plan_id]);
  const oldPlan = old.rows[0] || { amount_minor: 0, billing_cycle: p.rows[0].billing_cycle };
  // Trial subscriptions have not paid for their trial window, so oldMinor for proration credit is 0.
  const effectiveOldMinor = sub.status === 'trial' ? 0 : oldPlan.amount_minor;
  const pr = rules.prorateAmount({ oldMinor: effectiveOldMinor, newMinor: p.rows[0].amount_minor, periodStart: sub.current_period_start, periodEnd: sub.current_period_end, now });
  const nowDate = new Date(now);
  const newEnd = (sub.status === 'trial' || oldPlan.billing_cycle !== p.rows[0].billing_cycle)
    ? periodEnd(nowDate, p.rows[0].billing_cycle).toISOString()
    : sub.current_period_end;
  const newStart = (sub.status === 'trial' || oldPlan.billing_cycle !== p.rows[0].billing_cycle)
    ? nowDate.toISOString()
    : sub.current_period_start;
  const r = await pool.query(
    `UPDATE subscriptions
        SET plan_id = $1,
            current_period_start = $2,
            current_period_end = $3,
            updated_at = NOW()
      WHERE tenant_id = $4 AND id = $5 RETURNING *`,
    [p.rows[0].id, newStart, newEnd, tid(tenantId), subscriptionId]
  );
  if (pr.dueMinor > 0) await autoInvoice(pool, tenantId, { studentId: sub.student_id, amountMinor: pr.dueMinor, currency: p.rows[0].currency, memo: `Plan change ${sub.plan_id}->${p.rows[0].id} (prorated)` });
  await auditLog({ tenantId: tid(tenantId), actorId, action: 'subscription.plan_changed', entity: 'subscription', entityId: sub.id, meta: pr });
  return { subscription: r.rows[0], proration: pr };
}

async function transition(pool, tenantId, subscriptionId, to, actorId, action) {
  await guardFlag(tenantId);
  const s = await pool.query('SELECT * FROM subscriptions WHERE tenant_id = $1 AND id = $2', [tid(tenantId), subscriptionId]);
  if (!s.rows.length) throw new RangeError('subscription not found');
  const sub = s.rows[0];
  if (!rules.canTransition(sub.status, to)) throw new RangeError(`illegal transition ${sub.status} -> ${to}`);
  if (sub.razorpay_subscription_id) {
    if (to === 'cancelled') await gwSub('cancelSubscription', sub.razorpay_subscription_id);
    else if (to === 'paused') await gwSub('pauseSubscription', sub.razorpay_subscription_id);
    else if (to === 'active' && sub.status === 'paused') await gwSub('resumeSubscription', sub.razorpay_subscription_id);
  }
  const r = await pool.query(
    'UPDATE subscriptions SET status = $1, updated_at = NOW() WHERE tenant_id = $2 AND id = $3 RETURNING *',
    [to, tid(tenantId), subscriptionId]
  );
  await auditLog({ tenantId: tid(tenantId), actorId, action, entity: 'subscription', entityId: sub.id, meta: { from: sub.status, to } });
  return r.rows[0];
}

async function pauseSubscription(pool, tenantId, subscriptionId, actorId = null) {
  return transition(pool, tenantId, subscriptionId, 'paused', actorId, 'subscription.paused');
}

async function cancelSubscription(pool, tenantId, subscriptionId, actorId = null) {
  return transition(pool, tenantId, subscriptionId, 'cancelled', actorId, 'subscription.cancelled');
}

async function getMySubscription(pool, tenantId, studentId) {
  const r = await pool.query(
    'SELECT * FROM subscriptions WHERE tenant_id = $1 AND student_id = $2 ORDER BY id DESC LIMIT 1',
    [tid(tenantId), Number(studentId)]
  );
  return r.rows[0] || null;
}

function isSubscriptionActive(status, periodEndValue, now = new Date()) {
  if (status === 'active') return true;
  if (status === 'trial' || status === 'past_due') return periodEndValue ? new Date(periodEndValue) > new Date(now) : true;
  return false;
}

// ── Webhook (generic event, inbox-first replay guard) ───────────────────────

function providerSubId(payload) {
  const p = payload || {};
  return p.subscription_id || p.subscriptionId
    || (p.subscription && (p.subscription.id || p.subscription.subscription_id))
    || (p.entity && (p.entity.subscription_id || p.entity.id))
    || (p.payload && p.payload.subscription && p.payload.subscription.entity && p.payload.subscription.entity.id)
    || null;
}

function providerStatus(payload) {
  const p = payload || {};
  const s = p.status || (p.subscription && p.subscription.status) || (p.entity && p.entity.status)
    || (p.payload && p.payload.subscription && p.payload.subscription.entity && p.payload.subscription.entity.status);
  return s ? String(s).toLowerCase() : null;
}

// Webhook event name → internal status (verified, see header). `updated` carries
// no direction, so the handler re-fetches live status for it. Payload-status
// mapping stays as fallback for unknown/future events.
const EVENT_STATUS = {
  'subscription.activated': 'active',
  'subscription.authenticated': 'active',
  'subscription.resumed': 'active',
  'subscription.charged': 'active',
  'subscription.pending': 'past_due',
  'subscription.halted': 'paused',
  'subscription.paused': 'paused',
  'subscription.cancelled': 'cancelled',
  'subscription.completed': 'expired',
  'subscription.updated': null,
};

// Provider status → internal status. Only applied when canTransition allows.
const STATUS_MAP = { authenticated: 'active', active: 'active', created: 'trial', pending: 'past_due', halted: 'paused', paused: 'paused', cancelled: 'cancelled', completed: 'expired', expired: 'expired' };

async function handleRazorpayWebhook(pool, tenantId, { eventId, event, payload }) {
  if (!eventId) throw new RangeError('eventId required');
  const inbox = await pool.query(
    `INSERT INTO webhook_inbox (provider, event_id, event_type, payload, status)
     VALUES ('razorpay', $1, $2, $3, 'pending')
     ON CONFLICT (event_id) DO NOTHING RETURNING id`,
    [String(eventId), event ? String(event) : null, JSON.stringify(payload || null)]
  );
  if (!inbox.rows.length) return { duplicate: true }; // replay guard
  const inboxId = inbox.rows[0].id;
  const done = (status, note) => pool.query(
    'UPDATE webhook_inbox SET status = $1, processed_at = NOW() WHERE id = $2', [`${status}${note ? `:${note}` : ''}`, inboxId]
  );
  try {
    const rzpId = providerSubId(payload);
    if (!rzpId) { await done('processed', 'unmapped'); return { ok: true, mapped: false }; }
    // The tenant hint comes from the webhook URL query (?tenant_id=), so it is
    // client-controlled: try it first, then fall back to the subscription row
    // itself and adopt ITS tenant for every write below.
    let s = { rows: [] };
    if (tenantId != null) {
      s = await pool.query(
        'SELECT * FROM subscriptions WHERE tenant_id = $1 AND razorpay_subscription_id = $2',
        [tid(tenantId), String(rzpId)]
      );
    }
    if (!s.rows.length) {
      s = await pool.query(
        'SELECT * FROM subscriptions WHERE razorpay_subscription_id = $1 LIMIT 1',
        [String(rzpId)]
      );
    }
    if (!s.rows.length) { await done('processed', 'unknown-subscription'); return { ok: true, mapped: false }; }
    const sub = s.rows[0];
    const effTenant = Number(sub.tenant_id) || 1;
    let target = (event && Object.hasOwn(EVENT_STATUS, event) ? EVENT_STATUS[event] : undefined)
      ?? STATUS_MAP[providerStatus(payload)] ?? null;
    if (event === 'subscription.updated') {
      try {
        const live = await gwSub('fetchSubscription', String(rzpId));
        target = STATUS_MAP[String(live && live.status).toLowerCase()] || sub.status;
      } catch { target = null; }
    }
    if (!target) { await done('processed', 'unmapped'); return { ok: true, mapped: false }; }
    if (!rules.canTransition(sub.status, target)) { await done('processed', 'illegal-transition'); return { ok: true, mapped: false }; }
    await pool.query('UPDATE subscriptions SET status = $1, updated_at = NOW() WHERE tenant_id = $2 AND id = $3', [target, effTenant, sub.id]);
    if (event === 'subscription.charged' || (target === 'active' && sub.status !== 'active')) {
      const pl = await pool.query('SELECT * FROM subscription_plans WHERE tenant_id = $1 AND id = $2', [effTenant, sub.plan_id]);
      if (pl.rows.length) {
        if (event === 'subscription.charged') {
          const anchor = sub.current_period_end && new Date(sub.current_period_end) > new Date()
            ? new Date(sub.current_period_end)
            : new Date();
          const nextEnd = periodEnd(anchor, pl.rows[0].billing_cycle);
          await pool.query(
            `UPDATE subscriptions
                SET current_period_start = $1, current_period_end = $2, updated_at = NOW()
              WHERE tenant_id = $3 AND id = $4`,
            [anchor.toISOString(), nextEnd.toISOString(), effTenant, sub.id]
          );
        }
        await autoInvoice(pool, effTenant, { studentId: sub.student_id, amountMinor: pl.rows[0].amount_minor, currency: pl.rows[0].currency, memo: `Renewal — subscription ${sub.id}` });
      }
    }
    await auditLog({ tenantId: effTenant, actorId: null, action: 'subscription.webhook', entity: 'subscription', entityId: sub.id, meta: { event: event || null, from: sub.status, to: target } });
    await done('processed', target);
    return { ok: true, mapped: true, from: sub.status, to: target };
  } catch (err) {
    await done('failed', null);
    return { ok: false, error: err.message };
  }
}

// ── Dunning ─────────────────────────────────────────────────────────────────

async function runDunning(pool, tenantId = null) {
  const args = tenantId == null ? [] : [tid(tenantId)];
  const r = await pool.query(
    `SELECT id, tenant_id, student_id, plan_id, razorpay_subscription_id, current_period_end, updated_at
     FROM subscriptions WHERE status = 'past_due'${args.length ? ' AND tenant_id = $1' : ''} ORDER BY id LIMIT 200`,
    args
  );
  const out = { scanned: r.rows.length, retried: 0, recovered: 0, errors: 0 };
  for (const sub of r.rows) {
    let fails = 0;
    try {
      const c = await pool.query('SELECT dunning_attempts FROM subscriptions WHERE id = $1', [sub.id]);
      fails = Number((c.rows[0] || {}).dunning_attempts) || 0;
    } catch { fails = 0; } // spec-minimal schema has no counter column
    const waitMs = rules.dunningSchedule(fails + 1) * 3600000;
    const lastTry = new Date(sub.updated_at || sub.current_period_end || 0).getTime();
    if (Date.now() - lastTry < waitMs) continue; // not due yet
    out.retried += 1;
    try {
      const live = sub.razorpay_subscription_id ? await gwSub('fetchSubscription', sub.razorpay_subscription_id) : null;
      if (live && ['active', 'authenticated'].includes(String(live.status).toLowerCase())) {
        await pool.query("UPDATE subscriptions SET status = 'active', updated_at = NOW() WHERE id = $1", [sub.id]);
        const pl = await pool.query('SELECT * FROM subscription_plans WHERE tenant_id = $1 AND id = $2', [sub.tenant_id, sub.plan_id]);
        if (pl.rows.length) await autoInvoice(pool, sub.tenant_id, { studentId: sub.student_id, amountMinor: pl.rows[0].amount_minor, currency: pl.rows[0].currency, memo: `Dunning recovery — subscription ${sub.id}` });
        await auditLog({ tenantId: sub.tenant_id, actorId: null, action: 'subscription.dunning_recovered', entity: 'subscription', entityId: sub.id, meta: { fails } });
        out.recovered += 1;
      } else {
        try {
          await pool.query('UPDATE subscriptions SET dunning_attempts = COALESCE(dunning_attempts,0)+1, last_dunning_at = NOW(), updated_at = NOW() WHERE id = $1', [sub.id]);
        } catch {
          await pool.query('UPDATE subscriptions SET updated_at = NOW() WHERE id = $1', [sub.id]); // minimal schema: updated_at is the retry marker
        }
      }
    } catch (err) {
      out.errors += 1;
      console.warn(`[SUBS] dunning failed for sub ${sub.id}:`, err.message);
    }
  }
  return out;
}

module.exports = {
  listPlans,
  createPlan,
  subscribe,
  changePlan,
  pauseSubscription,
  cancelSubscription,
  getMySubscription,
  handleRazorpayWebhook,
  runDunning,
  isSubscriptionActive,
  autoInvoice,
};
