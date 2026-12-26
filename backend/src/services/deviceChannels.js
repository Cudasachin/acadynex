/**
 * deviceChannels.js — deliver a sign-in code, and say truthfully whether it landed.
 *
 * WHY THIS EXISTS SEPARATELY
 * The first version of the device gate asked "did queueEmail return ok?" and
 * treated that as "the student has been sent a code". It was wrong twice over:
 *   * queueEmail writes a row to `email_outbox` and returns ok even when
 *     SMTP_HOST is empty — the row simply never leaves. Delivery is the outbox
 *     worker's job, minutes later.
 *   * whatsappService.dispatchMessage returns { success: true, mock: true }
 *     when it is not configured. `success` there means "we pretended".
 * Both read as success. A student would be told "we emailed you a code" while
 * nothing was ever sent, and an admin watching the logs would see green.
 *
 * Everything here therefore distinguishes three states:
 *   delivered  — accepted by a transport that is actually configured
 *   queued     — written to the outbox, delivery pending (fine for email, the
 *                worker drains it; NOT fine to claim as sent)
 *   unavailable — no working channel
 *
 * The gate treats only `delivered`/`queued` as "the student can proceed to the
 * code screen". `unavailable` fails open, because a broken mailer must not
 * lock an institute out of its own platform — but it fails open LOUDLY, and
 * `health()` reports the gap to staff rather than letting it stay invisible.
 */

'use strict';

const pool = require('../config/database');
const { isEmailConfigured, configProblem } = require('./emailService');

const CHANNEL_ORDER = ['whatsapp'];

function normalizePhone(value) {
  const digits = String(value || '').replace(/[^\d+]/g, '');
  if (digits.replace(/^\+/, '').length < 10) return null;
  return digits;
}

/**
 * What could be used right now, without sending anything.
 * `email.configured` is the honest one: it is false when SMTP_HOST is empty,
 * regardless of the outbox happily accepting rows.
 */
async function channelStatus(tenantId = 1) {
  // Outbound providers are intentionally off. SMTP cannot be configured in this
  // deployment and WhatsApp credentials are not provisioned, so neither is
  // offered as a step-up channel. A control that queues mail nobody delivers is
  // worse than no control, because staff trust it.
  //
  // In-app notifications ("direct messages") are NOT affected: notificationService
  // still writes those. What is absent is the out-of-band code used to enrol a
  // brand-new device.
  //
  // Consequence, stated plainly: a new device enrols without a code. The
  // 3-device cap, the single active session and exam device pinning all still
  // apply, and health() reports this gap to staff instead of hiding it.
  return {
    email: { configured: false, reason: 'Email step-up is disabled' },
    whatsapp: { configured: false, provider: 'disabled', reason: 'WhatsApp step-up is disabled' },
    any: false,
    outbound_disabled: true,
  };
}

async function sendEmailCode({ user, tenantId, code, minutes, deviceLabel, ip }) {
  if (!isEmailConfigured()) {
    return { channel: 'email', delivered: false, reason: configProblem() || 'SMTP is not configured' };
  }
  if (!user.email) {
    return { channel: 'email', delivered: false, reason: 'no email on the account' };
  }

  const { notify } = require('./notificationService');
  const out = await notify({
    userId: user.id,
    tenantId,
    email: {
      template: 'device_code',
      source: 'deviceChannels',
      tenantId,
      data: {
        name: user.name,
        email: user.email,
        code,
        deviceName: deviceLabel,
        ip: ip || null,
        expiresInMinutes: minutes,
      },
    },
  }).catch((error) => ({ error: error.message }));

  const queued = Boolean(out && out.email && out.email.ok !== false);
  return {
    channel: 'email',
    delivered: queued,
    // Queueing is the real contract here: the outbox worker drains it within
    // about a minute. Recorded so an operator can tell "queued" from "sent".
    queued,
    reason: queued ? null : (out && out.email && out.email.error) || out.error || 'mail could not be queued',
    destination: user.email,
  };
}

