'use strict';

/**
 * tenantDomain.js — resolve the tenant from the request Host header.
 *
 * Custom domains (learn.acme.school) and <slug>.platform subdomains route to
 * the owning tenant; anything else (incl. missing Host) defaults to tenant 1.
 * Results are cached 60s in-process; DNS/brand reads stay DB-backed.
 *
 *   const { resolveTenantByHost, tenantDomain } = require('../middleware/tenantDomain');
 *   router.get('/public', tenantDomain, handler); // reads req.brandTenantId
 */

const { resolveTenantByHostQuery } = require('../services/brandService');

const CACHE_MS = 60 * 1000;
const _cache = new Map(); // lowercased host -> { tenantId, expires }

function cacheKey(host) {
  return String(host || '').split(',')[0].trim().toLowerCase().split(':')[0].replace(/\.$/, '');
}

/** Host → tenant_id (default 1), cached 60s. Never throws. */
async function resolveTenantByHost(host) {
  const key = cacheKey(host);
  if (!key) return 1;
  const hit = _cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.tenantId;
  let tenantId = 1;
  try {
    tenantId = await resolveTenantByHostQuery(key);
  } catch (err) {
    console.error('🌐 resolveTenantByHost failed, defaulting to 1:', err.message);
    tenantId = 1;
  }
  _cache.set(key, { tenantId, expires: Date.now() + CACHE_MS });
  if (_cache.size > 5000) _cache.clear();
  return tenantId;
}

/** Express middleware: sets req.brandTenantId from Host, always calls next(). */
function tenantDomain(req, res, next) {
  resolveTenantByHost(req.headers && req.headers.host)
    .then((tenantId) => {
      req.brandTenantId = tenantId;
      next();
    })
    .catch(() => {
      req.brandTenantId = 1;
      next();
    });
}

function _clearBrandCache() {
  _cache.clear();
}

module.exports = { resolveTenantByHost, tenantDomain, _clearBrandCache };
