/**
 * drm.js — DRM policy routes (flag: media.drm).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/drm', require('./routes/drm'));
 *
 * Policy CRUD + playback check (device limits via deviceIdentity,
 * short-lived signed URLs). Frontend watermark stays in
 * frontend/src/components/DynamicWatermark.jsx — pass
 * `watermark: check.watermark` from POST /check into <DynamicWatermark
 * enabled={...}>; no rebuild here.
 */

'use strict';

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));

const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf } = require('../middleware/scope');
const svc = require('../services/drmService');
// The static /uploads and /class-recordings handlers treat a valid signature as
// full authorization, so /sign MUST apply the same ownership/tenant policy as
// GET /api/files/sign before minting one. Reuse that exact policy.
const { mayReadPath } = require('./files');
const signedUrl = require('../utils/signedUrl');

let flagCheck = (req, res, next) => next();
try { flagCheck = require('../services/featureFlags').requireFlag('media.drm'); } catch (_) { /* fail open */ }

let _audit = null;
try { _audit = require('../services/auditLog').auditLog; } catch (_) { _audit = null; }
function logAudit(f) {
  if (!_audit) return;
  Promise.resolve(_audit(f)).catch((e) => console.warn('⚠️ [drm] audit failed:', e.message));
}

const adminOnly = [auth, flagCheck, authorize('admin', 'sub_admin'), requireManagerPermission('courses', 'write')];

router.get('/policies', ...adminOnly, async (req, res) => {
  try {
    const courseId = req.query.course_id ? Number(req.query.course_id) : null;
    if (req.query.course_id && (!Number.isInteger(courseId) || courseId <= 0)) {
      return res.status(400).json({ error: 'course_id must be a valid id' });
    }
    if (courseId) return res.json(await svc.getPolicy(tenantIdOf(req.user), courseId));
    return res.json({ policies: await svc.listPolicies(tenantIdOf(req.user)) });
  } catch (err) {
    console.error('❌ [drm] list:', err.message);
    return res.status(500).json({ error: 'Could not load policies' });
  }
});

router.post('/policies', ...adminOnly, async (req, res) => {
  try {
    const row = await svc.upsertPolicy(tenantIdOf(req.user), req.body || {});
    logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'media.drm.policy_upsert', entity: 'drm_policy', entityId: row.id, meta: { course_id: row.course_id } });
    return res.status(201).json(row);
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    console.error('❌ [drm] upsert:', err.message);
    return res.status(500).json({ error: 'Could not save policy' });
  }
});

router.delete('/policies/:id', ...adminOnly, async (req, res) => {
  try {
    const out = await svc.deletePolicy(tenantIdOf(req.user), req.params.id);
    logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'media.drm.policy_delete', entity: 'drm_policy', entityId: out.id });
    return res.json(out);
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    console.error('❌ [drm] delete:', err.message);
    return res.status(500).json({ error: 'Could not delete policy' });
  }
});

// Playback gate: device count + web-block + watermark flag for the player.
router.post('/check', auth, flagCheck, async (req, res) => {
  try {
    const courseId = req.body?.course_id ? Number(req.body.course_id) : null;
    const out = await svc.checkAccess({
      tenantId: tenantIdOf(req.user), courseId,
      userId: req.user.id, isWeb: req.body?.isWeb !== false,
    });
    if (!out.ok) return res.status(403).json({ ok: false, reason: out.reason, devices: out.devices, policy: out.policy });
    return res.json({ ok: true, reason: 'OK', devices: out.devices, policy: out.policy, watermark: out.watermark });
  } catch (err) {
    console.error('❌ [drm] check:', err.message);
    return res.status(500).json({ error: 'Could not check playback' });
  }
});

// Short-lived signed playback URL (fails closed without URL_SIGNING_SECRET).
router.post('/sign', auth, flagCheck, async (req, res) => {
  try {
    const rawPath = req.body?.path;
    if (!rawPath) return res.status(400).json({ error: 'path is required', code: 'PATH_REQUIRED' });

    // Authorize BEFORE signing. A valid signature bypasses the JWT/ownership
    // checks in the static handlers, so an unchecked signer was a cross-tenant
    // file/recording theft oracle: any authenticated user could mint a working
    // URL for any path. Mirror GET /api/files/sign exactly.
    const normalized = signedUrl.normalizeStoragePath(rawPath);
    if (!normalized.ok) {
      return res.status(400).json({ error: normalized.error, code: normalized.code });
    }
    const access = await mayReadPath(req.user, normalized.path);
    if (!access.ok) {
      return res.status(access.status || 403).json({
        error: access.error || 'Access denied',
        code: access.code || 'ACCESS_DENIED',
      });
    }

    const out = svc.signPlaybackUrl({
      path: normalized.path, tenantId: tenantIdOf(req.user),
      userId: req.user.id, ttlSec: req.body?.ttlSec,
    });
    if (!out.ok) return res.status(400).json({ error: out.error, code: out.code });
    return res.json(out);
  } catch (err) {
    console.error('❌ [drm] sign:', err.message);
    return res.status(500).json({ error: 'Could not sign URL' });
  }
});

module.exports = router;
