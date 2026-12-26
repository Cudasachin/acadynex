/**
 * corporate.js — CORPORATE PORTAL routes (flag: corp.portal).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/corporate', require('./routes/corporate'));
 *
 * Clients CRUD + status, employee enrollments + bulk CSV import (dry-run +
 * error report) + progress rollup, corporate invoicing via invoiceService,
 * payroll price cards + draft runs. Pure rules live in
 * services/features/corporateRules.js (no DB there).
 */

'use strict';

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));
router.param('enrollmentId', numericIdParam('enrollmentId'));

const { auth, authorize, requirePermission, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf } = require('../middleware/scope');
const corp = require('../services/corporateService');

// Flag: featureFlags contract first, fail-open last (missing row = enabled).
let flagCheck = (req, res, next) => next();
try {
  flagCheck = require('../services/featureFlags').requireFlag('corp.portal');
} catch (_) { /* fail open */ }

const STAFF = ['admin', 'sub_admin', 'teacher', 'channel_partner'];
const ADMINS = ['admin', 'sub_admin'];

function sendError(res, err, fallback, notFoundLabel) {
  if (err && err.status === 404) return res.status(404).json({ error: err.message || notFoundLabel });
  if (err && err.status === 400) return res.status(400).json({ error: err.message });
  if (err instanceof RangeError) return res.status(400).json({ error: err.message });
  return res.status(500).json({ error: fallback });
}

// ── clients ──────────────────────────────────────────────────────────────────

router.get('/clients', auth, flagCheck, authorize(...STAFF), requireManagerPermission('corporate', 'read'), async (req, res) => {
  try {
    return res.json(await corp.listClients(tenantIdOf(req.user), req.query));
  } catch (err) {
    console.error('❌ [corp] GET /clients failed:', err.message);
    return res.status(500).json({ error: 'Failed to load corporate clients' });
  }
});

router.post('/clients', auth, flagCheck, authorize(...ADMINS), requirePermission('corporate', 'write'), async (req, res) => {
  try {
    return res.status(201).json(await corp.createClient(tenantIdOf(req.user), req.body || {}, req.user.id));
  } catch (err) {
    console.error('❌ [corp] POST /clients failed:', err.message);
    return sendError(res, err, 'Failed to create corporate client');
  }
});

router.get('/clients/:id', auth, flagCheck, authorize(...STAFF), requireManagerPermission('corporate', 'read'), async (req, res) => {
  try {
    const client = await corp.getClient(tenantIdOf(req.user), req.params.id);
    if (!client) return res.status(404).json({ error: 'Corporate client not found' });
    return res.json(client);
  } catch (err) {
    console.error('❌ [corp] GET /clients/:id failed:', err.message);
    return res.status(500).json({ error: 'Failed to load corporate client' });
  }
});

router.put('/clients/:id', auth, flagCheck, authorize(...ADMINS), requirePermission('corporate', 'write'), async (req, res) => {
  try {
    return res.json(await corp.updateClient(tenantIdOf(req.user), req.params.id, req.body || {}, req.user.id));
  } catch (err) {
    console.error('❌ [corp] PUT /clients/:id failed:', err.message);
    return sendError(res, err, 'Failed to update corporate client');
  }
});

router.patch('/clients/:id/status', auth, flagCheck, authorize(...ADMINS), requirePermission('corporate', 'write'), async (req, res) => {
  try {
    return res.json(await corp.setClientStatus(tenantIdOf(req.user), req.params.id, req.body?.status, req.user.id));
  } catch (err) {
    console.error('❌ [corp] PATCH /clients/:id/status failed:', err.message);
    return sendError(res, err, 'Failed to change client status');
  }
});

// ── enrollments + import + progress ──────────────────────────────────────────

router.get('/clients/:id/enrollments', auth, flagCheck, authorize(...STAFF), requireManagerPermission('corporate', 'read'), async (req, res) => {
  try {
    return res.json(await corp.listEnrollments(tenantIdOf(req.user), req.params.id));
  } catch (err) {
    console.error('❌ [corp] GET /clients/:id/enrollments failed:', err.message);
    return res.status(500).json({ error: 'Failed to load enrollments' });
  }
});

router.post('/clients/:id/enrollments', auth, flagCheck, authorize(...ADMINS), requirePermission('corporate', 'write'), async (req, res) => {
  try {
    const row = await corp.enrollEmployee(tenantIdOf(req.user), req.params.id, req.body || {}, req.user.id);
    return res.status(row._duplicate ? 200 : 201).json(row);
  } catch (err) {
    console.error('❌ [corp] POST /clients/:id/enrollments failed:', err.message);
    return sendError(res, err, 'Failed to enroll employee');
  }
});