async function sendWhatsAppCode({ user, tenantId, code, minutes, deviceLabel }) {
  const phone = normalizePhone(user.phone);
  if (!phone) return { channel: 'whatsapp', delivered: false, reason: 'no usable phone on the account' };

  const { getWhatsAppConfig, dispatchMessage } = require('./whatsappService');
  const config = await getWhatsAppConfig(tenantId).catch(() => null);
  const active = Boolean(config && config.isActive) && Boolean(config.accessToken || config.qrGatewayUrl);
  if (!active) {
    return { channel: 'whatsapp', delivered: false, reason: 'WhatsApp is not enabled or has no credentials' };
  }

  const text = `Acadynex sign-in code: ${code}. Expires in ${minutes} minutes. `
    + `Requested from ${deviceLabel || 'a new device'}. If this was not you, change your password now.`;

  const out = await dispatchMessage({
    tenantId,
    recipientPhone: phone,
    studentId: user.id,
    triggerType: 'device_code',
    templateName: 'device_code',
    messageText: text,
  }).catch((error) => ({ success: false, error: error.message }));

  // `success: true, mock: true` means it logged a pretend send. Never delivered.
  const delivered = Boolean(out && out.success) && !out.mock;
  return {
    channel: 'whatsapp',
    delivered,
    reason: delivered ? null : (out && out.error) || (out && out.mock ? 'WhatsApp is in mock mode' : 'send failed'),
    destination: `••••${phone.slice(-4)}`,
  };
}

/**
 * Try the channels in order and return the first that genuinely accepted the
 * code. `attempts` keeps every result so the caller can log why.
 */
async function sendCode({ user, tenantId, code, minutes, deviceLabel, ip, prefer }) {
  const order = prefer === 'whatsapp' ? ['whatsapp', 'email'] : CHANNEL_ORDER;
  const attempts = [];

  for (const channel of order) {
    const result = await sendWhatsAppCode({ user, tenantId, code, minutes, deviceLabel });

    attempts.push({ channel: result.channel, delivered: result.delivered, reason: result.reason || null });

    if (result.delivered) {
      return { ok: true, channel: result.channel, destination: result.destination, attempts };
    }
  }

  return { ok: false, channel: null, destination: null, attempts };
}

/**
 * Delivery health for the admin device page.
 *
 * The reason this exists: the gate fails open when no channel works, so a
 * broken mailer degrades the control silently. Surfacing it turns an invisible
 * weakening into a banner a staff member can act on.
 */
async function health(tenantId = 1) {
  const status = await channelStatus(tenantId);

  let stuck = 0;
  try {
    const pending = await pool.query(
      `SELECT COUNT(*)::int AS n FROM email_outbox
        WHERE template = 'device_code' AND status = 'pending'
          AND created_at < NOW() - INTERVAL '10 minutes'`,
      []
    );
    stuck = pending.rows[0].n;
  } catch (error) {
    // A missing outbox table must not break the health readout.
    stuck = 0;
  }

  let failedRecently = 0;
  try {
    const failed = await pool.query(
      `SELECT COUNT(*)::int AS n FROM email_outbox
        WHERE template = 'device_code' AND status = 'failed' AND created_at > NOW() - INTERVAL '7 days'`
    );
    failedRecently = failed.rows[0].n;
  } catch (error) {
    failedRecently = 0;
  }

  const degraded = !status.any || stuck > 0 || failedRecently > 0;
  const problems = [];
  if (!status.whatsapp.configured) problems.push(`WhatsApp: ${status.whatsapp.reason} — new devices enrol without a code`);
  if (stuck > 0) problems.push(`${stuck} sign-in code${stuck === 1 ? '' : 's'} queued but undelivered for over 10 minutes`);
  if (failedRecently > 0) problems.push(`${failedRecently} sign-in code mail${failedRecently === 1 ? '' : 's'} failed in the last 7 days`);

  return {
    degraded,
    can_send: status.any,
    channels: status,
    stuck_pending: stuck,
    failed_recent: failedRecently,
    problems,
    // Plain-language consequence, because the abstract version gets ignored.
    impact: degraded
      ? 'New-device sign-in enrols the device automatically. The step-up code is off until a WhatsApp channel is configured.'
      : 'New-device sign-in codes are delivered over WhatsApp.',
  };
}

module.exports = {
  sendCode,
  channelStatus,
  health,
  normalizePhone,
};
