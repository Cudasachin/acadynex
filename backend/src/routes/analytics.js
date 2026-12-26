'use strict';

/**
 * analytics.js — institute-level analytics API (backend only, no frontend).
 *
 * Mount (integration step — server.js is NOT touched by this slice):
 *   app.use('/api/analytics', require('./routes/analytics'));
 * NOTE: /api/reports is taken by routes/reports.js (director exports + learning
 * analytics); this router deliberately uses a different mount.
 *
 *   GET /overview                    institute pulse + revenue sparkline
 *   GET /revenue?branch_id=&from=&to= daily series + branch-wise totals
 *   GET /retention                   cohort retention / churn / utilization
 *   GET /teachers                    per-teacher performance (paginated)
 *   GET /courses/:id/completion      per-batch completion for one course
 *   GET /prediction/weak-areas       topic weakness heuristics
 *   GET /export.csv|/export.xlsx|/export  dataset downloads (?kind=)
 *   GET/POST /views  +  GET/PUT/DELETE /views/:id   saved-views CRUD
 *
 * Flag: analytics.insight (kill-switch via try/catch-require).
 */

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));

const { auth, authorize, requirePermission, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf, canAccessBatch } = require('../middleware/scope');
const pool = require('../config/database');
const svc = require('../services/analyticsService');
const rules = require('../services/features/analyticsRules');

// Built in parallel — pass-through keeps this slice loadable without flags.
let flag = (req, res, next) => next();
try {
  flag = require('../services/featureFlags').requireFlag('analytics.insight');
} catch (_) { /* pass-through above */ }

let ExcelJS = null;
try {
  ExcelJS = require('exceljs'); // present in backend/package.json ^4.4.0
} catch (_) { /* csv-only; /export.xlsx answers 501 with a note */ }

const STAFF = ['admin', 'sub_admin', 'teacher'];
const ADM = ['admin', 'sub_admin'];
const READ = (req, res, next) => requireManagerPermission('reports', 'read')(req, res, next);

const positiveInt = (v, fb = null) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fb;
};

async function resolveBranch(req, res) {
  const raw = req.query.branch_id;
  if (raw === null || raw === undefined || raw === '') return { branchId: null };
  const branchId = positiveInt(raw, null);
  if (!branchId) { res.status(400).json({ error: 'branch_id must be a positive integer' }); return { error: true }; }
  try {
    const check = await pool.query('SELECT id FROM branches WHERE id = $1 AND tenant_id = $2', [branchId, tenantIdOf(req.user)]);
    if (!check.rows.length) { res.status(404).json({ error: 'Branch not found' }); return { error: true }; }
  } catch (_) {
    const check = await pool.query('SELECT id FROM branches WHERE id = $1', [branchId]);
    if (!check.rows.length) { res.status(404).json({ error: 'Branch not found' }); return { error: true }; }
  }
  return { branchId };
}

// ── overview ─────────────────────────────────────────────────────────────────
router.get('/overview', auth, authorize(...STAFF), READ, flag, async (req, res) => {
  try {
    res.json(await svc.getOverview(tenantIdOf(req.user), { days: positiveInt(req.query.days, 30) }));
  } catch (err) {
    console.error('📊 GET /analytics/overview failed:', err.message);
    res.status(500).json({ error: 'Could not build the overview' });
  }
});

// ── revenue ──────────────────────────────────────────────────────────────────
router.get('/revenue', auth, authorize(...ADM), READ, flag, async (req, res) => {
  try {
    const { branchId, error } = await resolveBranch(req, res);
    if (error) return;
    res.json(await svc.getRevenue(tenantIdOf(req.user), {
      branchId,
      from: req.query.from || null,
      to: req.query.to || null,
      page: positiveInt(req.query.page, 1),
      limit: positiveInt(req.query.limit, 31),
    }));
  } catch (err) {
    console.error('📊 GET /analytics/revenue failed:', err.message);
    res.status(500).json({ error: 'Could not build revenue analytics' });
  }
});

// ── retention ────────────────────────────────────────────────────────────────
router.get('/retention', auth, authorize(...ADM), READ, flag, async (req, res) => {
  try {
    res.json(await svc.getRetention(tenantIdOf(req.user)));
  } catch (err) {
    console.error('📊 GET /analytics/retention failed:', err.message);
    res.status(500).json({ error: 'Could not build retention analytics' });
  }
});

// ── teachers ─────────────────────────────────────────────────────────────────
router.get('/teachers', auth, authorize(...ADM), READ, flag, async (req, res) => {
  try {
    const { page, limit } = rules.paginate(req.query);
    res.json({
      page,
      per_page: limit,
      teachers: await svc.getTeachers(tenantIdOf(req.user), { page, limit }),
    });
  } catch (err) {
    console.error('📊 GET /analytics/teachers failed:', err.message);
    res.status(500).json({ error: 'Could not build teacher analytics' });
  }
});

// ── course completion ────────────────────────────────────────────────────────
router.get('/courses/:id/completion', auth, authorize(...STAFF), READ, flag, async (req, res) => {
  try {
    res.json(await svc.getCourseCompletion(tenantIdOf(req.user), req.params.id));
  } catch (err) {
    console.error('📊 GET /analytics/courses/:id/completion failed:', err.message);
    res.status(500).json({ error: 'Could not build course completion' });
  }
});

