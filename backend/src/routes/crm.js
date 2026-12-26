/**
 * crm.js — CRM CORE routes (flag: crm.advanced).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/crm', require('./routes/crm'));
 *
 * Leads CRUD + score + stage + assign + activities + followups/due +
 * score-rules CRUD + chatbot /chat/message + /attribution/export.csv.
 * Pure rules live in services/features/crmRules.js (no DB there).
 * demo_requests flows are never touched — the two funnels must not collide.
 */

'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));
router.param('ruleId', numericIdParam('ruleId'));

const pool = require('../config/database');
const { auth, authorize, requirePermission, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf } = require('../middleware/scope');
const crm = require('../services/crmService');

// Flag: featureFlags contract first, fail-open last (missing row = enabled).
let flagCheck = (req, res, next) => next();
try {
  flagCheck = require('../services/featureFlags').requireFlag('crm.advanced');
} catch (_) { /* fail open */ }

const STAFF = ['admin', 'sub_admin', 'teacher', 'channel_partner'];

// ── leads ────────────────────────────────────────────────────────────────────

router.get('/leads', auth, flagCheck, authorize(...STAFF), requireManagerPermission('crm', 'read'), async (req, res) => {
  try {
    const leads = await crm.listLeads(tenantIdOf(req.user), req.query, pool);
    return res.json(leads);
  } catch (err) {
    console.error('❌ [crm] GET /leads failed:', err.message);
    return res.status(500).json({ error: 'Failed to load leads' });
  }
});

router.post('/leads', auth, flagCheck, authorize(...STAFF), requireManagerPermission('crm', 'write'), async (req, res) => {
  try {
    if (!req.body?.name && !req.body?.phone && !req.body?.email) {
      return res.status(400).json({ error: 'At least one of name, phone, email is required' });
    }
    const lead = await crm.createLead(tenantIdOf(req.user), req.body || {}, req.user.id, pool);
    return res.status(201).json(lead);
  } catch (err) {
    console.error('❌ [crm] POST /leads failed:', err.message);
    return res.status(500).json({ error: 'Failed to create lead' });
  }
});

router.get('/leads/:id', auth, flagCheck, authorize(...STAFF), requireManagerPermission('crm', 'read'), async (req, res) => {
  try {
    const lead = await crm.getLead(tenantIdOf(req.user), req.params.id, pool);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    return res.json(lead);
  } catch (err) {
    console.error('❌ [crm] GET /leads/:id failed:', err.message);
    return res.status(500).json({ error: 'Failed to load lead' });
  }
});

router.put('/leads/:id', auth, flagCheck, authorize(...STAFF), requireManagerPermission('crm', 'write'), async (req, res) => {
  try {
    const lead = await crm.updateLead(tenantIdOf(req.user), req.params.id, req.body || {}, req.user.id, pool);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    return res.json(lead);
  } catch (err) {
    console.error('❌ [crm] PUT /leads/:id failed:', err.message);
    return res.status(500).json({ error: 'Failed to update lead' });
  }
});

router.delete('/leads/:id', auth, flagCheck, authorize('admin', 'sub_admin'), requirePermission('crm', 'write'), async (req, res) => {
  try {
    const ok = await crm.deleteLead(tenantIdOf(req.user), req.params.id, req.user.id, pool);
    if (!ok) return res.status(404).json({ error: 'Lead not found' });
    return res.json({ ok: true, id: Number(req.params.id) });
  } catch (err) {
    console.error('❌ [crm] DELETE /leads/:id failed:', err.message);
    return res.status(500).json({ error: 'Failed to delete lead' });
  }
});

router.post('/leads/:id/score', auth, flagCheck, authorize(...STAFF), requireManagerPermission('crm', 'write'), async (req, res) => {
  try {
    const out = await crm.applyScoreEvent(tenantIdOf(req.user), req.params.id, req.body?.event, req.user.id, pool);
    if (!out.ok) return res.status(out.status).json({ error: out.error });
    return res.json(out.lead);
  } catch (err) {
    console.error('❌ [crm] POST /leads/:id/score failed:', err.message);
    return res.status(500).json({ error: 'Failed to score lead' });
  }
});

