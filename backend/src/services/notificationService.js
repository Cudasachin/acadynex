/**
 * notificationService.js — the single "tell this student X" entry point.
 *
 * One call does four things, in this order, and none of them can break the
 * request that made them:
 *   1. write the in-app notification row (via utils/notifications, whose batched
 *      INSERT ... SELECT unnest() is preserved — this file does not re-implement
 *      it),
 *   2. let that helper emit the Socket.IO event,
 *   3. resolve the user's channel consent from communication_preferences,
 *   4. queue (or suppress) the email in email_outbox, optionally delivering it
 *      immediately for time-critical templates.
 *
 * It lives in services/ next to whatsappService/s3StorageService rather than in
 * utils/notifications.js, because unlike that helper it needs the template
 * registry, the consent policy and the SMTP layer, and utils/notifications.js is
 * imported by four existing call sites that must keep working unchanged. Both
 * stay: utils/notifications.js is the in-app/transport half, this is the
 * multi-channel half.
 */

'use strict';

const pool = require('../config/database');
const { createNotification, notifyBatchStudents } = require('../utils/notifications');
const { getTemplate } = require('../email/templates');
const { emailAllowedFor, getPreferenceMap } = require('../email/preferences');
const { deliverOutboxRowById } = require('./emailOutboxWorker');

const CHUNK = 200; // 6 columns x 200 rows = 1200 bind params, far below the 65535 limit

async function lookupUserForEmail(userId) {
  if (!userId) return null;
  try {
    const res = await pool.query('SELECT id, name, email, tenant_id FROM users WHERE id = $1', [userId]);
    return res.rows[0] || null;
  } catch (err) {
    console.error('[NOTIFY] Recipient lookup failed:', err.message);
    return null;
  }
}

/**
 * Record-then-send. Always leaves an email_outbox row (pending, or suppressed
 * with the reason) — that row is the audit trail, not an optimisation.
 */
async function queueEmail({
  to, template, data = {}, userId = null, category, subject = null,
  attachments = null, source = null, reason = null, tenantId = null,
}) {
  const tpl = getTemplate(template);
  if (!tpl) {
    console.error(`[NOTIFY] Unknown email template '${template}' — nothing queued.`);
    return { ok: false, reason: 'unknown_template', error: `Unknown email template: ${template}` };
  }

  const cat = category || tpl.category;
  // The outbox row's tenant is what makes "show me every mail we sent to my
  // students" answerable. 015 added the column with DEFAULT 1 and nothing ever
  // wrote it, so all mail from every institute was stamped tenant 1.
  let resolvedTenantId = Number(tenantId) || null;
  try {
    let recipient = String(to || '').trim();
    let resolvedUserId = userId || null;
    if (!recipient && resolvedUserId) {
      const user = await lookupUserForEmail(resolvedUserId);
      if (user && user.email) recipient = user.email;
      if (user && !resolvedTenantId) resolvedTenantId = user.tenant_id;
    }
    if (!recipient) {
      // A missing address is a data problem, not a suppression: it is logged,
      // and the in-app notification from notify() still went out.
      console.warn(`[NOTIFY] No email address for template '${template}' (user ${resolvedUserId || 'n/a'}) — not queued.`);
      return { ok: false, reason: 'no_recipient' };
    }

    const prefMap = await getPreferenceMap(resolvedUserId, 'email');
    const allowed = emailAllowedFor(cat, prefMap);

    const payload = { data, userId: resolvedUserId, source, tenantId };
    // Attachments travel as { filename, path, contentType } — a buffer cannot
    // survive JSONB, so the worker streams from disk at send time.
    if (attachments && attachments.length) payload.attachments = attachments;
    if (reason) payload.reason = reason;

    const res = await pool.query(
      `INSERT INTO email_outbox (user_id, tenant_id, to_address, template, category, subject, payload, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
       RETURNING id, status`,
      [
        resolvedUserId,
        resolvedTenantId || 1,
        recipient,
        template,
        cat,
        subject,
        JSON.stringify(payload),
        allowed ? 'pending' : 'suppressed',
      ]
    );
    const row = res.rows[0];
    return {
      ok: true,
      outboxId: row.id,
      status: row.status,
      suppressed: row.status === 'suppressed',
      category: cat,
      to: recipient,
    };
  } catch (err) {
    console.error(`[NOTIFY] Outbox queue failed for '${template}':`, err.message);
    return { ok: false, reason: 'queue_failed', error: err.message };
  }
}

