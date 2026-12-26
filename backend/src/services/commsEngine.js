'use strict';

/**
 * commsEngine.js — workflow trigger evaluation + notification_outbox delivery.
 *
 * Cron (server.js, node-cron + cronMutex, next to the email drain):
 *   `* * * * *` → runCommsWorker(pool)   // every minute; bounded batch
 *   const { runCommsWorker } = require('./services/commsEngine');
 *
 * Delivery REUSES the existing transports (never rebuilt here):
 *   email    → services/emailService.sendMail, fallback notificationService.notify
 *   whatsapp → services/whatsappService.dispatchMessage
 *   inapp    → services/notificationService.notify
 * Anything else is logged + marked failed with the reason on comms_events.
 */

const pool = require('../config/database');
const { renderMergeFields } = require('./features/commsRules');

// F-44: transports are part of the service. If one cannot load, the worker
// must fail to start rather than silently mark notifications "delivered"
// against a null transport.
const emailService = require('./emailService');
const whatsappService = require('./whatsappService');
const notificationService = require('./notificationService');

const BATCH = 25;
const MAX_ATTEMPTS = 5;

/** Pure-ish: does this event fire this workflow? conditions = exact-subset match. */
function evaluateTrigger(workflow, event = {}) {
  if (!workflow || workflow.active === false) return false;
  if (workflow.trigger_type !== event.type) return false;
  const cond = workflow.trigger_conditions || {};
  return Object.keys(cond).every((k) => String(event[k]) === String(cond[k]));
}

async function recordEvent(db, outboxId, event) {
  try {
    await (db || pool).query(
      'INSERT INTO comms_events (outbox_id, event) VALUES ($1, $2)',
      [outboxId || null, String(event).slice(0, 500)]
    );
  } catch (err) {
    console.warn('⚠️ [COMMS] recordEvent failed:', err.message);
  }
}

async function markSent(db, id) {
  await db.query(
    `UPDATE notification_outbox SET status = 'sent', sent_at = NOW() WHERE id = $1`, [id]
  );
}

async function markRetry(db, id, attempts, error) {
  if (attempts >= MAX_ATTEMPTS) {
    await db.query(`UPDATE notification_outbox SET status = 'failed' WHERE id = $1`, [id]);
    await recordEvent(db, id, `failed:${String(error).slice(0, 200)}`);
    return;
  }
  const mins = Math.min(3 * Math.max(1, attempts), 30);
  await db.query(
    `UPDATE notification_outbox SET status = 'pending', scheduled_at = NOW() + make_interval(mins => $2) WHERE id = $1`,
    [id, mins]
  );
  await recordEvent(db, id, `retry:${String(error).slice(0, 200)}`);
}

async function deliverOne(db, row) {
  const vars = row.variables || {};
  const channel = String(row.channel || '').toLowerCase();
  try {
    if (channel === 'email') {
      const subject = renderMergeFields(vars.subject || row.template || 'Message', vars);
      const html = renderMergeFields(vars.html || vars.body || '', vars);
      if (emailService && emailService.sendMail) {
        const r = await emailService.sendMail({ to: row.recipient, subject, html });
        if (r.ok) return { ok: true };
        if (r.skipped) return { ok: false, deferred: true, error: 'email_not_configured' };
        throw new Error(r.error || r.reason || 'send_failed');
      }
      if (notificationService && notificationService.notify) {
        await notificationService.notify({ title: subject, message: html.slice(0, 500), email: { template: 'direct_message', to: row.recipient, data: vars } });
        return { ok: true };
      }
      throw new Error('no_email_transport');
    }
    if (channel === 'whatsapp') {
      if (!whatsappService || !whatsappService.dispatchMessage) throw new Error('no_whatsapp_transport');
      const body = renderMergeFields(vars.body || row.template || '', vars);
      const r = await whatsappService.dispatchMessage({
        tenantId: row.tenant_id, recipientPhone: row.recipient,
        triggerType: 'comms_automation', messageText: body,
      });
      if (r.success) return { ok: true };
      throw new Error(r.error || 'whatsapp_failed');
    }
    if (channel === 'inapp' || channel === 'push' || channel === 'sms') {
      if (!notificationService || !notificationService.notify) throw new Error('no_notify_transport');
      await notificationService.notify({
        userId: vars.userId || null, tenantId: row.tenant_id,
        title: renderMergeFields(vars.title || row.template || 'Update', vars),
        message: renderMergeFields(vars.body || '', vars),
      });
      return { ok: true };
    }
    throw new Error(`unknown_channel:${channel}`);
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/** Claim due rows, deliver, mark. Never throws — the caller is a cron tick. */
async function runCommsWorker(db = pool) {
  const summary = { processed: 0, sent: 0, retrying: 0, failed: 0, deferred: 0 };
  try {
    let res;
    try {
      res = await db.query(
        `UPDATE notification_outbox o
            SET status = 'sending',
                lease_until = NOW() + INTERVAL '5 minutes'
          WHERE o.id IN (
            SELECT id FROM notification_outbox
            WHERE (status = 'pending' AND scheduled_at <= NOW())
               OR (status = 'sending' AND lease_until IS NOT NULL AND lease_until < NOW())
            ORDER BY scheduled_at ASC FOR UPDATE SKIP LOCKED LIMIT $1
          ) RETURNING o.*`,
        [BATCH]
      );
    } catch (leaseErr) {
      if (!/lease_until/i.test(leaseErr.message)) throw leaseErr;
      res = await db.query(
        `UPDATE notification_outbox o SET status = 'sending'
          WHERE o.id IN (
            SELECT id FROM notification_outbox
            WHERE status = 'pending' AND scheduled_at <= NOW()
            ORDER BY scheduled_at ASC FOR UPDATE SKIP LOCKED LIMIT $1
          ) RETURNING o.*`,
        [BATCH]
      );
    }
    for (const row of res.rows) {
      summary.processed++;
      const out = await deliverOne(db, row);
      if (out.ok) {
        await markSent(db, row.id).catch(() => {});
        await recordEvent(db, row.id, 'sent');
        summary.sent++;
      } else if (out.deferred) {
        await db.query(`UPDATE notification_outbox SET status = 'pending' WHERE id = $1`, [row.id]).catch(() => {});
        summary.deferred++;
      } else {
        const cur = await db.query('SELECT (SELECT COUNT(*) FROM comms_events WHERE outbox_id = $1 AND event LIKE \'retry:%\') AS n', [row.id])
          .then((r) => Number(r.rows[0].n) + 1).catch(() => 1);
        await markRetry(db, row.id, cur, out.error || 'send_failed').catch(() => {});
        summary[cur >= MAX_ATTEMPTS ? 'failed' : 'retrying']++;
      }
    }
    if (summary.processed > 0) {
      console.log(`📬 [COMMS] worker drained ${summary.processed}: ${summary.sent} sent, ${summary.retrying} retrying, ${summary.failed} failed, ${summary.deferred} deferred`);
    }
  } catch (err) {
    console.error('❌ [COMMS] worker tick failed:', err.message);
  }
  return summary;
}

module.exports = { runCommsWorker, recordEvent, evaluateTrigger, deliverOne };
