/**
 * whatsappService.js — Zero-Markup WhatsApp Automation Engine
 *
 * Implements direct integration with:
 *   1. Official Meta WhatsApp Cloud API (Graph API v21.0+) — 0% markup, direct provider.
 *   2. Self-Hosted QR Session Gateway (e.g. Baileys / WPPConnect HTTP Bridge) — 100% free unmetered.
 *
 * Provides automated business triggers:
 *   - Absence Alert (triggers 15 mins after live class start)
 *   - Fee Reminder (triggers 3 days before installment due date)
 *   - Exam Scorecard (triggers on exam completion)
 */

'use strict';

const pool = require('../config/database');
const { maskPhone } = require('../utils/privacy');

/**
 * Fetch active WhatsApp configuration from DB with environment variable fallbacks.
 *
 * `whatsapp_configs` used to be a single global row (`WHERE id = 1`), so one
 * server could only ever have one institute's sender. Tenant 1 keeps the
 * historical behaviour, including the env fallback. Any OTHER tenant with no
 * row of its own is reported inactive rather than falling back to the global
 * env credentials — otherwise a new institute would silently send fee
 * reminders from another company's approved number.
 */
async function getWhatsAppConfig(tenantId = 1) {
  const tid = Number(tenantId) || 1;
  try {
    const res = await pool.query('SELECT * FROM whatsapp_configs WHERE tenant_id = $1 LIMIT 1', [tid]);
    const dbConfig = res.rows[0];

    if (!dbConfig && tid !== 1) {
      return { provider: 'none', accessToken: '', phoneNumberId: '', isActive: false, notConfiguredForTenant: true };
    }

    // Tenant 1 (or a missing row) keeps falling back to the environment, so an
    // existing single-institute deployment is unaffected.
    const config = dbConfig || {};
    return {
      provider: config.provider || process.env.WHATSAPP_PROVIDER || 'meta_cloud',
      phoneNumberId: config.phone_number_id || process.env.WHATSAPP_PHONE_NUMBER_ID || '',
      accessToken: config.access_token || process.env.WHATSAPP_ACCESS_TOKEN || '',
      apiVersion: config.api_version || process.env.WHATSAPP_API_VERSION || 'v21.0',
      qrGatewayUrl: config.qr_gateway_url || process.env.WHATSAPP_QR_GATEWAY_URL || '',
      qrGatewayApiKey: config.qr_gateway_api_key || process.env.WHATSAPP_QR_API_KEY || '',
      isActive: config.is_active !== undefined ? config.is_active : (process.env.WHATSAPP_ENABLED === 'true'),
      absenceAlertsEnabled: config.absence_alerts_enabled !== false,
      feeRemindersEnabled: config.fee_reminders_enabled !== false,
      examScorecardsEnabled: config.exam_scorecards_enabled !== false,
    };
  } catch (err) {
    console.warn('[WHATSAPP] Failed to read whatsapp_configs from DB, using env fallback:', err.message);
    return {
      provider: process.env.WHATSAPP_PROVIDER || 'meta_cloud',
      phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID || '',
      accessToken: process.env.WHATSAPP_ACCESS_TOKEN || '',
      apiVersion: process.env.WHATSAPP_API_VERSION || 'v21.0',
      qrGatewayUrl: process.env.WHATSAPP_QR_GATEWAY_URL || '',
      qrGatewayApiKey: process.env.WHATSAPP_QR_API_KEY || '',
      isActive: process.env.WHATSAPP_ENABLED === 'true',
      absenceAlertsEnabled: true,
      feeRemindersEnabled: true,
      examScorecardsEnabled: true,
    };
  }
}

/**
 * Sanitize recipient phone number into E.164 without '+' or leading zeros.
 * Standard Indian format: 919876543210
 */
function sanitizePhoneNumber(phone) {
  if (!phone) return null;
  let cleaned = String(phone).replace(/\D/g, '');
  if (cleaned.length === 10) {
    cleaned = '91' + cleaned; // Default country code to India if 10 digits
  }
  return cleaned;
}

/**
 * Log message outcome to the database, attributed to the sending tenant.
 *
 * tenant_id is NOT NULL (migration 011) with DEFAULT 1: omitting it silently
 * files every institute's sends under tenant 1, so per-tenant delivery logs
 * read empty everywhere else and tenant 1 sees other institutes' traffic.
 */
