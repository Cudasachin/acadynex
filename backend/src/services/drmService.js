/**
 * drmService.js — playback policy + device limits + signed-URL TTL helper.
 *
 * HONEST LIMITATION: BROWSERS CANNOT PREVENT SCREEN RECORDING. TRUE WIDEVINE /
 * FAIRPLAY STUDIO DRM NEEDS A HOSTED PROVIDER (MUX/CLOUDFLARE-STREAM/AWS-EME)
 * AND IS NOT BUILT HERE. WHAT THIS MODULE IMPLEMENTS INSTEAD: PER-COURSE
 * POLICY (MAX DEVICES / WEB BLOCK), SERVER-ISSUED DEVICE COUNTS VIA
 * services/deviceIdentity.js, SHORT-LIVED HMAC URLS VIA utils/signedUrl.js,
 * AND THE EXISTING DynamicWatermark.jsx OVERLAY (DOCUMENTED, NOT REBUILT).
 */

'use strict';

const pool = require('../config/database');

const FLAG = 'media.drm';
const DEFAULTS = { max_devices: 2, watermark: true, block_web: false };

let deviceIdentity = null;
try { deviceIdentity = require('./deviceIdentity'); } catch (_) { deviceIdentity = null; }
let signedUrl = null;
try { signedUrl = require('../utils/signedUrl'); } catch (_) { signedUrl = null; }

function coded(status, message) {
  return Object.assign(new Error(message), { status });
}

// ── pure policy rules (exported for tests) ───────────────────────────────────

function normalizePolicy(input) {
  const p = input || {};
  let max = Number(p.max_devices);
  if (!Number.isInteger(max) || max < 1) max = DEFAULTS.max_devices;
  if (max > 10) max = 10;
  return {
    max_devices: max,
    watermark: p.watermark === undefined ? true : p.watermark !== false,
    block_web: p.block_web === true,
  };
}

// { ok, reason } — device over-cap or web-blocked denies playback.
function isAllowed(policy, deviceCount, { isWeb = true } = {}) {
  const p = normalizePolicy(policy);
  if (p.block_web && isWeb) return { ok: false, reason: 'WEB_BLOCKED' };
  if (Number(deviceCount) > p.max_devices) return { ok: false, reason: 'DEVICE_LIMIT' };
  return { ok: true, reason: 'OK' };
}

// ── data layer ───────────────────────────────────────────────────────────────

async function listPolicies(tenantId) {
  const r = await pool.query('SELECT * FROM drm_policies WHERE tenant_id = $1 ORDER BY course_id NULLS LAST, id', [tenantId]);
  return r.rows;
}

async function getPolicy(tenantId, courseId) {
  const r = await pool.query(
    'SELECT * FROM drm_policies WHERE tenant_id = $1 AND (course_id = $2 OR (course_id IS NULL AND $2 IS NULL)) LIMIT 1',
    [tenantId, courseId || null]
  );
  return r.rows[0] || { tenant_id: tenantId, course_id: courseId || null, ...DEFAULTS };
}

async function upsertPolicy(tenantId, { course_id, max_devices, watermark, block_web }) {
  const p = normalizePolicy({ max_devices, watermark, block_web });
  const cid = course_id ? Number(course_id) : null;
  if (course_id && (!Number.isInteger(cid) || cid <= 0)) throw coded(400, 'course_id must be a valid id');
  // 060 has no UNIQUE(tenant_id, course_id), so a bare INSERT would stack a
  // duplicate row on every save and getPolicy's LIMIT 1 would return an
  // arbitrary one. UPDATE-first keeps this a true upsert without a migration.
  const u = await pool.query(
    `UPDATE drm_policies SET max_devices = $3, watermark = $4, block_web = $5
      WHERE tenant_id = $1 AND course_id IS NOT DISTINCT FROM $2 RETURNING *`,
    [tenantId, cid, p.max_devices, p.watermark, p.block_web]
  );
  if (u.rows.length) {
    console.log(`🔒 [drm] policy update t=${tenantId} course=${cid} max=${p.max_devices}`);
    return u.rows[0];
  }
  const r = await pool.query(
    `INSERT INTO drm_policies (tenant_id, course_id, max_devices, watermark, block_web)
     VALUES ($1,$2,$3,$4,$5) RETURNING *`,
    [tenantId, cid, p.max_devices, p.watermark, p.block_web]
  );
  console.log(`🔒 [drm] policy upsert t=${tenantId} course=${cid} max=${p.max_devices}`);
  return r.rows[0];
}

async function deletePolicy(tenantId, id) {
  const r = await pool.query('DELETE FROM drm_policies WHERE id = $1 AND tenant_id = $2 RETURNING id', [id, tenantId]);
  if (!r.rows.length) throw coded(404, 'Policy not found');
  console.log(`🗑️ [drm] policy deleted id=${id} t=${tenantId}`);
  return { id: Number(id) };
}

async function deviceCountFor(userId, tenantId) {
  if (!deviceIdentity || typeof deviceIdentity.countActive !== 'function') return 0;
  try {
    return await deviceIdentity.countActive(userId, tenantId);
  } catch (e) {
    console.warn('⚠️ [drm] device count fallback 0:', e.message);
    return 0;
  }
}

async function checkAccess({ tenantId, courseId, userId, isWeb = true }) {
  const policy = await getPolicy(tenantId, courseId);
  const devices = await deviceCountFor(userId, tenantId);
  const verdict = isAllowed(policy, devices, { isWeb });
  console.log(`👁️ [drm] check t=${tenantId} course=${courseId} devices=${devices}/${policy.max_devices} → ${verdict.reason}`);
  return { policy, devices, ...verdict, watermark: policy.watermark !== false };
}

// Short-lived HMAC URL for protected playback paths. Fails closed when
// URL_SIGNING_SECRET is missing (no unsigned fallback, ever).
function signPlaybackUrl({ path, tenantId, userId, ttlSec }) {
  if (!signedUrl || typeof signedUrl.sign !== 'function') {
    return { ok: false, code: 'SIGNER_MISSING', error: 'Signed-URL module unavailable' };
  }
  try {
    return signedUrl.sign({ path, tenantId, userId, ttlSec });
  } catch (e) {
    console.error('❌ [drm] sign failed:', e.message);
    return { ok: false, code: 'SIGN_FAILED', error: e.message };
  }
}

module.exports = {
  FLAG, DEFAULTS,
  normalizePolicy, isAllowed,
  listPolicies, getPolicy, upsertPolicy, deletePolicy,
  deviceCountFor, checkAccess, signPlaybackUrl,
};
