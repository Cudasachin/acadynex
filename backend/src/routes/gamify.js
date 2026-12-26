/**
 * gamify.js — GAMIFICATION routes (flag: learn.gamify).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/gamify', require('./routes/gamify'));
 *
 * Own points/badges/streaks + leaderboard + staff award. Pure rules live in
 * services/features/socialRules.js (no DB there); SQL in socialService.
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
  flagCheck = require('../services/featureFlags').requireFlag('learn.gamify');
} catch (_) { /* fail open */ }

function sendErr(res, err, fallback) {
  if (err && err.status) return res.status(err.status).json({ error: err.message });
  return res.status(500).json({ error: fallback });
}

// ── me ───────────────────────────────────────────────────────────────────────

router.get('/me', auth, flagCheck, async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const [points, badges, streaks] = await Promise.all([
      svc.getPointsTotal(tid, req.user.id),
      svc.getUserBadges(req.user.id),
      svc.getStreaks(req.user.id),
    ]);
    return res.json({ user_id: req.user.id, points, badges, streaks });
  } catch (err) {
    console.error('❌ [gamify] GET /me failed:', err.message);
    return sendErr(res, err, 'Failed to load gamification profile');
  }
});

router.get('/badges', auth, flagCheck, async (req, res) => {
  try {
    return res.json(await svc.listBadges(tenantIdOf(req.user)));
  } catch (err) {
    console.error('❌ [gamify] GET /badges failed:', err.message);
    return sendErr(res, err, 'Failed to load badges');
  }
});

router.get('/leaderboard', auth, flagCheck, async (req, res) => {
  try {
    return res.json(await svc.getLeaderboard(tenantIdOf(req.user), req.query.limit));
  } catch (err) {
    console.error('❌ [gamify] GET /leaderboard failed:', err.message);
    return sendErr(res, err, 'Failed to load leaderboard');
  }
});

router.get('/streaks', auth, flagCheck, async (req, res) => {
  try {
    return res.json(await svc.getStreaks(req.user.id));
  } catch (err) {
    console.error('❌ [gamify] GET /streaks failed:', err.message);
    return sendErr(res, err, 'Failed to load streaks');
  }
});

// ── staff awards ─────────────────────────────────────────────────────────────

router.post(
  '/award',
  auth, flagCheck,
  authorize('teacher', 'admin', 'sub_admin'),
  requireManagerPermission('gamify', 'write'),
  async (req, res) => {
    try {
      const row = await svc.awardPoints(tenantIdOf(req.user), req.body?.user_id, req.body?.points, req.body?.reason);
      return res.status(201).json(row);
    } catch (err) {
      console.error('❌ [gamify] POST /award failed:', err.message);
      return sendErr(res, err, 'Failed to award points');
    }
  }
);

router.post(
  '/streaks',
  auth, flagCheck,
  authorize('teacher', 'admin', 'sub_admin'),
  requireManagerPermission('gamify', 'write'),
  async (req, res) => {
    try {
      const row = await svc.recordStreak(tenantIdOf(req.user), req.body?.user_id, req.body?.kind, req.body?.day);
      return res.status(201).json(row);
    } catch (err) {
      console.error('❌ [gamify] POST /streaks failed:', err.message);
      return sendErr(res, err, 'Failed to record streak');
    }
  }
);

module.exports = router;