async function logMessage({ tenantId, recipientPhone, studentId, triggerType, templateName, messageBody, deliveryStatus, errorMessage }) {
  try {
    await pool.query(
      `INSERT INTO whatsapp_logs
        (tenant_id, recipient_phone, student_id, trigger_type, template_name, message_body, delivery_status, error_message, sent_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
      [Number(tenantId) || 1, recipientPhone, studentId || null, triggerType, templateName || null, messageBody, deliveryStatus, errorMessage || null]
    );
  } catch (err) {
    console.error('[WHATSAPP LOG] Failed to log message:', err.message);
  }
}

/**
 * Send raw text or template message via Meta WhatsApp Cloud API.
 */
async function sendViaMetaCloud(config, toPhone, messageText, templateData = null) {
  const url = `https://graph.facebook.com/${config.apiVersion}/${config.phoneNumberId}/messages`;

  let payload;
  if (templateData) {
    payload = {
      messaging_product: 'whatsapp',
      to: toPhone,
      type: 'template',
      template: {
        name: templateData.name,
        language: { code: templateData.lang || 'en_US' },
        ...(templateData.components ? { components: templateData.components } : {})
      }
    };
  } else {
    payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: toPhone,
      type: 'text',
      text: { preview_url: true, body: messageText }
    };
  }

  // Meta can stall; without a timeout every hung call pins its request and,
  // inside a cron, blocks the mutex for the next tick.
  const response = await fetch(url, {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: {
      'Authorization': `Bearer ${config.accessToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(payload)
  });

  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error?.message || `Meta API error HTTP ${response.status}`);
  }

  return data;
}

/**
 * Send message via Self-Hosted QR Gateway (Baileys / WPPConnect HTTP bridge).
 */
async function sendViaQrGateway(config, toPhone, messageText) {
  if ((config.qrGatewayUrl || '').startsWith('internal')) {
    return require('./waBridge').sendText(toPhone, messageText);
  }
  if (!config.qrGatewayUrl) {
    throw new Error('QR Gateway URL not configured');
  }

  const response = await fetch(`${config.qrGatewayUrl}/api/send-message`, {
    method: 'POST',
    signal: AbortSignal.timeout(15000),
    headers: {
      'Content-Type': 'application/json',
      ...(config.qrGatewayApiKey ? { 'x-api-key': config.qrGatewayApiKey } : {})
    },
    body: JSON.stringify({
      phone: toPhone,
      message: messageText
    })
  });

  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.message || `QR Gateway error HTTP ${response.status}`);
  }

  return data;
}

/**
 * Universal dispatcher: routes message to active provider.
 */
async function dispatchMessage({ tenantId, recipientPhone, studentId, triggerType, templateName, messageText, templateData }) {
  const phone = sanitizePhoneNumber(recipientPhone);
  if (!phone) {
    // Masked: logs ship to aggregators and rotate onto backups; the raw input
    // here can be anything the caller passed, including PII.
    console.warn(`[WHATSAPP] Invalid recipient phone: "${maskPhone(String(recipientPhone || ''))}"`);
    return { success: false, error: 'Invalid phone number' };
  }

  const config = await getWhatsAppConfig(tenantId);

  // If not configured in production, log as mock to test without failing.
  // The message body is never logged: it names students, fees and scores.
  if (!config.isActive || (!config.accessToken && !config.qrGatewayUrl)) {
    console.log(`[WHATSAPP MOCK] Trigger [${triggerType}] template=${templateName || 'adhoc'} -> ${maskPhone(phone)} (body suppressed)`);
    await logMessage({
      tenantId,
      recipientPhone: phone,
      studentId,
      triggerType,
      templateName,
      messageBody: messageText,
      deliveryStatus: 'mock',
      errorMessage: 'WhatsApp service not enabled or missing credentials'
    });
    return { success: true, mock: true };
  }

  try {
    let result;
    if (config.provider === 'meta_cloud') {
      result = await sendViaMetaCloud(config, phone, messageText, templateData);
    } else {
      result = await sendViaQrGateway(config, phone, messageText);
    }

    await logMessage({
      tenantId,
      recipientPhone: phone,
      studentId,
      triggerType,
      templateName,
      messageBody: messageText,
      deliveryStatus: 'sent'
    });

    return { success: true, result };
  } catch (err) {
    console.error(`[WHATSAPP ERROR] Failed to send ${triggerType} to ${maskPhone(phone)}:`, err.message);
    await logMessage({
      tenantId,
      recipientPhone: phone,
      studentId,
      triggerType,
      templateName,
      messageBody: messageText,
      deliveryStatus: 'failed',
      errorMessage: err.message
    });
    return { success: false, error: err.message };
  }
}

// ============================================================================
// AUTOMATED BUSINESS TRIGGERS
// ============================================================================

/**
 * 1. Absence Alert (Triggered 15 mins after live class start)
 */
async function triggerAbsenceAlert({ tenantId, studentId, studentName, parentPhone, className, batchName, time }) {
  const config = await getWhatsAppConfig(tenantId);
  if (!config.absenceAlertsEnabled) return { skipped: true };

  const messageText = `Namaste! Your child *${studentName}* is absent from today's live class *${className}* (${batchName || 'Batch'}) scheduled at *${time || '5:00 PM'}*. Please ensure they attend to stay on track with their curriculum.`;

  return dispatchMessage({ tenantId,
    recipientPhone: parentPhone,
    studentId,
    triggerType: 'absence_alert',
    templateName: 'student_absence_alert',
    messageText,
    templateData: {
      name: 'student_absence_alert',
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: studentName },
            { type: 'text', text: className },
            { type: 'text', text: time || 'Today' }
          ]
        }
      ]
    }
  });
}

