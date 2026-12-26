/**
 * portalAudit.js — audit helper for the PORTALS slice.
 *
 * A parent reading a linked child's record is access to a MINOR's personal
 * data (DPDP/GDPR): every such read is logged. The billing slice owns the
 * canonical auditLog service; it may not exist yet on this branch, so this
 * resolves it dynamically and falls back to a direct audit_logs insert.
 * Never throws — auditing must not break the request it observes.
 */

'use strict';

const pool = require('../../config/database');

let resolvedAuditLog = null;
let auditLogLookedUp = false;

function getBillingAuditLog() {
  if (auditLogLookedUp) return resolvedAuditLog;
  auditLogLookedUp = true;
  try {
    // eslint-disable-next-line global-require, import/no-unresolved
    const mod = require('../auditLog');
    const fn = mod.auditLog || mod.logAudit || mod.default || mod;
    resolvedAuditLog = typeof fn === 'function' ? fn : null;
  } catch (_) {
    resolvedAuditLog = null; // billing slice not present yet — use the fallback
  }
  return resolvedAuditLog;
}

async function auditPortalAccess({ tenantId = 1, userId = null, action, entityType, entityId = null, detail = null, ip = null, userAgent = null }) {
  try {
    const fn = getBillingAuditLog();
    if (fn) {
      await fn({ tenantId, userId, action, entityType, entityId, detail, ip, userAgent });
      return;
    }
    await pool.query(
      `INSERT INTO audit_logs (tenant_id, user_id, action, entity_type, entity_id, new_values, ip_address, user_agent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [Number(tenantId) || 1, userId, action, entityType, entityId, detail ? JSON.stringify(detail) : null, ip, userAgent]
    );
  } catch (error) {
    console.warn('⚠️ [PORTALS] audit write failed (non-fatal):', error.message);
  }
}

module.exports = { auditPortalAccess };