router.patch('/leads/:id/stage', auth, flagCheck, authorize(...STAFF), requireManagerPermission('crm', 'write'), async (req, res) => {
  try {
    const out = await crm.setStage(tenantIdOf(req.user), req.params.id, req.body?.stage, req.user.id, pool);
    if (!out.ok) return res.status(out.status).json({ error: out.error });
    return res.json(out.lead);
  } catch (err) {
    console.error('❌ [crm] PATCH /leads/:id/stage failed:', err.message);
    return res.status(500).json({ error: 'Failed to move lead' });
  }
});

router.post('/leads/:id/assign', auth, flagCheck, authorize(...STAFF), requireManagerPermission('crm', 'write'), async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    if (req.body?.counsellor_id) {
      const out = await crm.assignCounsellor(tid, req.params.id, req.body.counsellor_id, req.user.id, pool);
      if (!out.ok) return res.status(out.status).json({ error: out.error });
      return res.json(out.lead);
    }
    const out = await crm.autoAssignCounsellor(tid, req.params.id, req.body?.candidates, req.body?.last_index ?? -1, req.user.id, pool);
    if (!out.ok) return res.status(out.status).json({ error: out.error });
    return res.json({ ...out.lead, _rr_next_index: out.nextIndex });
  } catch (err) {
    console.error('❌ [crm] POST /leads/:id/assign failed:', err.message);
    return res.status(500).json({ error: 'Failed to assign lead' });
  }
});

router.post('/leads/:id/click', auth, flagCheck, authorize(...STAFF), requireManagerPermission('crm', 'write'), async (req, res) => {
  try {
    const out = await crm.captureClick(tenantIdOf(req.user), req.params.id, req.body || {}, pool);
    if (!out.ok) return res.status(out.status).json({ error: out.error });
    return res.json(out.lead);
  } catch (err) {
    console.error('❌ [crm] POST /leads/:id/click failed:', err.message);
    return res.status(500).json({ error: 'Failed to capture click ids' });
  }
});

// ── activities ───────────────────────────────────────────────────────────────

router.get('/leads/:id/activities', auth, flagCheck, authorize(...STAFF), requireManagerPermission('crm', 'read'), async (req, res) => {
  try {
    const rows = await crm.listActivities(tenantIdOf(req.user), req.params.id, pool);
    if (!rows) return res.status(404).json({ error: 'Lead not found' });
    return res.json(rows);
  } catch (err) {
    console.error('❌ [crm] GET /leads/:id/activities failed:', err.message);
    return res.status(500).json({ error: 'Failed to load activities' });
  }
});

router.post('/leads/:id/activities', auth, flagCheck, authorize(...STAFF), requireManagerPermission('crm', 'write'), async (req, res) => {
  try {
    const lead = await crm.getLead(tenantIdOf(req.user), req.params.id, pool);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });
    const row = await crm.logActivity(req.params.id, { actorId: req.user.id, kind: req.body?.kind, note: req.body?.note }, pool);
    return res.status(201).json(row);
  } catch (err) {
    console.error('❌ [crm] POST /leads/:id/activities failed:', err.message);
    return res.status(500).json({ error: 'Failed to log activity' });
  }
});

// ── follow-ups due ───────────────────────────────────────────────────────────

router.get('/followups/due', auth, flagCheck, authorize(...STAFF), requireManagerPermission('crm', 'read'), async (req, res) => {
  try {
    const rows = await crm.dueFollowups(pool, tenantIdOf(req.user));
    return res.json(rows);
  } catch (err) {
    console.error('❌ [crm] GET /followups/due failed:', err.message);
    return res.status(500).json({ error: 'Failed to load due follow-ups' });
  }
});

// ── score rules (admin config) ───────────────────────────────────────────────

router.get('/score-rules', auth, flagCheck, authorize('admin', 'sub_admin'), requirePermission('crm', 'read'), async (req, res) => {
  try {
    const rows = await crm.getScoreRules(tenantIdOf(req.user), pool);
    return res.json(rows);
  } catch (err) {
    console.error('❌ [crm] GET /score-rules failed:', err.message);
    return res.status(500).json({ error: 'Failed to load score rules' });
  }
});

