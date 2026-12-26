/**
 * importers.js — MIGRATION-TOOLS routes (flag: tools.importers).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/importers', require('./routes/importers'));
 *
 * Profiles, upload-parse, dry-run, commit, rollback for
 * Outschool/Skool/Teachmint rosters. SQL in services/importService.js.
 */

'use strict';

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));

const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf } = require('../middleware/scope');
const svc = require('../services/importService');
const rules = require('../services/features/importRules');

let flagCheck = (req, res, next) => next();
try { flagCheck = require('../services/featureFlags').requireFlag('tools.importers'); } catch (_) { /* fail open */ }

let _audit = null;
try { _audit = require('../services/auditLog').auditLog; } catch (_) { _audit = null; }

const staffWrite = [auth, flagCheck, authorize('admin', 'sub_admin', 'teacher'), requireManagerPermission('users', 'write')];
const adminOnly = [auth, flagCheck, authorize('admin', 'sub_admin'), requireManagerPermission('users', 'write')];

router.get('/profiles', auth, flagCheck, async (req, res) => {
  try {
    return res.json({ profiles: rules.listProfiles() });
  } catch (err) {
    console.error('❌ [importers] profiles:', err.message);
    return res.status(500).json({ error: 'Could not load profiles' });
  }
});

// Parse + validate only (no DB write). Body: { source, text } or { source, rows }.
router.post('/parse', ...staffWrite, async (req, res) => {
  try {
    const out = svc.parseUpload({ source: req.body?.source, text: req.body?.text, rows: req.body?.rows, mapping: req.body?.mapping });
    return res.json({ source: out.profile.source, report: out.report });
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    console.error('❌ [importers] parse:', err.message);
    return res.status(500).json({ error: 'Could not parse upload' });
  }
});

router.post('/dry-run', ...staffWrite, async (req, res) => {
  try {
    const out = await svc.dryRun(tenantIdOf(req.user), {
      source: req.body?.source, text: req.body?.text, rows: req.body?.rows,
      mapping: req.body?.mapping, createdBy: req.user.id,
    });
    return res.status(201).json({ run: out.run, report: out.report });
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    console.error('❌ [importers] dry-run:', err.message);
    return res.status(500).json({ error: 'Could not dry-run import' });
  }
});

router.get('/', ...adminOnly, async (req, res) => {
  try {
    return res.json({ runs: await svc.listRuns(tenantIdOf(req.user), req.query.limit) });
  } catch (err) {
    console.error('❌ [importers] list:', err.message);
    return res.status(500).json({ error: 'Could not list import runs' });
  }
});

router.get('/:id', ...adminOnly, async (req, res) => {
  try {
    const run = await svc.getRun(tenantIdOf(req.user), req.params.id);
    if (!run) return res.status(404).json({ error: 'Import run not found' });
    return res.json({ run });
  } catch (err) {
    console.error('❌ [importers] get:', err.message);
    return res.status(500).json({ error: 'Could not load import run' });
  }
});

router.post('/:id/commit', ...adminOnly, async (req, res) => {
  try {
    return res.json(await svc.commit(tenantIdOf(req.user), req.params.id, req.user.id));
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    console.error('❌ [importers] commit:', err.message);
    return res.status(500).json({ error: 'Could not commit import' });
  }
});

router.post('/:id/rollback', ...adminOnly, async (req, res) => {
  try {
    return res.json(await svc.rollbackRun(tenantIdOf(req.user), req.params.id, req.user.id));
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    console.error('❌ [importers] rollback:', err.message);
    return res.status(500).json({ error: 'Could not roll back import' });
  }
});

module.exports = router;