// ── prediction / weak areas ──────────────────────────────────────────────────
router.get('/prediction/weak-areas', auth, authorize(...STAFF), READ, flag, async (req, res) => {
  try {
    const batchId = positiveInt(req.query.batch_id, null);
    if (req.user.role === 'teacher') {
      if (!batchId || !(await canAccessBatch(req.user, batchId))) {
        return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
      }
    }
    res.json({
      rows: await svc.getWeakAreas(tenantIdOf(req.user), {
        batchId,
        limit: positiveInt(req.query.limit, 20),
      }),
    });
  } catch (err) {
    console.error('📊 GET /analytics/prediction/weak-areas failed:', err.message);
    res.status(500).json({ error: 'Could not build weak-area report' });
  }
});

// ── exports ──────────────────────────────────────────────────────────────────
async function handleExport(req, res) {
  try {
    const kind = String(req.query.kind || 'revenue');
    const fmt = String(req.params.format || req.query.format || 'csv').toLowerCase();
    if (!['csv', 'xlsx'].includes(fmt)) return res.status(400).json({ error: 'format must be csv or xlsx' });
    const data = await svc.exportDataset(kind, tenantIdOf(req.user), {
      branchId: positiveInt(req.query.branch_id, null),
      from: req.query.from || null,
      to: req.query.to || null,
    });
    if (!data) return res.status(400).json({ error: 'Unknown kind. Available: revenue, teachers, weak_areas' });
    if (fmt === 'xlsx') {
      if (!ExcelJS) return res.status(501).json({ error: 'xlsx needs the exceljs dependency (csv works)' });
      const wb = new ExcelJS.Workbook();
      const ws = wb.addWorksheet(kind);
      ws.addRow(data.columns.map((c) => c.header));
      for (const row of data.rows) ws.addRow(data.columns.map((c) => row[c.key] ?? ''));
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="analytics-${kind}.xlsx"`);
      await wb.xlsx.write(res);
      return res.end();
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="analytics-${kind}.csv"`);
    return res.send(rules.toCsv(data.columns, data.rows));
  } catch (err) {
    console.error('📊 analytics export failed:', err.message);
    if (res.headersSent) return res.end();
    return res.status(500).json({ error: 'Export failed' });
  }
}

router.get('/export.csv', auth, authorize(...ADM), requirePermission('reports', 'read'), flag, (req, res) => {
  req.params.format = 'csv';
  return handleExport(req, res);
});
router.get('/export.xlsx', auth, authorize(...ADM), requirePermission('reports', 'read'), flag, (req, res) => {
  req.params.format = 'xlsx';
  return handleExport(req, res);
});
router.get('/export', auth, authorize(...ADM), requirePermission('reports', 'read'), flag, handleExport);

// ── saved views ──────────────────────────────────────────────────────────────
router.get('/views', auth, authorize(...STAFF), READ, flag, async (req, res) => {
  try {
    res.json({ views: await svc.listViews(tenantIdOf(req.user), req.user.id) });
  } catch (err) {
    console.error('📊 GET /analytics/views failed:', err.message);
    res.status(500).json({ error: 'Could not load saved views' });
  }
});

router.post('/views', auth, authorize(...STAFF), requireManagerPermission('reports', 'write'), flag, async (req, res) => {
  try {
    const { name, kind, filters } = req.body || {};
    if (!name || !kind) return res.status(400).json({ error: 'name and kind are required' });
    res.status(201).json(await svc.createView(tenantIdOf(req.user), req.user.id, { name, kind, filters }));
  } catch (err) {
    console.error('📊 POST /analytics/views failed:', err.message);
    res.status(500).json({ error: 'Could not save the view' });
  }
});

router.get('/views/:id', auth, authorize(...STAFF), READ, flag, async (req, res) => {
  try {
    const view = await svc.getView(tenantIdOf(req.user), req.user.id, req.params.id);
    if (!view) return res.status(404).json({ error: 'Not found' });
    if (view.forbidden) return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    res.json(view);
  } catch (err) {
    console.error('📊 GET /analytics/views/:id failed:', err.message);
    res.status(500).json({ error: 'Could not load the view' });
  }
});

router.put('/views/:id', auth, authorize(...STAFF), requireManagerPermission('reports', 'write'), flag, async (req, res) => {
  try {
    const view = await svc.updateView(tenantIdOf(req.user), req.user.id, req.params.id, req.body || {});
    if (!view) return res.status(404).json({ error: 'Not found' });
    if (view.forbidden) return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    res.json(view);
  } catch (err) {
    console.error('📊 PUT /analytics/views/:id failed:', err.message);
    res.status(500).json({ error: 'Could not update the view' });
  }
});

router.delete('/views/:id', auth, authorize(...STAFF), requireManagerPermission('reports', 'write'), flag, async (req, res) => {
  try {
    const out = await svc.deleteView(tenantIdOf(req.user), req.user.id, req.params.id);
    if (!out) return res.status(404).json({ error: 'Not found' });
    if (out.forbidden) return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    res.json(out);
  } catch (err) {
    console.error('📊 DELETE /analytics/views/:id failed:', err.message);
    res.status(500).json({ error: 'Could not delete the view' });
  }
});

module.exports = router;
