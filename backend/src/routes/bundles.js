/**
 * bundles.js — BUNDLE + D2C CHECKOUT routes (flag: growth.affiliate).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/bundles', require('./routes/bundles'));
 *
 * Public storefront reads (active bundles only), admin CRUD, authenticated
 * checkout that enrolls the buyer in every bundled course and mints payment
 * orders through the EXISTING payment order fns. SQL lives in
 * services/growthService.js; pure rules in services/features/growthRules.js.
 */

'use strict';

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));

const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf } = require('../middleware/scope');
const { resolveTenantByHost } = require('../middleware/tenantDomain');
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
  Promise.resolve(_audit(fields)).catch((e) => console.warn('⚠️ [bundles] audit failed:', e.message));
}

function isPrivileged(user) {
  const r = String(user?.role || '').toLowerCase();
  return r === 'admin' || r === 'sub_admin';
}

function sendErr(res, err, fallback) {
  if (err && err.status) return res.status(err.status).json({ error: err.message });
  console.error(`❌ [bundles] ${fallback}:`, err && err.message);
  return res.status(500).json({ error: fallback });
}

const adminOnly = [auth, flagCheck, authorize('admin', 'sub_admin'), requireManagerPermission('marketing', 'write')];

// ── storefront reads (public; guests see their Host domain's active bundles) ─
// Tenant resolves from the Host header like /branding/public and /i18n/:locale,
// so white-label storefronts serve the right catalog (default 1).

async function publicList(req, res) {
  try {
    const tid = req.user ? tenantIdOf(req.user) : await resolveTenantByHost(req.headers && req.headers.host);
    return res.json(await svc.listBundles(tid, { activeOnly: true }));
  } catch (err) {
    return sendErr(res, err, 'Failed to list bundles');
  }
}

async function adminList(req, res) {
  try {
    return res.json(await svc.listBundles(tenantIdOf(req.user), { activeOnly: false }));
  } catch (err) {
    return sendErr(res, err, 'Failed to list bundles');
  }
}

router.get('/', flagCheck, async (req, res) => {
  const all = String(req.query.all || '').toLowerCase() === 'true';
  if (!all) return publicList(req, res);
  // ?all=true is staff-only: run the real auth chain so a signed-in admin's
  // token is honoured (the old code read req.user on an unauthenticated route,
  // so it 403'd everyone including admins).
  return auth(req, res, () => authorize('admin', 'sub_admin')(req, res, () => requireManagerPermission('marketing', 'read')(req, res, () => adminList(req, res))));
});

router.get('/:id', flagCheck, async (req, res) => {
  try {
    const tid = req.user ? tenantIdOf(req.user) : await resolveTenantByHost(req.headers && req.headers.host);
    const full = await svc.getBundleWithCourses(tid, req.params.id);
    if (!full) return res.status(404).json({ error: 'Bundle not found' });
    if (full.active === false && (!req.user || !isPrivileged(req.user))) {
      return res.status(404).json({ error: 'Bundle not found' });
    }
    return res.json(full);
  } catch (err) {
    return sendErr(res, err, 'Failed to load bundle');
  }
});

// ── admin CRUD ───────────────────────────────────────────────────────────────

router.post('/', ...adminOnly, async (req, res) => {
  try {
    const full = await svc.createBundle(tenantIdOf(req.user), {
      name: req.body?.name,
      price_minor: req.body?.price_minor,
      currency: req.body?.currency,
      course_ids: req.body?.course_ids,
    });
    logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'growth.bundle.create', entity: 'bundle', entityId: full.id, meta: { name: full.name } });
    return res.status(201).json(full);
  } catch (err) {
    return sendErr(res, err, 'Failed to create bundle');
  }
});

router.put('/:id', ...adminOnly, async (req, res) => {
  try {
    const full = await svc.updateBundle(tenantIdOf(req.user), req.params.id, {
      name: req.body?.name,
      price_minor: req.body?.price_minor,
      currency: req.body?.currency,
      active: req.body?.active,
      course_ids: req.body?.course_ids,
    });
    logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'growth.bundle.update', entity: 'bundle', entityId: full.id });
    return res.json(full);
  } catch (err) {
    return sendErr(res, err, 'Failed to update bundle');
  }
});

router.delete('/:id', ...adminOnly, async (req, res) => {
  try {
    const out = await svc.deleteBundle(tenantIdOf(req.user), req.params.id);
    logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'growth.bundle.delete', entity: 'bundle', entityId: out.id });
    return res.json(out);
  } catch (err) {
    return sendErr(res, err, 'Failed to delete bundle');
  }
});

// ── D2C checkout ─────────────────────────────────────────────────────────────

router.post('/:id/checkout', auth, flagCheck, async (req, res) => {
  try {
    // A buyer pays for THEMSELF unless staff check out on a student's behalf.
    let buyerId = req.user.id;
    if (req.body?.user_id !== undefined && String(req.body.user_id) !== String(req.user.id)) {
      if (!isPrivileged(req.user)) {
        return res.status(403).json({ error: 'Only staff may check out for another student' });
      }
      buyerId = Number.parseInt(req.body.user_id, 10);
      if (!Number.isInteger(buyerId) || buyerId <= 0) {
        return res.status(400).json({ error: 'user_id must be a valid user id' });
      }
    }
    const out = await svc.checkoutBundle({
      tenantId: tenantIdOf(req.user),
      bundleId: req.params.id,
      buyer: { id: buyerId, role: req.user.role },
      affiliateCode: req.body?.affiliate_code || null,
    });
    return res.status(201).json(out);
  } catch (err) {
    return sendErr(res, err, 'Checkout failed');
  }
});

module.exports = router;
