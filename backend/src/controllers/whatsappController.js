/**
 * whatsappController.js — Admin Controller for Zero-Markup WhatsApp Engine
 */

'use strict';

const pool = require('../config/database');
const whatsappService = require('../services/whatsappService');
const { tenantIdOf, sameTenant, canAccessBatch, canViewStudent } = require('../middleware/scope');

/**
 * Get current WhatsApp configuration & status.
 */
exports.getConfig = async (req, res) => {
  try {
    const config = await whatsappService.getWhatsAppConfig(tenantIdOf(req.user));
    // Mask sensitive access token for security
    const maskedToken = config.accessToken ? `${config.accessToken.slice(0, 6)}...${config.accessToken.slice(-4)}` : '';

    res.json({
      config: {
        ...config,
        accessToken: maskedToken,
        isConfigured: !!(config.accessToken || config.qrGatewayUrl)
      }
    });
  } catch (err) {
    console.error('[WHATSAPP ADMIN] Get config error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve WhatsApp configuration' });
  }
};

/**
 * Update WhatsApp configuration.
 */
exports.updateConfig = async (req, res) => {
  try {
    const {
      provider,
      phoneNumberId,
      businessAccountId,
      accessToken,
      apiVersion,
      qrGatewayUrl,
      qrGatewayApiKey,
      isActive,
      absenceAlertsEnabled,
      feeRemindersEnabled,
      examScorecardsEnabled
    } = req.body;

    // Build update fields dynamically to preserve token if not sent
    const updates = [];
    const values = [];

    if (provider !== undefined) { values.push(provider); updates.push(`provider = $${values.length}`); }
    if (phoneNumberId !== undefined) { values.push(phoneNumberId); updates.push(`phone_number_id = $${values.length}`); }
    if (businessAccountId !== undefined) { values.push(businessAccountId); updates.push(`business_account_id = $${values.length}`); }
    if (accessToken && !accessToken.includes('...')) { values.push(accessToken); updates.push(`access_token = $${values.length}`); }
    if (apiVersion !== undefined) { values.push(apiVersion); updates.push(`api_version = $${values.length}`); }
    if (qrGatewayUrl !== undefined) { values.push(qrGatewayUrl); updates.push(`qr_gateway_url = $${values.length}`); }
    if (qrGatewayApiKey !== undefined) { values.push(qrGatewayApiKey); updates.push(`qr_gateway_api_key = $${values.length}`); }
    if (isActive !== undefined) { values.push(Boolean(isActive)); updates.push(`is_active = $${values.length}`); }
    if (absenceAlertsEnabled !== undefined) { values.push(Boolean(absenceAlertsEnabled)); updates.push(`absence_alerts_enabled = $${values.length}`); }
    if (feeRemindersEnabled !== undefined) { values.push(Boolean(feeRemindersEnabled)); updates.push(`fee_reminders_enabled = $${values.length}`); }
    if (examScorecardsEnabled !== undefined) { values.push(Boolean(examScorecardsEnabled)); updates.push(`exam_scorecards_enabled = $${values.length}`); }

    updates.push('updated_at = NOW()');

    if (updates.length > 1) {
      const tenantId = tenantIdOf(req.user);
      values.push(tenantId);
      const updated = await pool.query(
        `UPDATE whatsapp_configs SET ${updates.join(', ')} WHERE tenant_id = $${values.length} RETURNING id`,
        values
      );
      if (!updated.rows.length) {
        // First time this institute configures WhatsApp: create its own row
        // instead of writing over the single global sender.
        await pool.query(
          `INSERT INTO whatsapp_configs (tenant_id, provider, phone_number_id, business_account_id,
                                          access_token, api_version, qr_gateway_url, qr_gateway_api_key,
                                          is_active, absence_alerts_enabled, fee_reminders_enabled,
                                          exam_scorecards_enabled)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           ON CONFLICT (tenant_id) DO NOTHING`,
          [
            tenantId, provider || 'meta_cloud', phoneNumberId || null, businessAccountId || null,
            accessToken || null, apiVersion || 'v21.0', qrGatewayUrl || null, qrGatewayApiKey || null,
            isActive !== undefined ? Boolean(isActive) : true,
            absenceAlertsEnabled !== undefined ? Boolean(absenceAlertsEnabled) : true,
            feeRemindersEnabled !== undefined ? Boolean(feeRemindersEnabled) : true,
            examScorecardsEnabled !== undefined ? Boolean(examScorecardsEnabled) : true,
          ]
        );
      }
    }

    res.json({ message: 'WhatsApp configuration updated successfully' });
  } catch (err) {
    console.error('[WHATSAPP ADMIN] Update config error:', err.message);
    res.status(500).json({ error: 'Failed to update WhatsApp configuration' });
  }
};

/**
 * Get message transmission history logs.
 */