/**
 * notify() — the abstraction the rest of the product should call.
 *
 *   await notify({
 *     userId, title, message, type,
 *     email: { template, data, to?, sendNow?, attachments? }
 *   })
 *
 * `email.sendNow` delivers through the outbox worker for this one row instead of
 * waiting for the cron — used for credentials and security alerts, where "in the
 * next tick" is "up to a minute of a prospect waiting". Batch fan-out leaves it
 * false.
 */
async function notify({
  userId = null,
  title = null,
  message = null,
  type = 'info',
  referenceId = null,
  referenceType = null,
  tenantId = null,
  email = null,
} = {}) {
  const out = { ok: true, inApp: null, email: null };

  try {
    if (title && message) {
      out.inApp = await createNotification({
        userId, title, message, type,
        autoEmail: !(email && email.template),
        referenceId, referenceType, tenantId,
      });
      if (!out.inApp) out.ok = false; // the helper swallowed its own DB error
      if (out.inApp && (referenceId || referenceType)) {
        // createNotification does not carry reference columns; backfill them so
        // the in-app row can deep-link to the demo request / payment / class.
        await pool.query(
          'UPDATE notifications SET reference_id = $2, reference_type = $3 WHERE id = $1',
          [out.inApp.id, referenceId, referenceType]
        ).catch(() => {});
      }
    }

    if (email && email.template) {
      out.email = await queueEmail({
        template: email.template,
        data: email.data || {},
        to: email.to,
        userId,
        category: email.category,
        attachments: email.attachments,
        source: email.source || 'notify',
        tenantId: email.tenantId || tenantId,
      });

      if (out.email.ok === false) out.ok = false;
      if (email.sendNow && out.email.ok && !out.email.suppressed) {
        // A tighter budget than the cron: an admin waiting on "approve" should
        // not inherit a full SMTP timeout. On failure the row stays pending and
        // the drain worker retries it with the normal backoff.
        const timeoutMs = Number(process.env.MAIL_INLINE_TIMEOUT_MS) || 8000;
        out.email.delivery = await deliverOutboxRowById(out.email.outboxId, { timeoutMs });
      }
    }
  } catch (err) {
    // Notification is a side effect. Nothing above may reject into the caller's
    // request path.
    console.error('[NOTIFY] Unexpected failure (caught, caller unaffected):', err.message);
    out.ok = false;
    out.error = err.message;
  }

  return out;
}

/**
 * notifyBatch() — batch fan-out: one in-app INSERT for every student (the
 * batched helper is reused, not duplicated) plus one per-recipient outbox row,
 * because email is individually addressed by design.
 */
