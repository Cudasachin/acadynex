'use strict';

/**
 * auditLog.js — platform audit writer (billing slice owns the contract).
 *
 *   const { auditLog } = require('../services/auditLog');
 *   await auditLog({ tenantId, actorId, action, entity, entityId, meta });
 *
 * audit_logs predates this slice (000, legacy shape: user_id/entity_type/
 * old_values/new_values). 048 adds actor_id/entity/meta columns. The writer
 * targets the new shape and falls back to the legacy shape when the new
 * columns do not exist yet (048 not applied), so it never 500s a request.
 * Auditing is best-effort: failures are logged, never thrown to the caller.
 */

const pool = require('../config/database');

async function auditLog({ tenantId, actorId, action, entity, entityId, meta }) {
  if (!action) return null;
  const tid = Number(tenantId) || 1;
  const metaJson = meta === undefined ? null : JSON.stringify(meta || null);
  try {
    const r = await pool.query(
      `INSERT INTO audit_logs (tenant_id, actor_id, user_id, action, entity, entity_type, entity_id, meta, new_values)
       VALUES ($1, $2, $2, $3, $4, $4, $5, $6::jsonb, $6::jsonb)
       RETURNING id`,
      [tid, actorId || null, String(action), entity ? String(entity) : 'billing', entityId || null, metaJson]
    );
    return r.rows[0];
  } catch (err) {
    // 42703 = undefined_column (pre-048 schema): retry on the legacy shape.
    if (err && err.code === '42703') {
      try {
        const r = await pool.query(
          `INSERT INTO audit_logs (tenant_id, user_id, action, entity_type, entity_id, new_values)
           VALUES ($1, $2, $3, $4, $5, $6::jsonb)
           RETURNING id`,
          [tid, actorId || null, String(action), entity ? String(entity) : 'billing', entityId || null, metaJson]
        );
        return r.rows[0];
      } catch (inner) {
        console.warn('⚠️ auditLog legacy fallback failed:', inner.message);
        return null;
      }
    }
    console.warn('⚠️ auditLog failed:', err.message);
    return null;
  }
}

module.exports = { auditLog };
