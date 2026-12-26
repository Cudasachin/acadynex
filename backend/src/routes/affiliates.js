/**
 * affiliates.js — AFFILIATE routes (flag: growth.affiliate).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/affiliates', require('./routes/affiliates'));
 *
 * Own link/stats, public click capture, admin CRUD, clicks/conversions
 * ledgers, conversion approval, payout runs. SQL lives in
 * services/growthService.js; pure rules in services/features/growthRules.js.
 */

'use strict';

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));
router.param('convId', numericIdParam('convId'));
router.param('payoutId', numericIdParam('payoutId'));

const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf } = require('../middleware/scope');
const svc = require('../services/growthService');

// Flag: featureFlags contract first, fail-open last (missing row = enabled).
let flagCheck = (req, res, next) => next();
try {
  flagCheck = require('../services/featureFlags').requireFlag('growth.affiliate');
} catch (_) { /* fail open */ }

// Audit: billing-slice auditLog first, silent last. Best-effort, never throws.
let _audit = null;
try {
  _audit = require('../services/auditLog').auditLog;
} catch (_) { _audit = null; }
function logAudit(fields) {
  if (!_audit) return;
  Promise.resolve(_audit(fields)).catch((e) => console.warn('⚠️ [affiliates] audit failed:', e.message));
}

function isPrivileged(user) {
  const r = String(user?.role || '').toLowerCase();
  return r === 'admin' || r === 'sub_admin';
}

function sendErr(res, err, fallback) {
  if (err && err.status) return res.status(err.status).json({ error: err.message });
  console.error(`❌ [affiliates] ${fallback}:`, err && err.message);
  return res.status(500).json({ error: fallback });
}

const adminBase = [auth, flagCheck, authorize('admin', 'sub_admin')];
// A sub_admin must actually hold the marketing module; authorize() alone let any
// manager (even one with no permissions) run affiliates, approvals and payouts.
const adminRead = [...adminBase, requireManagerPermission('marketing', 'read')];
const adminWrite = [...adminBase, requireManagerPermission('marketing', 'write')];

/** Admin, or the affiliate's own owner. Returns the row or null (sent). */
async function ownAffiliateOr404(req, res) {
  const row = await svc.getAffiliate(tenantIdOf(req.user), req.params.id);
  if (!row) {
    res.status(404).json({ error: 'Affiliate not found' });
    return null;
  }
  if (!isPrivileged(req.user) && String(row.user_id) !== String(req.user.id)) {
    res.status(403).json({ error: 'You can only view your own affiliate data' });
    return null;
  }
  return row;
}

// ── own link + stats ─────────────────────────────────────────────────────────

router.get('/mine', auth, flagCheck, async (req, res) => {
  try {
    const row = await svc.getAffiliateByUser(tenantIdOf(req.user), req.user.id);
    if (!row) return res.json({ affiliate: null });
    return res.json(await svc.affiliateStats(tenantIdOf(req.user), row.id));
  } catch (err) {
    return sendErr(res, err, 'Failed to load your affiliate profile');
  }
});

router.post('/mine', auth, flagCheck, async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const existing = await svc.getAffiliateByUser(tid, req.user.id);
    if (existing) return res.json(await svc.affiliateStats(tid, existing.id));
    const created = await svc.createAffiliate(tid, { user_id: req.user.id });
    return res.status(201).json(await svc.affiliateStats(tid, created.id));
  } catch (err) {
    return sendErr(res, err, 'Failed to join the affiliate program');
  }
});

router.get('/stats', auth, flagCheck, async (req, res) => {
  try {
    let affiliateId = null;
    if (req.query.affiliate_id && isPrivileged(req.user)) {
      affiliateId = Number.parseInt(req.query.affiliate_id, 10);
      if (!Number.isInteger(affiliateId) || affiliateId <= 0) {
        return res.status(400).json({ error: 'affiliate_id must be a valid id' });
      }
    } else {
      const row = await svc.getAffiliateByUser(tenantIdOf(req.user), req.user.id);
      if (!row) return res.status(404).json({ error: 'You are not an affiliate yet' });
      affiliateId = row.id;
    }
    return res.json(await svc.affiliateStats(tenantIdOf(req.user), affiliateId));
  } catch (err) {
    return sendErr(res, err, 'Failed to load affiliate stats');
  }
});

// Resolve a code for checkout attribution (no payout figures leaked).
router.get('/code/:code', auth, flagCheck, async (req, res) => {
  try {
    const row = await svc.getAffiliateByCode(tenantIdOf(req.user), req.params.code);
    if (!row || row.active === false) return res.status(404).json({ error: 'Unknown or inactive code' });
    return res.json({ id: row.id, code: row.code, active: row.active });
  } catch (err) {
    return sendErr(res, err, 'Failed to resolve affiliate code');
  }
});

// ── public click capture (D2C landing pages; authed calls stay tenant-scoped) ─