router.post('/score-rules', auth, flagCheck, authorize('admin', 'sub_admin'), requirePermission('crm', 'write'), async (req, res) => {
  try {
    const event = String(req.body?.event || '').trim().slice(0, 80);
    const points = Number(req.body?.points);
    if (!event || !Number.isInteger(points)) {
      return res.status(400).json({ error: 'event (string) and points (integer) are required' });
    }
    const r = await pool.query(
      `INSERT INTO lead_score_rules (tenant_id, event, points) VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id, event) DO UPDATE SET points = $3 RETURNING *`,
      [tenantIdOf(req.user), event, points]
    );
    console.log(`📏 [crm] score rule ${event}=${points} (tenant ${tenantIdOf(req.user)})`);
    return res.status(201).json(r.rows[0]);
  } catch (err) {
    console.error('❌ [crm] POST /score-rules failed:', err.message);
    return res.status(500).json({ error: 'Failed to save score rule' });
  }
});

router.put('/score-rules/:ruleId', auth, flagCheck, authorize('admin', 'sub_admin'), requirePermission('crm', 'write'), async (req, res) => {
  try {
    const points = Number(req.body?.points);
    if (!Number.isInteger(points)) return res.status(400).json({ error: 'points (integer) is required' });
    const r = await pool.query(
      'UPDATE lead_score_rules SET points = $1 WHERE id = $2 AND tenant_id = $3 RETURNING *',
      [points, req.params.ruleId, tenantIdOf(req.user)]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Score rule not found' });
    return res.json(r.rows[0]);
  } catch (err) {
    console.error('❌ [crm] PUT /score-rules/:ruleId failed:', err.message);
    return res.status(500).json({ error: 'Failed to update score rule' });
  }
});

router.delete('/score-rules/:ruleId', auth, flagCheck, authorize('admin', 'sub_admin'), requirePermission('crm', 'write'), async (req, res) => {
  try {
    const r = await pool.query(
      'DELETE FROM lead_score_rules WHERE id = $1 AND tenant_id = $2 RETURNING id',
      [req.params.ruleId, tenantIdOf(req.user)]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Score rule not found' });
    console.log(`🗑️ [crm] score rule #${req.params.ruleId} deleted`);
    return res.json({ ok: true, id: Number(req.params.ruleId) });
  } catch (err) {
    console.error('❌ [crm] DELETE /score-rules/:ruleId failed:', err.message);
    return res.status(500).json({ error: 'Failed to delete score rule' });
  }
});

// ── chatbot ──────────────────────────────────────────────────────────────────

router.post('/chat/message', auth, flagCheck, authorize(...STAFF), requireManagerPermission('crm', 'write'), async (req, res) => {
  try {
    const out = await crm.chatMessage(pool, {
      tenantId: tenantIdOf(req.user),
      sessionId: req.body?.session_id,
      leadId: req.body?.lead_id,
      channel: req.body?.channel,
      message: req.body?.message,
    });
    if (!out.ok) return res.status(out.status).json({ error: out.error });
    return res.json(out);
  } catch (err) {
    console.error('❌ [crm] POST /chat/message failed:', err.message);
    return res.status(500).json({ error: 'Chat failed' });
  }
});

// Public site chat (LeadChatWidget on the landing page). Tenant 1, strict
// rate limit, message capped — creates an anonymous session, no PII required.
const publicChatLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many messages. Please try again later.' },
});

router.post('/chat/public', publicChatLimiter, flagCheck, async (req, res) => {
  try {
    const message = String((req.body && req.body.message) || '').slice(0, 1000);
    const out = await crm.chatMessage(pool, {
      tenantId: 1,
      sessionId: req.body?.session_id,
      leadId: null,
      channel: 'web-public',
      message,
      publicOnly: true,
    });
    if (!out.ok) return res.status(out.status).json({ error: out.error });
    return res.json(out);
  } catch (err) {
    console.error('❌ [crm] POST /chat/public failed:', err.message);
    return res.status(500).json({ error: 'Chat failed' });
  }
});

// ── attribution export ───────────────────────────────────────────────────────

router.get('/attribution/export.csv', auth, flagCheck, authorize('admin', 'sub_admin'), requirePermission('crm', 'read'), async (req, res) => {
  try {
    const csv = await crm.exportConversionsCsv(tenantIdOf(req.user), pool);
    console.log(`📤 [crm] offline-conversion CSV exported (tenant ${tenantIdOf(req.user)})`);
    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', 'attachment; filename="crm-offline-conversions.csv"');
    return res.send(csv);
  } catch (err) {
    console.error('❌ [crm] GET /attribution/export.csv failed:', err.message);
    return res.status(500).json({ error: 'Failed to export conversions' });
  }
});

module.exports = router;