async function notifyBatch(batchId, {
  title = null,
  message = null,
  type = 'info',
  email = null,
  referenceId = null,
  referenceType = null,
  tenantId = null,
} = {}) {
  const out = { ok: true, inAppCount: 0, queued: 0, suppressed: 0, skipped: 0 };

  try {
    if (title && message) {
      const rows = await notifyBatchStudents(batchId, {
        title, message, type,
        autoEmail: !(email && email.template),
        referenceId, referenceType, tenantId,
      });
      out.inAppCount = Array.isArray(rows) ? rows.length : 0;
    }

    if (email && email.template) {
      const tpl = getTemplate(email.template);
      if (!tpl) {
        console.error(`[NOTIFY] Unknown batch email template '${email.template}'`);
        out.ok = false;
        out.error = `Unknown email template: ${email.template}`;
        return out;
      }
      const category = email.category || tpl.category;

      const studentsRes = await pool.query(
        `SELECT u.id, u.name, u.email
           FROM batch_students bs
           JOIN users u ON u.id = bs.student_id
          WHERE bs.batch_id = $1 AND bs.status = 'active'
            AND u.email IS NOT NULL AND u.email <> ''`,
        [batchId]
      );

      if (studentsRes.rows.length === 0) return out;

      const ids = studentsRes.rows.map((s) => s.id);
      const prefRes = await pool.query(
        `SELECT user_id, enabled FROM communication_preferences
          WHERE channel = 'email' AND category = $2 AND user_id = ANY($1::int[])`,
        [ids, category]
      );
      const decided = new Map(prefRes.rows.map((r) => [r.user_id, r.enabled]));

      const prepared = [];
      for (const student of studentsRes.rows) {
        const prefMap = decided.has(student.id) ? { [category]: decided.get(student.id) } : {};
        const allowed = emailAllowedFor(category, prefMap);
        prepared.push({
          userId: student.id,
          tenantId: email.tenantId || 1,
          email: student.email,
          status: allowed ? 'pending' : 'suppressed',
          payload: JSON.stringify({
            data: { ...(email.data || {}), userId: student.id, name: student.name },
            userId: student.id,
            source: email.source || 'notifyBatch',
            tenantId: email.tenantId || null,
            ...(!allowed ? { reason: 'preference_disabled' } : {}),
          }),
        });
      }

      for (let i = 0; i < prepared.length; i += CHUNK) {
        const slice = prepared.slice(i, i + CHUNK);
        const params = [];
        const tuples = slice.map((row, n) => {
          const b = n * 7;
          params.push(row.userId, row.tenantId || 1, row.email, email.template, category, row.payload, row.status);
          return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}::jsonb, $${b + 7})`;
        });
        const res = await pool.query(
          `INSERT INTO email_outbox (user_id, tenant_id, to_address, template, category, payload, status)
           VALUES ${tuples.join(', ')}
           RETURNING status`,
          params
        );
        for (const r of res.rows) {
          if (r.status === 'pending') out.queued++;
          else if (r.status === 'suppressed') out.suppressed++;
        }
      }
      out.skipped = prepared.length - out.queued - out.suppressed;
    }
  } catch (err) {
    console.error('[NOTIFY] Batch notification failed (caught):', err.message);
    out.ok = false;
    out.error = err.message;
  }

  return out;
}

module.exports = {
  notify,
  notifyFeeReceipt,
  notifyBatch,
  queueEmail,
  lookupUserForEmail,
};

/**
 * notifyFeeReceipt — the single place a GST fee receipt mail is composed.
 *
 * It exists because the only former caller was a legacy payment endpoint that
 * turned out to be dead code, and when that handler was deleted the receipt mail
 * quietly stopped being sent while the template, the tests and the marketing
 * claim all stayed in place. Any new "payment recorded" path should call this
 * AFTER its transaction commits.
 *
 * Never throws: a receipt mail is a side effect of money that has already landed.
 */
async function notifyFeeReceipt({ payment, tenantId = null, actorId = null }) {
  if (!payment || !payment.user_id) return null;

  let batchName = payment.batch_name || null;
  let studentName = payment.student_name || null;
  try {
    if (!batchName && payment.batch_id) {
      const b = await pool.query('SELECT name FROM batches WHERE id = $1', [payment.batch_id]);
      batchName = b.rows[0]?.name || null;
    }
    if (!studentName) {
      const u = await pool.query('SELECT name FROM users WHERE id = $1', [payment.user_id]);
      studentName = u.rows[0]?.name || null;
    }
  } catch {
    // Detail enrichment is optional; the mail still sends without it.
  }

  const amount = Number(payment.amount || 0);

  return notify({
    userId: payment.user_id,
    title: 'Fee receipt available',
    message: `We have recorded your payment of ₹${amount.toFixed(2)}${batchName ? ` for ${batchName}` : ''}.`,
    type: 'success',
    referenceId: payment.id,
    referenceType: 'payment',
    tenantId: payment.tenant_id || tenantId,
    email: {
      template: 'fee_receipt_available',
      data: {
        name: studentName,
        receiptNumber: payment.receipt_number || `#${payment.id}`,
        amount,
        receiptDate: payment.payment_date || payment.created_at || new Date(),
        paymentMethod: payment.payment_method || 'cash',
        batchName,
      },
    },
  });
}
