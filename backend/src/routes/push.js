/**
 * push.js — WEB-PUSH routes (flag: mobile.push).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/push', require('./routes/push'));
 *
 * POST /subscribe     save/upsert MY subscription {endpoint, keys, platform?}
 * POST /unsubscribe   delete MY subscription {endpoint}
 * GET  /mine          my subscriptions + VAPID public key for the client subscribe call
 * POST /test-send     staff: fan-out one notification (in-app + encrypted VAPID
 *                     web-push to stored subscriptions; degrades to in-app only
 *                     without VAPID keys)
 */

'use strict';

const express = require('express');
const router = express.Router();

const { auth, authorize, requirePermission } = require('../middleware/auth');
const { tenantIdOf } = require('../middleware/scope');
const svc = require('../services/pushService');

let flagCheck = (req, res, next) => next();
try {
  flagCheck = require('../services/featureFlags').requireFlag('mobile.push');
} catch (_) { /* fail open */ }

const ROLES = ['student', 'teacher', 'admin', 'sub_admin', 'channel_partner'];

function sendError(res, err, fallback) {
  if (err && err.status === 404) return res.status(404).json({ error: err.message });
  if (err && err.status === 400) return res.status(400).json({ error: err.message });
  return res.status(500).json({ error: fallback });
}

router.post('/subscribe', auth, flagCheck, authorize(...ROLES), async (req, res) => {
  try {
    const out = await svc.saveSubscription({
      tenantId: tenantIdOf(req.user),
      userId: req.user.id,
      endpoint: (req.body || {}).endpoint,
      keys: (req.body || {}).keys,
      platform: (req.body || {}).platform,
    });
    return res.status(201).json(out);
  } catch (err) {
    console.error('❌ [push] POST /subscribe failed:', err.message);
    return sendError(res, err, 'Failed to save push subscription');
  }
});

router.post('/unsubscribe', auth, flagCheck, authorize(...ROLES), async (req, res) => {
  try {
    return res.json(await svc.removeSubscription({
      tenantId: tenantIdOf(req.user),
      userId: req.user.id,
      endpoint: (req.body || {}).endpoint,
    }));
  } catch (err) {
    console.error('❌ [push] POST /unsubscribe failed:', err.message);
    return sendError(res, err, 'Failed to remove push subscription');
  }
});

router.get('/mine', auth, flagCheck, authorize(...ROLES), async (req, res) => {
  try {
    return res.json({
      subscriptions: await svc.listMine({ tenantId: tenantIdOf(req.user), userId: req.user.id }),
      vapid_public_key: svc.vapidPublicKey(),
      vapid_configured: svc.vapidConfigured(),
    });
  } catch (err) {
    console.error('❌ [push] GET /mine failed:', err.message);
    return res.status(500).json({ error: 'Failed to load push subscriptions' });
  }
});

router.post('/test-send', auth, flagCheck, authorize('admin', 'sub_admin'), requirePermission('announcements', 'write'), async (req, res) => {
  try {
    const body = req.body || {};
    return res.json(await svc.fanOut({
      tenantId: tenantIdOf(req.user),
      userId: body.user_id || req.user.id,
      title: body.title || 'Test notification',
      message: body.message || 'Push fan-out is wired (in-app + web-push).',
      url: body.url,
      tag: body.tag,
      actorId: req.user.id,
    }));
  } catch (err) {
    console.error('❌ [push] POST /test-send failed:', err.message);
    return sendError(res, err, 'Failed to send test notification');
  }
});

module.exports = router;