exports.getLogs = async (req, res) => {
  try {
    const { limit = 50, triggerType } = req.query;
    const params = [tenantIdOf(req.user)];
    let query = `
      SELECT wl.*, u.name AS student_name
        FROM whatsapp_logs wl
   LEFT JOIN users u ON wl.student_id = u.id
       WHERE wl.tenant_id = $1
    `;

    if (triggerType) {
      params.push(triggerType);
      query += ` AND wl.trigger_type = $${params.length}`;
    }

    params.push(parseInt(limit, 10));
    query += ` ORDER BY wl.sent_at DESC LIMIT $${params.length}`;

    const result = await pool.query(query, params);
    res.json({ logs: result.rows });
  } catch (err) {
    console.error('[WHATSAPP ADMIN] Get logs error:', err.message);
    res.status(500).json({ error: 'Failed to retrieve WhatsApp logs' });
  }
};

/**
 * Batch / multi-student broadcast. Teachers reach only students they share a
 * batch with (checked row-by-row through the canonical scope helpers);
 * recipients resolve server-side because batch rosters strip contact info for
 * non-admins. Every send goes through whatsappService.dispatchMessage — the
 * browser never supplies phone numbers or touches a provider.
 */
exports.sendBatchMessage = async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const { batchId, studentIds, message } = req.body || {};
    const text = String(message || '').trim();
    if (!text) {
      return res.status(400).json({ error: 'A message is required' });
    }
    if (text.length > 1000) {
      return res.status(400).json({ error: 'Message must be 1000 characters or fewer' });
    }

    let targets = [];
    if (batchId !== undefined && batchId !== null && batchId !== '') {
      const bid = Number(batchId);
      if (!Number.isInteger(bid)) return res.status(400).json({ error: 'Invalid batch' });
      if (!(await canAccessBatch(req.user, bid))) {
        return res.status(403).json({ error: 'You cannot message this batch' });
      }
      const r = await pool.query(
        `SELECT u.id, u.name, COALESCE(u.guardian_phone, u.phone) AS phone, u.tenant_id
           FROM batch_students bs JOIN users u ON u.id = bs.student_id
          WHERE bs.batch_id = $1 AND bs.status = 'active' AND u.deleted_at IS NULL`,
        [bid]
      );
      targets = r.rows.filter((u) => sameTenant(req.user, u));
    } else if (Array.isArray(studentIds) && studentIds.length > 0) {
      const ids = [...new Set(studentIds.map(Number).filter(Number.isInteger))].slice(0, 60);
      if (!ids.length) return res.status(400).json({ error: 'No valid students selected' });
      for (const id of ids) {
        if (!(await canViewStudent(req.user, id))) {
          return res.status(403).json({ error: 'One or more students are outside your batches' });
        }
      }
      const r = await pool.query(
        `SELECT id, name, COALESCE(guardian_phone, phone) AS phone, tenant_id
           FROM users WHERE id = ANY($1) AND deleted_at IS NULL`,
        [ids]
      );
      targets = r.rows.filter((u) => sameTenant(req.user, u));
    } else {
      return res.status(400).json({ error: 'Choose a batch or at least one student' });
    }

    let sent = 0;
    let failed = 0;
    let skipped = 0;
    for (const t of targets.slice(0, 200)) {
      if (!t.phone || !String(t.phone).trim()) { skipped += 1; continue; }
      const out = await whatsappService.dispatchMessage({
        tenantId,
        recipientPhone: t.phone,
        studentId: t.id,
        triggerType: 'manual_broadcast',
        templateName: null,
        messageText: text,
      });
      if (out && out.success) sent += 1;
      else failed += 1;
    }

    res.json({ ok: failed === 0, sent, failed, skipped, recipients: targets.length });
  } catch (err) {
    console.error('[WHATSAPP ADMIN] Batch send error:', err.message);
    res.status(500).json({ error: 'Broadcast failed' });
  }
};

/**
 * Send manual test message to verify gateway connectivity.
 */
exports.sendTestMessage = async (req, res) => {
  try {
    const { recipientPhone, testText } = req.body;
    if (!recipientPhone) {
      return res.status(400).json({ error: 'Recipient phone number is required' });
    }

    const message = testText || 'Hello from Acadynex! This is a test message confirming your Zero-Markup WhatsApp gateway is configured properly.';

    const result = await whatsappService.dispatchMessage({
      tenantId: tenantIdOf(req.user),
      recipientPhone,
      studentId: req.user.id,
      triggerType: 'manual_test',
      templateName: null,
      messageText: message
    });

    if (!result.success) {
      return res.status(502).json({ error: result.error || 'Failed to dispatch WhatsApp message' });
    }

    res.json({ message: 'WhatsApp test message dispatched successfully', result });
  } catch (err) {
    console.error('[WHATSAPP ADMIN] Test send error:', err.message);
    res.status(500).json({ error: 'Test dispatch failed' });
  }
};
