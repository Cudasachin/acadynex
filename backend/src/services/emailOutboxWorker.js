/**
 * emailOutboxWorker.js — drains email_outbox.
 *
 * Flow per row: claim (attempts + 1) -> re-check consent -> render -> send ->
 * record. Re-checking consent at send time matters: a mail queued minutes ago
 * must not go out if the student used the unsubscribe link in the meantime.
 *
 * Delivery is at-least-once by construction — a crash between the SMTP ACCEPTED
 * response and the status UPDATE re-sends on the next tick. A transactional
 * duplicate (a second copy of trial credentials) is survivable; a lost one is
 * not.
 *
 * server.js owns cron; this file only exports flushEmailOutbox() and stays quiet
 * when it has nothing to do.
 */

'use strict';

const pool = require('../config/database');
const emailService = require('./emailService');
const { renderEmail, getTemplate } = require('../email/templates');
const { getPreferenceMap, emailAllowedFor } = require('./../email/preferences');
const { createContext } = require('../email/instituteContext');

const DEFAULT_BATCH = 25;
const DEFAULT_MAX_BATCHES = 4;
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_LEASE_MINUTES = 5;
// 3, 6, 9, 12 minutes: enough spacing for a relay that flaps, short enough that
// a fee reminder queued at 09:00 still leaves before the bank closes.
const RETRY_BASE_MINUTES = 3;

let warnedUnconfigured = false;