router.post('/click', flagCheck, async (req, res) => {
  try {
    const code = String(req.body?.code || '').trim();
    if (!code) return res.status(400).json({ error: 'code is required' });
    const aff = req.user
      ? await svc.getAffiliateByCode(tenantIdOf(req.user), code)
      : await svc.getAffiliateByCodeAny(code);
    if (!aff || aff.active === false) return res.status(404).json({ error: 'Unknown or inactive code' });
    await svc.recordClick(aff.id, req.ip);
    console.log(`👆 [affiliates] click on ${aff.code} from ${req.ip || '?'}`);
    return res.json({ ok: true });
  } catch (err) {
    return sendErr(res, err, 'Failed to record click');
  }
});

// ── admin CRUD ───────────────────────────────────────────────────────────────

router.get('/', ...adminRead, async (req, res) => {
  try {
    const active = req.query.active === undefined || req.query.active === ''
      ? undefined
      : String(req.query.active).toLowerCase() === 'true';
    return res.json(await svc.listAffiliates(tenantIdOf(req.user), { active }));
  } catch (err) {
    return sendErr(res, err, 'Failed to list affiliates');
  }
});

router.post('/', ...adminWrite, async (req, res) => {
  try {
    const row = await svc.createAffiliate(tenantIdOf(req.user), {
      user_id: req.body?.user_id,
      code: req.body?.code,
      commission_pct: req.body?.commission_pct,
    });
    logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'growth.affiliate.create', entity: 'affiliate', entityId: row.id, meta: { code: row.code } });
    return res.status(201).json(row);
  } catch (err) {
    return sendErr(res, err, 'Failed to create affiliate');
  }
});

router.get('/:id', auth, flagCheck, async (req, res) => {
  try {
    const row = await ownAffiliateOr404(req, res);
    if (!row) return;
    return res.json(await svc.affiliateStats(tenantIdOf(req.user), row.id));
  } catch (err) {
    return sendErr(res, err, 'Failed to load affiliate');
  }
});

router.put('/:id', ...adminWrite, async (req, res) => {
  try {
    const row = await svc.updateAffiliate(tenantIdOf(req.user), req.params.id, {
      commission_pct: req.body?.commission_pct,
      active: req.body?.active,
    });
    logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'growth.affiliate.update', entity: 'affiliate', entityId: row.id, meta: { commission_pct: row.commission_pct, active: row.active } });
    return res.json(row);
  } catch (err) {
    return sendErr(res, err, 'Failed to update affiliate');
  }
});

router.delete('/:id', ...adminWrite, async (req, res) => {
  try {
    const out = await svc.deleteAffiliate(tenantIdOf(req.user), req.params.id);
    logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'growth.affiliate.delete', entity: 'affiliate', entityId: out.id });
    return res.json(out);
  } catch (err) {
    return sendErr(res, err, 'Failed to delete affiliate');
  }
});

// ── ledgers (admin or owner) ─────────────────────────────────────────────────

router.get('/:id/clicks', auth, flagCheck, async (req, res) => {
  try {
    const row = await ownAffiliateOr404(req, res);
    if (!row) return;
    return res.json(await svc.listClicks(tenantIdOf(req.user), row.id, req.query.limit));
  } catch (err) {
    return sendErr(res, err, 'Failed to load clicks');
  }
});

router.get('/:id/conversions', auth, flagCheck, async (req, res) => {
  try {
    const row = await ownAffiliateOr404(req, res);
    if (!row) return;
    return res.json(await svc.listConversions(tenantIdOf(req.user), row.id, { status: req.query.status }));
  } catch (err) {
    return sendErr(res, err, 'Failed to load conversions');
  }
});

router.get('/:id/payouts', auth, flagCheck, async (req, res) => {
  try {
    const row = await ownAffiliateOr404(req, res);
    if (!row) return;
    return res.json(await svc.listPayouts(tenantIdOf(req.user), row.id));
  } catch (err) {
    return sendErr(res, err, 'Failed to load payouts');
  }
});

// ── approval + payout runs (admin) ───────────────────────────────────────────

router.post('/conversions/:convId/approve', ...adminWrite, async (req, res) => {
  try {
    const to = String(req.body?.action || '');
    const row = await svc.setConversionStatus(tenantIdOf(req.user), req.params.convId, to);
    logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: `growth.conversion.${to}`, entity: 'affiliate_conversion', entityId: row.id });
    return res.json(row);
  } catch (err) {
    return sendErr(res, err, 'Failed to decide conversion');
  }
});

router.post('/:id/payouts', ...adminWrite, async (req, res) => {
  try {
    const out = await svc.payoutRun(tenantIdOf(req.user), req.params.id, {
      period_start: req.body?.period_start,
      period_end: req.body?.period_end,
    });
    logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'growth.payout.run', entity: 'affiliate_payout', entityId: out.payout.id, meta: { total_minor: out.payout.total_minor, count: out.count } });
    return res.status(201).json(out);
  } catch (err) {
    return sendErr(res, err, 'Failed to run payout');
  }
});

router.post('/payouts/:payoutId/pay', ...adminWrite, async (req, res) => {
  try {
    const row = await svc.markPayoutPaid(tenantIdOf(req.user), req.params.payoutId);
    logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'growth.payout.paid', entity: 'affiliate_payout', entityId: row.id, meta: { total_minor: row.total_minor } });
    return res.json(row);
  } catch (err) {
    return sendErr(res, err, 'Failed to mark payout paid');
  }
});

module.exports = router;