router.patch('/enrollments/:enrollmentId/progress', auth, flagCheck, authorize(...STAFF), requireManagerPermission('corporate', 'write'), async (req, res) => {
  try {
    return res.json(await corp.setEnrollmentProgress(tenantIdOf(req.user), req.params.enrollmentId, req.body || {}, req.user.id));
  } catch (err) {
    console.error('❌ [corp] PATCH /enrollments/:id/progress failed:', err.message);
    return sendError(res, err, 'Failed to update progress');
  }
});

router.post('/clients/:id/import', auth, flagCheck, authorize(...ADMINS), requirePermission('corporate', 'write'), async (req, res) => {
  try {
    if (!req.body?.csvText || typeof req.body.csvText !== 'string') {
      return res.status(400).json({ error: 'csvText (string) is required' });
    }
    if (req.body.csvText.length > 1024 * 1024) {
      return res.status(400).json({ error: 'CSV is too large (1 MB max)' });
    }
    return res.json(await corp.importEnrollments({
      tenantId: tenantIdOf(req.user),
      clientId: req.params.id,
      csvText: req.body.csvText,
      dryRun: req.body.dryRun !== false,
      actorId: req.user.id,
    }));
  } catch (err) {
    console.error('❌ [corp] POST /clients/:id/import failed:', err.message);
    return sendError(res, err, 'Failed to import enrollments');
  }
});

router.get('/clients/:id/progress', auth, flagCheck, authorize(...STAFF), requireManagerPermission('corporate', 'read'), async (req, res) => {
  try {
    return res.json(await corp.clientProgress(tenantIdOf(req.user), req.params.id));
  } catch (err) {
    console.error('❌ [corp] GET /clients/:id/progress failed:', err.message);
    return sendError(res, err, 'Failed to load progress');
  }
});

router.post('/clients/:id/invoice', auth, flagCheck, authorize(...ADMINS), requirePermission('corporate', 'write'), async (req, res) => {
  try {
    const result = await corp.triggerClientInvoice({
      tenantId: tenantIdOf(req.user),
      clientId: req.params.id,
      lines: req.body?.lines || [],
      gstPercent: req.body?.gstPercent,
      currency: req.body?.currency,
      actorId: req.user.id,
    });
    if (!result.ok) return res.status(503).json({ error: 'Invoicing is unavailable right now' });
    return res.status(201).json(result.invoice);
  } catch (err) {
    console.error('❌ [corp] POST /clients/:id/invoice failed:', err.message);
    return sendError(res, err, 'Failed to raise invoice');
  }
});

// ── payroll price cards + draft runs ─────────────────────────────────────────

router.get('/payroll/rules', auth, flagCheck, authorize(...STAFF), requireManagerPermission('corporate', 'read'), async (req, res) => {
  try {
    return res.json(await corp.listPayrollRules(tenantIdOf(req.user), { teacherId: req.query.teacher_id ?? null }));
  } catch (err) {
    console.error('❌ [corp] GET /payroll/rules failed:', err.message);
    return res.status(500).json({ error: 'Failed to load payroll rules' });
  }
});

router.post('/payroll/rules', auth, flagCheck, authorize(...ADMINS), requirePermission('corporate', 'write'), async (req, res) => {
  try {
    return res.status(201).json(await corp.upsertPayrollRule(tenantIdOf(req.user), req.body || {}, req.user.id));
  } catch (err) {
    console.error('❌ [corp] POST /payroll/rules failed:', err.message);
    return sendError(res, err, 'Failed to save payroll rule');
  }
});

router.get('/payroll/runs', auth, flagCheck, authorize(...ADMINS), requirePermission('corporate', 'read'), async (req, res) => {
  try {
    return res.json(await corp.listPayrollRuns(tenantIdOf(req.user)));
  } catch (err) {
    console.error('❌ [corp] GET /payroll/runs failed:', err.message);
    return res.status(500).json({ error: 'Failed to load payroll runs' });
  }
});

router.post('/payroll/runs', auth, flagCheck, authorize(...ADMINS), requirePermission('corporate', 'write'), async (req, res) => {
  try {
    return res.status(201).json(await corp.createPayrollRun({
      tenantId: tenantIdOf(req.user),
      periodStart: req.body?.period_start,
      periodEnd: req.body?.period_end,
      counts: req.body?.counts,
      actorId: req.user.id,
    }));
  } catch (err) {
    console.error('❌ [corp] POST /payroll/runs failed:', err.message);
    return sendError(res, err, 'Failed to draft payroll run');
  }
});

router.patch('/payroll/runs/:id/status', auth, flagCheck, authorize(...ADMINS), requirePermission('corporate', 'write'), async (req, res) => {
  try {
    return res.json(await corp.setPayrollRunStatus(tenantIdOf(req.user), req.params.id, req.body?.status, req.user.id));
  } catch (err) {
    console.error('❌ [corp] PATCH /payroll/runs/:id/status failed:', err.message);
    return sendError(res, err, 'Failed to change run status');
  }
});

module.exports = router;
