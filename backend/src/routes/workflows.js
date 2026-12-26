'use strict';

/**
 * workflows.js — communication automation workflows (flag: comms.automation).
 * Mount (server.js, NEW — does not reuse /api/comms or /api/email):
 *   app.use('/api/workflows', require('./routes/workflows'));
 */

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));

const pool = require('../config/database');
const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf, assertSameTenant } = require('../middleware/scope');

let flagCheck = (req, res, next) => next();
try { flagCheck = require('../services/featureFlags').requireFlag('comms.automation'); } catch (_) { /* fail open until flags land */ }
let auditLog = async () => null;
try { auditLog = require('../services/auditLog').auditLog; } catch (_) { /* audit optional */ }
let engine = null;
try { engine = require('../services/commsEngine'); } catch (_) { /* engine optional */ }
let enqueueNotification = null;
try { enqueueNotification = require('../services/notificationQueue').enqueueNotification; } catch (_) { /* queue optional */ }

router.get('/', auth, authorize('admin', 'sub_admin'), requireManagerPermission('marketing', 'read'), flagCheck, async (req, res) => {
  try {
    const r = await pool.query(
      'SELECT * FROM communication_workflows WHERE tenant_id = $1 ORDER BY id DESC LIMIT 100',
      [tenantIdOf(req.user)]
    );
    res.json({ workflows: r.rows });
  } catch (err) {
    console.error('❌ [WORKFLOWS] list failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/:id', auth, authorize('admin', 'sub_admin'), requireManagerPermission('marketing', 'read'), flagCheck, async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM communication_workflows WHERE id = $1', [req.params.id]);
    const gate = assertSameTenant(req, r.rows[0]);
    if (!gate.ok) return res.status(gate.status).json({ error: gate.error });
    res.json({ workflow: r.rows[0] });
  } catch (err) {
    console.error('❌ [WORKFLOWS] read failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/', auth, authorize('admin', 'sub_admin'), requireManagerPermission('marketing', 'write'), flagCheck, async (req, res) => {
  try {
    const { name, trigger_type, trigger_conditions, actions, active } = req.body || {};
    if (!name || !trigger_type) return res.status(400).json({ error: 'name and trigger_type are required' });
    const r = await pool.query(
      `INSERT INTO communication_workflows (tenant_id, name, trigger_type, trigger_conditions, actions, active)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6) RETURNING *`,
      [tenantIdOf(req.user), String(name), String(trigger_type),
        JSON.stringify(trigger_conditions || {}), JSON.stringify(actions || []), active !== false]
    );
    await auditLog({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'workflow.create', entity: 'communication_workflows', entityId: r.rows[0].id });
    res.status(201).json({ workflow: r.rows[0] });
  } catch (err) {
    console.error('❌ [WORKFLOWS] create failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

router.put('/:id', auth, authorize('admin', 'sub_admin'), requireManagerPermission('marketing', 'write'), flagCheck, async (req, res) => {
  try {
    const cur = await pool.query('SELECT * FROM communication_workflows WHERE id = $1', [req.params.id]);
    const gate = assertSameTenant(req, cur.rows[0]);
    if (!gate.ok) return res.status(gate.status).json({ error: gate.error });
    const b = req.body || {};
    const r = await pool.query(
      `UPDATE communication_workflows SET name = $2, trigger_type = $3,
        trigger_conditions = $4::jsonb, actions = $5::jsonb, active = $6 WHERE id = $1 RETURNING *`,
      [req.params.id, b.name || cur.rows[0].name, b.trigger_type || cur.rows[0].trigger_type,
        JSON.stringify(b.trigger_conditions !== undefined ? b.trigger_conditions : cur.rows[0].trigger_conditions),
        JSON.stringify(b.actions !== undefined ? b.actions : cur.rows[0].actions),
        b.active !== undefined ? !!b.active : cur.rows[0].active]
    );
    await auditLog({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'workflow.update', entity: 'communication_workflows', entityId: req.params.id });
    res.json({ workflow: r.rows[0] });
  } catch (err) {
    console.error('❌ [WORKFLOWS] update failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

router.delete('/:id', auth, authorize('admin', 'sub_admin'), requireManagerPermission('marketing', 'write'), flagCheck, async (req, res) => {
  try {
    const cur = await pool.query('SELECT * FROM communication_workflows WHERE id = $1', [req.params.id]);
    const gate = assertSameTenant(req, cur.rows[0]);
    if (!gate.ok) return res.status(gate.status).json({ error: gate.error });
    await pool.query('DELETE FROM communication_workflows WHERE id = $1', [req.params.id]);
    await auditLog({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'workflow.delete', entity: 'communication_workflows', entityId: req.params.id });
    res.json({ deleted: true });
  } catch (err) {
    console.error('❌ [WORKFLOWS] delete failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

/** Test-fire: evaluate the workflow against a sample event, enqueue matches. */
router.post('/:id/test', auth, authorize('admin', 'sub_admin'), requireManagerPermission('marketing', 'write'), flagCheck, async (req, res) => {
  try {
    const cur = await pool.query('SELECT * FROM communication_workflows WHERE id = $1', [req.params.id]);
    const gate = assertSameTenant(req, cur.rows[0]);
    if (!gate.ok) return res.status(gate.status).json({ error: gate.error });
    const wf = cur.rows[0];
    const event = (req.body && req.body.event) || { type: wf.trigger_type };
    const fires = engine ? engine.evaluateTrigger(wf, event) : wf.trigger_type === event.type;
    let enqueued = 0;
    if (fires && enqueueNotification && Array.isArray(wf.actions)) {
      for (const a of wf.actions) {
        if (!a.channel || !a.to) continue;
        const r = await enqueueNotification({
          tenantId: tenantIdOf(req.user), channel: a.channel, to: a.to,
          template: a.template || wf.name, variables: { ...(a.variables || {}), ...event },
        });
        if (r.ok) enqueued++;
      }
    }
    console.log(`🧪 [WORKFLOWS] test-fire ${wf.id} (${wf.name}): fires=${fires} enqueued=${enqueued}`);
    res.json({ fires, enqueued, event });
  } catch (err) {
    console.error('❌ [WORKFLOWS] test-fire failed:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
