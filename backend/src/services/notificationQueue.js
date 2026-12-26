'use strict';

/**
 * notificationQueue.js — SHARED CONTRACT for all platform slices.
 *
 *   const { enqueueNotification } = require('./notificationQueue');
 *   await enqueueNotification({ tenantId, channel, to, template, variables, scheduledAt });
 *
 * Writes one idempotent row to notification_outbox (057). A retry with the
 * same identity collapses via idempotency_key instead of double-sending.
 * Delivery is owned by services/commsEngine.js runCommsWorker().
 */

const crypto = require('crypto');
const pool = require('../config/database');

/** Deterministic identity: same message in the same minute = same key. */
function buildIdempotencyKey({ tenantId, channel, to, template, variables, scheduledAt }) {
  const minute = scheduledAt
    ? new Date(scheduledAt).toISOString().slice(0, 16)
    : 'now';
  const vars = JSON.stringify(variables || {});
  return crypto.createHash('sha256')
    .update(`${Number(tenantId) || 1}|${channel}|${String(to || '').toLowerCase().trim()}|${template || ''}|${vars}|${minute}`)
    .digest('hex')
    .slice(0, 64);
}

async function enqueueNotification({ tenantId, channel, to, template, variables, scheduledAt }) {
  if (!channel || !to) {
    console.warn('⚠️ [COMMS-QUEUE] enqueue refused: channel + to are required');
    return { ok: false, reason: 'missing_recipient' };
  }
  const tid = Number(tenantId) || 1;
  const key = buildIdempotencyKey({ tenantId: tid, channel, to, template, variables, scheduledAt });
  try {
    const r = await pool.query(
      `INSERT INTO notification_outbox (tenant_id, channel, recipient, template, variables, scheduled_at, status, idempotency_key)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'pending', $7)
       ON CONFLICT (idempotency_key) DO NOTHING
       RETURNING id`,
      [tid, String(channel), String(to).trim(), template || null,
        JSON.stringify(variables || {}), scheduledAt ? new Date(scheduledAt) : new Date(), key]
    );
    if (r.rows.length === 0) {
      console.log(`📥 [COMMS-QUEUE] deduped ${channel} → ${to} (key ${key.slice(0, 8)}…)`);
      return { ok: true, deduped: true, idempotencyKey: key };
    }
    console.log(`📥 [COMMS-QUEUE] queued ${channel} → ${to} (outbox ${r.rows[0].id})`);
    return { ok: true, id: r.rows[0].id, idempotencyKey: key };
  } catch (err) {
    console.error('❌ [COMMS-QUEUE] enqueue failed:', err.message);
    return { ok: false, reason: 'queue_failed', error: err.message };
  }
}

module.exports = { enqueueNotification, buildIdempotencyKey };
