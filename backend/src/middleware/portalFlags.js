/**
 * portalFlags.js — per-tenant kill switches for the PORTALS slice.
 *
 * Flags live in system_settings (011_tenancy made it per-tenant with a tenant-1
 * global fallback, read via scope.js#getTenantSetting — the same pattern as
 * ai_enabled, parent_digest_enabled, etc.). Unset = enabled, so existing
 * tenants keep the portals and an operator disables per institute by setting
 * the key to 'false' for that tenant.
 *
 * Keys: portal.parent, portal.alumni, visa.tracking (seeded by 050).
 */

'use strict';

const { tenantIdOf, getTenantSetting } = require('./scope');
const { isFlagEnabled } = require('../services/features/portalRules');

function requirePortalFlag(flagKey) {
  return async (req, res, next) => {
    try {
      const tenantId = tenantIdOf(req.user);
      const raw = await getTenantSetting(tenantId, flagKey, 'true');
      if (!isFlagEnabled(raw, true)) {
        console.warn(`🚫 [PORTALS] flag ${flagKey} disabled for tenant ${tenantId} — ${req.method} ${req.originalUrl}`);
        return res.status(403).json({ error: 'This module is not enabled for your institute.', code: 'FEATURE_DISABLED' });
      }
      next();
    } catch (error) {
      console.error(`❌ [PORTALS] flag check failed (${flagKey}):`, error.message);
      return res.status(500).json({ error: 'Feature check failed' });
    }
  };
}

module.exports = { requirePortalFlag };
