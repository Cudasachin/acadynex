'use strict';

/**
 * campaigns.js — templates CRUD + preview + send + stats + lead capture
 * (flag: comms.automation).
 * Mount (server.js, NEW — does not reuse /api/comms or /api/email):
 *   app.use('/api/campaigns', require('./routes/campaigns'));
 */

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));

const pool = require('../config/database');
const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf, assertSameTenant } = require('../middleware/scope');
const { resolveTenantByHost } = require('../middleware/tenantDomain');

let flagCheck = (req, res, next) => next();
try { flagCheck = require('../services/featureFlags').requireFlag('comms.automation'); } catch (_) { /* fail open until flags land */ }
let auditLog = async () => null;
try { auditLog = require('../services/auditLog').auditLog; } catch (_) { /* audit optional */ }
let enqueueNotification = null;
try { enqueueNotification = require('../services/notificationQueue').enqueueNotification; } catch (_) { /* queue optional */ }
let renderMergeFields = (c) => String(c || '');
try { renderMergeFields = require('../services/features/commsRules').renderMergeFields; } catch (_) { /* pure fallback */ }

// ── Templates CRUD ─────────────────────────────────────────────────────────

router.get('/templates', auth, authorize('admin', 'sub_admin'), requireManagerPermission('marketing', 'read'), flagCheck, async (req, res) => {
  try {
    const r = await pool.query(
      'SELECT * FROM communication_templates WHERE tenant_id = $1 ORDER BY id DESC LIMIT 100',
      [tenantIdOf(req.user)]
    );
    res.json({ templates: r.rows });
  } catch (err) {
    console.error('❌ [CAMPAIGNS] list templates failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/templates', auth, authorize('admin', 'sub_admin'), requireManagerPermission('marketing', 'write'), flagCheck, async (req, res) => {
  try {
    const { name, channel, subject, content, variables, active } = req.body || {};
    if (!name || !channel) return res.status(400).json({ error: 'name and channel are required' });
    const r = await pool.query(
      `INSERT INTO communication_templates (tenant_id, name, channel, subject, content, variables, active)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7) RETURNING *`,
      [tenantIdOf(req.user), String(name), String(channel), subject || null,
        content || null, JSON.stringify(variables || {}), active !== false]
    );
    await auditLog({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'campaign_template.create', entity: 'communication_templates', entityId: r.rows[0].id });
    res.status(201).json({ template: r.rows[0] });
  } catch (err) {
    console.error('❌ [CAMPAIGNS] create template failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

router.put('/templates/:id', auth, authorize('admin', 'sub_admin'), requireManagerPermission('marketing', 'write'), flagCheck, async (req, res) => {
  try {
    const cur = await pool.query('SELECT * FROM communication_templates WHERE id = $1', [req.params.id]);
    const gate = assertSameTenant(req, cur.rows[0]);
    if (!gate.ok) return res.status(gate.status).json({ error: gate.error });
    const b = req.body || {};
    const r = await pool.query(
      `UPDATE communication_templates SET name = $2, channel = $3, subject = $4,
        content = $5, variables = $6::jsonb, active = $7 WHERE id = $1 RETURNING *`,
      [req.params.id, b.name || cur.rows[0].name, b.channel || cur.rows[0].channel,
        b.subject !== undefined ? b.subject : cur.rows[0].subject,
        b.content !== undefined ? b.content : cur.rows[0].content,
        JSON.stringify(b.variables !== undefined ? b.variables : cur.rows[0].variables),
        b.active !== undefined ? !!b.active : cur.rows[0].active]
    );
    res.json({ template: r.rows[0] });
  } catch (err) {
    console.error('❌ [CAMPAIGNS] update template failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

router.delete('/templates/:id', auth, authorize('admin', 'sub_admin'), requireManagerPermission('marketing', 'write'), flagCheck, async (req, res) => {
  try {
    const cur = await pool.query('SELECT * FROM communication_templates WHERE id = $1', [req.params.id]);
    const gate = assertSameTenant(req, cur.rows[0]);
    if (!gate.ok) return res.status(gate.status).json({ error: gate.error });
    await pool.query('DELETE FROM communication_templates WHERE id = $1', [req.params.id]);
    res.json({ deleted: true });
  } catch (err) {
    console.error('❌ [CAMPAIGNS] delete template failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── Preview-render (renders, never sends) ───────────────────────────────────

router.post('/templates/:id/preview', auth, authorize('admin', 'sub_admin'), requireManagerPermission('marketing', 'read'), flagCheck, async (req, res) => {
  try {
    const cur = await pool.query('SELECT * FROM communication_templates WHERE id = $1', [req.params.id]);
    const gate = assertSameTenant(req, cur.rows[0]);
    if (!gate.ok) return res.status(gate.status).json({ error: gate.error });
    const vars = (req.body && req.body.variables) || {};
    res.json({
      template: cur.rows[0].name,
      subject: renderMergeFields(cur.rows[0].subject || '', vars),
      content: renderMergeFields(cur.rows[0].content || '', vars),
    });
  } catch (err) {
    console.error('❌ [CAMPAIGNS] preview failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── Send (enqueue per recipient) ───────────────────────────────────────────

router.post('/send', auth, authorize('admin', 'sub_admin'), requireManagerPermission('marketing', 'write'), flagCheck, async (req, res) => {
  try {
    if (!enqueueNotification) return res.status(500).json({ error: 'Queue unavailable' });
    const { templateId, recipients, channel, variables, scheduledAt } = req.body || {};
    if (!templateId || !Array.isArray(recipients) || recipients.length === 0) {
      return res.status(400).json({ error: 'templateId and a non-empty recipients array are required' });
    }
    const cur = await pool.query('SELECT * FROM communication_templates WHERE id = $1', [templateId]);
    const gate = assertSameTenant(req, cur.rows[0]);
    if (!gate.ok) return res.status(gate.status).json({ error: gate.error });
    let queued = 0;
    let failed = 0;
    for (const to of recipients.slice(0, 500)) {
      const r = await enqueueNotification({
        tenantId: tenantIdOf(req.user), channel: channel || cur.rows[0].channel,
        to, template: cur.rows[0].name,
        variables: { ...(cur.rows[0].variables || {}), ...(variables || {}) },
        scheduledAt,
      });
      if (r.ok) queued++;
      else failed++;
    }
    await auditLog({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'campaign.send', entity: 'communication_templates', entityId: templateId, meta: { queued, failed } });
    console.log(`📣 [CAMPAIGNS] send template ${templateId}: ${queued} queued, ${failed} failed`);
    res.json({ queued, failed });
  } catch (err) {
    console.error('❌ [CAMPAIGNS] send failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── Stats: opens / clicks from comms_events ────────────────────────────────

router.get('/stats', auth, authorize('admin', 'sub_admin'), requireManagerPermission('marketing', 'read'), flagCheck, async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const r = await pool.query(
      `SELECT e.event, COUNT(*)::int AS n
         FROM comms_events e JOIN notification_outbox o ON o.id = e.outbox_id
        WHERE o.tenant_id = $1 GROUP BY e.event`,
      [tid]
    );
    const byEvent = {};
    for (const row of r.rows) byEvent[row.event] = row.n;
    const q = await pool.query(
      `SELECT status, COUNT(*)::int AS n FROM notification_outbox WHERE tenant_id = $1 GROUP BY status`,
      [tid]
    );
    const byStatus = {};
    for (const row of q.rows) byStatus[row.status] = row.n;
    res.json({
      opens: byEvent.open || 0,
      clicks: byEvent.click || 0,
      sent: byStatus.sent || 0,
      pending: byStatus.pending || 0,
      failed: byStatus.failed || 0,
      byEvent,
    });
  } catch (err) {
    console.error('❌ [CAMPAIGNS] stats failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── Lead capture (public website form) ─────────────────────────────────────
// leads is built in parallel by the CRM slice: INSERT, and on any failure
// (table missing, shape drift) fall back to a comms_events note. Never 500s
// a prospect's form submit.

router.post('/capture', async (req, res) => {
  try {
    const { name, email, phone, source, message } = req.body || {};
    if (!name && !email && !phone) return res.status(400).json({ error: 'name, email or phone is required' });
    // Public website form: the tenant comes from the Host header (white-label
    // domain), never from the client body — a body tenantId would let anyone
    // inject leads into another institute.
    const tenantId = await resolveTenantByHost(req.headers && req.headers.host);
    try {
      const r = await pool.query(
        `INSERT INTO leads (tenant_id, name, email, phone, source, notes, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW()) RETURNING id`,
        [tenantId, name || null, email || null, phone || null, source || 'website', message || null]
      );
      console.log(`🧲 [CAMPAIGNS] lead captured → leads#${r.rows[0].id}`);
      return res.status(201).json({ stored: 'leads', id: r.rows[0].id });
    } catch (leadErr) {
      console.warn('⚠️ [CAMPAIGNS] leads table unavailable, fallback to comms_events:', leadErr.message);
      const note = JSON.stringify({ kind: 'lead_capture', tenantId, name, email, phone, source, message });
      await pool.query('INSERT INTO comms_events (outbox_id, event) VALUES (NULL, $1)', [note.slice(0, 500)]);
      return res.status(201).json({ stored: 'comms_events_fallback', note: 'leads table unavailable; held in comms_events' });
    }
  } catch (err) {
    console.error('❌ [CAMPAIGNS] capture failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
