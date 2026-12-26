'use strict';

/**
 * featureFlags.js — SHARED CONTRACT for all platform slices.
 *
 * Other slices import exactly these names:
 *   const { isEnabled, requireFlag, setFlag } = require('../services/featureFlags');
 *
 * Semantics (kill-switch):
 *   - An explicit row in tenant_feature_flags wins.
 *   - A MISSING row reads as ENABLED, so a fresh single-tenant install works
 *     with zero config and a flag is purely a way to turn a module OFF.
 *   - setFlag upserts the row.
 *
 * Flag keys (billing slice):
 *   billing.multicurrency | billing.subscriptions | billing.emi
 */

const pool = require('../config/database');
const { tenantIdOf } = require('../middleware/scope');

// Tiny in-process cache so every guarded request does not hit pg. 30s TTL;
// setFlag busts the entry it writes.
const _cache = new Map(); // `${tenantId}:${key}` -> { value, expires }
const CACHE_MS = 30 * 1000;

function _cacheKey(tenantId, key) {
  return `${Number(tenantId) || 1}:${key}`;
}

async function isEnabled(tenantId, key) {
  const tid = Number(tenantId) || 1;
  const ck = _cacheKey(tid, key);
  const hit = _cache.get(ck);
  if (hit && hit.expires > Date.now()) return hit.value;
  try {
    const r = await pool.query(
      'SELECT enabled FROM tenant_feature_flags WHERE tenant_id = $1 AND key = $2',
      [tid, key]
    );
    // Missing row = enabled (see header). Missing TABLE (pre-048 schema) must
    // also fail OPEN for reads so boot + old installs never 500 — the catch
    // below covers that.
    const value = r.rows.length === 0 ? true : r.rows[0].enabled !== false;
    _cache.set(ck, { value, expires: Date.now() + CACHE_MS });
    return value;
  } catch (err) {
    console.warn(`⚠️ featureFlags.isEnabled(${tid}, ${key}) failed open:`, err.message);
    return true;
  }
}

async function setFlag(tenantId, key, on) {
  const tid = Number(tenantId) || 1;
  const enabled = on !== false && on !== 'false' && on !== 0;
  try {
    await pool.query(
      `INSERT INTO tenant_feature_flags (tenant_id, key, enabled, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (tenant_id, key) DO UPDATE SET enabled = $3, updated_at = NOW()`,
      [tid, key, enabled]
    );
    _cache.delete(_cacheKey(tid, key));
    console.log(`🚩 Feature flag ${key} for tenant ${tid} → ${enabled ? 'ON' : 'OFF'}`);
    return { tenant_id: tid, key, enabled };
  } catch (err) {
    console.error('❌ featureFlags.setFlag failed:', err.message);
    throw err;
  }
}

/**
 * Express middleware factory: 403 when the flag is off for this tenant.
 * Usage: router.get('/x', auth, requireFlag('billing.subscriptions'), handler)
 */
function requireFlag(key) {
  return async (req, res, next) => {
    try {
      const tid = tenantIdOf(req.user);
      if (!(await isEnabled(tid, key))) {
        return res.status(403).json({ error: `This module is not enabled for your institute (${key})`, code: 'FLAG_DISABLED' });
      }
      return next();
    } catch (err) {
      console.error('❌ requireFlag failed:', err.message);
      return res.status(500).json({ error: 'Feature check failed' });
    }
  };
}

function _clearCache() {
  _cache.clear();
}

module.exports = { isEnabled, requireFlag, setFlag, _clearCache };