function envNum(name, fallback) {
  const raw = process.env[name];
  const n = raw === undefined ? NaN : Number(String(raw).trim());
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function retryDelayMinutes(attempts) {
  return Math.min(RETRY_BASE_MINUTES * Math.max(1, attempts), 30);
}

/**
 * Claim due rows. Two guards against double-send: FOR UPDATE SKIP LOCKED for
 * ticks that overlap inside a transaction, and a lease (next_attempt_at bumped at
 * claim time) for ticks that overlap *after* the statement commits — the failure
 * mode when a second cron is ever added or the mutex is bypassed. A crash
 * mid-send costs the row one lease window, not a permanent silence.
 */
async function claimRows(limit, leaseMinutes = DEFAULT_LEASE_MINUTES) {
  const res = await pool.query(
    `WITH due AS (
       SELECT id
         FROM email_outbox
        WHERE status = 'pending'
          AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
        ORDER BY created_at ASC
        FOR UPDATE SKIP LOCKED
        LIMIT $1
     )
     UPDATE email_outbox o
        SET attempts = o.attempts + 1,
            next_attempt_at = NOW() + make_interval(mins => $2)
      WHERE o.id IN (SELECT id FROM due)
     RETURNING o.*`,
    [limit, Math.max(1, Math.round(leaseMinutes))]
  );
  return res.rows;
}

async function markSent(id, subject) {
  await pool.query(
    `UPDATE email_outbox
        SET status = 'sent', sent_at = NOW(), subject = $2, last_error = NULL, next_attempt_at = NULL
      WHERE id = $1`,
    [id, subject]
  );
}

async function markSuppressed(id, why) {
  await pool.query(
    `UPDATE email_outbox
        SET status = 'suppressed', last_error = $2, next_attempt_at = NULL
      WHERE id = $1`,
    [id, why]
  );
}

/**
 * Retry with backoff, or give up permanently once the attempt budget is spent.
 * A row left 'failed' keeps last_error, which is the only reason anyone will
 * ever have for diagnosing it.
 */
async function markFailure(id, { attempts, maxAttempts, error }) {
  const permanent = attempts >= maxAttempts;
  if (permanent) {
    await pool.query(
      `UPDATE email_outbox
          SET status = 'failed', last_error = $2, next_attempt_at = NULL
        WHERE id = $1`,
      [id, `${error} (gave up after ${attempts} attempt(s))`]
    );
  } else {
    await pool.query(
      `UPDATE email_outbox
          SET status = 'pending', last_error = $2,
              next_attempt_at = NOW() + make_interval(mins => $3)
        WHERE id = $1`,
      [id, error, retryDelayMinutes(attempts)]
    );
  }
  return permanent;
}

/**
 * Deliver one claimed row. Returns { id, status, error? }.
 * Never throws — the caller is inside a cron tick.
 */
async function deliverRow(row, {
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  timeoutMs = undefined,
  transport = undefined, // injected transport (tests, or a caller with its own pool)
} = {}) {
  try {
    if (!getTemplate(row.template)) {
      await markFailure(row.id, { attempts: maxAttempts, maxAttempts, error: `Unknown email template: ${row.template}` });
      return { id: row.id, status: 'failed', error: `unknown template ${row.template}` };
    }

    // Suppression is honoured here, at the last possible moment before send.
    const prefMap = await getPreferenceMap(row.user_id, 'email');
    if (!emailAllowedFor(row.category, prefMap)) {
      await markSuppressed(row.id, 'preference_disabled_at_send');
      return { id: row.id, status: 'suppressed' };
    }

    const payload = row.payload || {};
    // The tenant decides which institute block the footer shows; 011 made
    // system_settings per-tenant, so a receipt must not borrow another
    // institute's GSTIN.
    const ctx = await createContext({
      userId: row.user_id,
      tenantId: payload.tenantId || (payload.data && payload.data.tenantId) || null,
    });
    const rendered = renderEmail(row.template, { ...(payload.data || {}), userId: row.user_id }, ctx);
    const listUnsubscribe = ctx.hasUnsubscribe ? ctx.unsubscribeUrl : undefined;
    const listUnsubscribeMailto = (process.env.MAIL_UNSUBSCRIBE_MAILTO || '').trim() || undefined;

    const result = await emailService.sendMail({
      to: row.to_address,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
      attachments: payload.attachments || undefined,
      listUnsubscribe,
      listUnsubscribeMailto,
    }, { ...(transport ? { transport } : {}), ...(timeoutMs ? { timeoutMs } : {}) });

    if (result.ok) {
      await markSent(row.id, rendered.subject);
      return { id: row.id, status: 'sent', messageId: result.messageId };
    }

    if (result.skipped) {
      // Unconfigured: put the row back without burning another attempt, or the
      // whole ledger expires into 'failed' on a box that never had SMTP.
      await pool.query(
        `UPDATE email_outbox
            SET attempts = GREATEST(0, attempts - 1), last_error = $2, next_attempt_at = NULL
          WHERE id = $1`,
        [row.id, 'smtp_not_configured']
      );
      return { id: row.id, status: 'deferred', reason: 'not_configured' };
    }

    const permanent = await markFailure(row.id, {
      attempts: row.attempts,
      maxAttempts,
      error: result.error || result.reason || 'send_failed',
    });
    return { id: row.id, status: permanent ? 'failed' : 'retrying', error: result.error };
  } catch (err) {
    const permanent = await markFailure(row.id, {
      attempts: row.attempts,
      maxAttempts,
      error: err.message,
    }).catch(() => false);
    console.error(`[EMAIL-OUTBOX] Row ${row && row.id} errored:`, err.message);
    return { id: row && row.id, status: permanent ? 'failed' : 'retrying', error: err.message };
  }
}

/** Single-row delivery used by notify({ email: { sendNow: true } }). */
async function deliverOutboxRowById(id, opts = {}) {
  try {
    const res = await pool.query('SELECT * FROM email_outbox WHERE id = $1 AND status = $2', [id, 'pending']);
    if (res.rows.length === 0) return { id, status: 'not_pending' };
    return await deliverRow(res.rows[0], opts);
  } catch (err) {
    console.error('[EMAIL-OUTBOX] Immediate delivery failed:', err.message);
    return { id, status: 'retrying', error: err.message };
  }
}

/**
 * flushEmailOutbox — the cron entry point. Bounded by both batch size and
 * attempt count so a stuck relay cannot pin a tick open forever.
 */
async function flushEmailOutbox({
  limit = envNum('MAIL_OUTBOX_BATCH', DEFAULT_BATCH),
  maxBatches = envNum('MAIL_OUTBOX_MAX_BATCHES', DEFAULT_MAX_BATCHES),
  maxAttempts = envNum('MAIL_MAX_ATTEMPTS', DEFAULT_MAX_ATTEMPTS),
} = {}) {
  const summary = { processed: 0, sent: 0, failed: 0, suppressed: 0, retrying: 0, deferred: 0 };

  if (!emailService.isEmailConfigured()) {
    if (!warnedUnconfigured) {
      warnedUnconfigured = true;
      console.log('[EMAIL-OUTBOX] SMTP not configured (SMTP_HOST/SES_REGION + MAIL_FROM) — queued mail stays pending. Nothing is lost, nothing is sent.');
    }
    return { ok: true, skipped: true, reason: 'not_configured', ...summary };
  }

  for (let batch = 0; batch < maxBatches; batch++) {
    let rows;
    try {
      // The lease must outlast the slowest possible batch, or a second tick would
      // pick up rows this tick is still holding open.
      const leaseMinutes = Math.max(
        DEFAULT_LEASE_MINUTES,
        Math.ceil((limit * emailService.resolveConfig().timeoutMs) / 60000) + 1
      );
      rows = await claimRows(limit, leaseMinutes);
    } catch (err) {
      console.error('[EMAIL-OUTBOX] Claim failed:', err.message);
      break;
    }
    if (rows.length === 0) break;

    // Deliver with bounded concurrency: SMTP is I/O-bound, so a sequential loop
    // made a 25-row batch take 25 serial round-trips. A small pool overlaps the
    // waits without hammering the relay. The counters stay exact — each increment
    // is a synchronous step on the single JS thread, and `cursor++` hands each
    // worker a distinct row.
    const concurrency = Math.min(envNum('MAIL_OUTBOX_CONCURRENCY', 5), rows.length);
    let cursor = 0;
    await Promise.all(Array.from({ length: concurrency }, async () => {
      while (cursor < rows.length) {
        const row = rows[cursor++];
        const outcome = await deliverRow(row, { maxAttempts });
        summary.processed++;
        if (outcome.status === 'sent') summary.sent++;
        else if (outcome.status === 'suppressed') summary.suppressed++;
        else if (outcome.status === 'failed') summary.failed++;
        else if (outcome.status === 'deferred') summary.deferred++;
        else summary.retrying++;
      }
    }));

    if (rows.length < limit) break;
  }

  if (summary.processed > 0) {
    console.log(`[EMAIL-OUTBOX] Drained ${summary.processed} row(s): ${summary.sent} sent, ${summary.failed} failed, ${summary.suppressed} suppressed, ${summary.retrying} retrying, ${summary.deferred} deferred.`);
  }
  return { ok: summary.failed === 0, ...summary };
}

module.exports = {
  flushEmailOutbox,
  deliverOutboxRowById,
  // exported for the test suite's ledger assertions
  claimRows,
  DEFAULT_LEASE_MINUTES,
  RETRY_BASE_MINUTES,
};
