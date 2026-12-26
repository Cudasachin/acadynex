'use strict';

/**
 * waSender.js — direct-sender WhatsApp admin API (Baileys bridge).
 *
 * Mount: app.use('/api/wa-sender', require('./routes/waSender'));
 *
 * GET  /status      bridge state + sender number (platform staff)
 * PUT  /number      { phone } set sender number, reset pairing (platform owner)
 * POST /pair        request an 8-char pairing code (platform owner)
 * POST /test        { to, message } send one message (platform owner)
 * POST /disconnect  logout + wipe session (platform owner)
 *
 * All endpoints are restricted to the PLATFORM tenant (tenant 1): the bridge is
 * a single shared session, so a per-institute admin must not be able to control it.
 */

const express = require('express');
const router = express.Router();

const { auth } = require('../middleware/auth');
const { tenantIdOf, isPrivileged } = require('../middleware/scope');
const bridge = require('../services/waBridge');

// The Baileys bridge is ONE platform-wide session (waBridge hardcodes tenant 1),
// not a per-institute resource. requireAdminOnly alone let any tenant's institute
// owner re-pair, renumber or disconnect the shared sender. Only the platform
// tenant's owner may control it.
const PLATFORM_TENANT_ID = 1;
function requirePlatformAdmin(req, res, next) {
  if (req.user.role === 'admin' && tenantIdOf(req.user) === PLATFORM_TENANT_ID) return next();
  return res.status(403).json({ error: 'Only the platform owner may manage the WhatsApp sender' });
}
function requirePlatformPrivileged(req, res, next) {
  if (isPrivileged(req.user) && tenantIdOf(req.user) === PLATFORM_TENANT_ID) return next();
  return res.status(403).json({ error: 'The WhatsApp sender is managed by the platform owner' });
}

let auditLog = async () => null;
try {
  ({ auditLog } = require('../services/auditLog'));
} catch (_) { /* best-effort */ }

function sendError(res, err, fallback) {
  if (err && err.status) return res.status(err.status).json({ error: err.message });
  console.error('❌ [WABA] route failed:', err && err.message);
  return res.status(500).json({ error: fallback });
}

router.get('/status', auth, requirePlatformPrivileged, async (req, res) => {
  try {
    res.json({ sender_phone: await bridge.senderPhone(), ...bridge.status() });
  } catch (err) {
    sendError(res, err, 'Server error');
  }
});

router.put('/number', auth, requirePlatformAdmin, async (req, res) => {
  try {
    const out = await bridge.setNumber((req.body || {}).phone);
    await auditLog({ tenantId: 1, actorId: req.user.id, action: 'wa.number_set', entity: 'whatsapp_configs', entityId: null, meta: { phone: out.phone } });
    res.json(out);
  } catch (err) {
    sendError(res, err, 'Server error');
  }
});

router.post('/pair', auth, requirePlatformAdmin, async (req, res) => {
  try {
    const out = await bridge.pair();
    await auditLog({ tenantId: 1, actorId: req.user.id, action: 'wa.pair_requested', entity: 'whatsapp_configs', entityId: null, meta: {} });
    res.json(out);
  } catch (err) {
    sendError(res, err, 'Server error');
  }
});

router.get('/qr', auth, requirePlatformAdmin, async (req, res) => {
  try {
    await bridge.ensureStarted();
    const qr = bridge.lastQrCode();
    if (!qr) return res.status(404).json({ error: 'No QR yet — retry in a few seconds' });
    const QRCode = require('qrcode');
    res.json({ qr: await QRCode.toDataURL(qr, { margin: 1, width: 280 }) });
  } catch (err) {
    sendError(res, err, 'Server error');
  }
});

router.post('/test', auth, requirePlatformAdmin, async (req, res) => {
  try {
    const body = req.body || {};
    const r = await bridge.sendText(body.to, body.message || 'Acadynex WhatsApp sender is live ✅');
    await auditLog({ tenantId: 1, actorId: req.user.id, action: 'wa.test_sent', entity: 'whatsapp_configs', entityId: null, meta: { to: body.to } });
    res.json({ sent: true, id: r && r.key && r.key.id });
  } catch (err) {
    sendError(res, err, 'Server error');
  }
});

router.post('/disconnect', auth, requirePlatformAdmin, async (req, res) => {
  try {
    await bridge.disconnect();
    await auditLog({ tenantId: 1, actorId: req.user.id, action: 'wa.disconnected', entity: 'whatsapp_configs', entityId: null, meta: {} });
    res.json({ disconnected: true });
  } catch (err) {
    sendError(res, err, 'Server error');
  }
});

module.exports = router;
