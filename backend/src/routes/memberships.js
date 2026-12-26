/**
 * memberships.js — MEMBERSHIPS routes (flag: learn.memberships).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/memberships', require('./routes/memberships'));
 *
 * Tier catalog + own tier + admin assignment. Rank gating itself is the pure
 * tierGateCheck in services/features/socialRules.js.
 */

'use strict';

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));
router.param('userId', numericIdParam('userId'));

const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf } = require('../middleware/scope');
const svc = require('../services/socialService');

// Flag: featureFlags contract first, fail-open last (missing row = enabled).
let flagCheck = (req, res, next) => next();
try {
  flagCheck = require('../services/featureFlags').requireFlag('learn.memberships');
} catch (_) { /* fail open */ }

function sendErr(res, err, fallback) {
  if (err && err.status) return res.status(err.status).json({ error: err.message });
  return res.status(500).json({ error: fallback });
}

router.get('/tiers', auth, flagCheck, async (req, res) => {
  try {
    return res.json(await svc.listTiers(tenantIdOf(req.user)));
  } catch (err) {
    console.error('❌ [memberships] GET /tiers failed:', err.message);
    return sendErr(res, err, 'Failed to load tiers');
  }
});

router.get('/mine', auth, flagCheck, async (req, res) => {
  try {
    const tier = await svc.getMemberTier(tenantIdOf(req.user), req.user.id);
    if (!tier) return res.status(404).json({ error: 'No membership tier assigned yet' });
    return res.json(tier);
  } catch (err) {
    console.error('❌ [memberships] GET /mine failed:', err.message);
    return sendErr(res, err, 'Failed to load membership');
  }
});

router.put(
  '/user/:userId',
  auth, flagCheck,
  authorize('admin', 'sub_admin'),
  requireManagerPermission('memberships', 'write'),
  async (req, res) => {
    try {
      const row = await svc.setMemberTier(tenantIdOf(req.user), req.params.userId, req.body?.tier_id);
      return res.json(row);
    } catch (err) {
      console.error('❌ [memberships] PUT /user/:userId failed:', err.message);
      return sendErr(res, err, 'Failed to set tier');
    }
  }
);

module.exports = router;