/**
 * 2. Fee Reminder (Triggered 3 days before installment due date)
 */
async function triggerFeeReminder({ tenantId, studentId, studentName, parentPhone, installmentAmount, dueDate, paymentUrl }) {
  const config = await getWhatsAppConfig(tenantId);
  if (!config.feeRemindersEnabled) return { skipped: true };

  const formattedAmount = Number(installmentAmount || 0).toLocaleString('en-IN');
  const payLink = paymentUrl || process.env.FRONTEND_URL || 'https://acadynex.vita-m.com';

  const messageText = `Dear Parent, reminder: Fee installment of *₹${formattedAmount}* for *${studentName}* is due on *${dueDate}*. You can pay securely online via UPI/Card here: ${payLink}\nThank you!`;

  return dispatchMessage({ tenantId,
    recipientPhone: parentPhone,
    studentId,
    triggerType: 'fee_reminder',
    templateName: 'fee_due_reminder',
    messageText,
    templateData: {
      name: 'fee_due_reminder',
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: studentName },
            { type: 'text', text: `₹${formattedAmount}` },
            { type: 'text', text: dueDate },
            { type: 'text', text: payLink }
          ]
        }
      ]
    }
  });
}

/**
 * 3. Exam Scorecard (Triggered immediately when test results are published)
 */
async function triggerExamScorecard({ tenantId, studentId, studentName, parentPhone, examTitle, score, maxScore, rank, reportUrl }) {
  const config = await getWhatsAppConfig(tenantId);
  if (!config.examScorecardsEnabled) return { skipped: true };

  const viewLink = reportUrl || process.env.FRONTEND_URL || 'https://acadynex.vita-m.com';
  const rankStr = rank ? ` (Batch Rank: #${rank})` : '';

  const messageText = `Dear Parent, results for *${examTitle}* are out! *${studentName}* scored *${score} / ${maxScore}*${rankStr}.\nView detailed analysis & answer solutions here: ${viewLink}`;

  return dispatchMessage({ tenantId,
    recipientPhone: parentPhone,
    studentId,
    triggerType: 'exam_scorecard',
    templateName: 'exam_scorecard_published',
    messageText,
    templateData: {
      name: 'exam_scorecard_published',
      components: [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: studentName },
            { type: 'text', text: examTitle },
            { type: 'text', text: `${score}/${maxScore}` },
            { type: 'text', text: viewLink }
          ]
        }
      ]
    }
  });
}

module.exports = {
  getWhatsAppConfig,
  dispatchMessage,
  triggerAbsenceAlert,
  triggerFeeReminder,
  triggerExamScorecard
};
