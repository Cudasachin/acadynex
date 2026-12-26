/**
 * corporateBranches.js — BRANCH OPS routes (flag: branch.multi).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/corporate/branches', require('./routes/corporateBranches'));
 * (At integration the team may instead merge these handlers into the frozen
 * legacy routes/branches.js mounted at /api/branches — this file exists as a
 * NEW file precisely so that merge never silently overwrites it.)
 *
 * Branch CRUD + switch-context + transfer request/decide (approval flow).
 * The legacy MD dashboard + immediate transfer stay in branchController.
 */

'use strict';

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));

const { auth, authorize, requirePermission, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf } = require('../middleware/scope');
const corp = require('../services/corporateService');

// Flag: featureFlags contract first, fail-open last (missing row = enabled).
let flagCheck = (req, res, next) => next();
try {
  flagCheck = require('../services/featureFlags').requireFlag('branch.multi');
} catch (_) { /* fail open */ }

const STAFF = ['admin', 'sub_admin', 'teacher', 'channel_partner'];
const ADMINS = ['admin', 'sub_admin'];

function sendError(res, err, fallback) {
  if (err && err.status === 404) return res.status(404).json({ error: err.message });
  if (err && err.status === 400) return res.status(400).json({ error: err.message });
  if (err instanceof RangeError) return res.status(400).json({ error: err.message });
  return res.status(500).json({ error: fallback });
}

// NOTE: static paths (/transfers, /switch-context) are registered BEFORE the
// GET /:id param route — Express matches in order, and /:id would otherwise
// swallow /transfers and 404 via numericIdParam.

// ── transfers: request (pending) → decide (approved/rejected) ────────────────

router.get('/transfers', auth, flagCheck, authorize(...ADMINS), requirePermission('corporate', 'read'), async (req, res) => {
  try {
    return res.json(await corp.listTransfers(tenantIdOf(req.user), { status: req.query.status || null }));
  } catch (err) {
    console.error('❌ [branch] GET /transfers failed:', err.message);
    return res.status(500).json({ error: 'Failed to load transfers' });
  }
});

router.post('/transfers/request', auth, flagCheck, authorize(...ADMINS), requirePermission('corporate', 'write'), async (req, res) => {
  try {
    return res.status(201).json(await corp.requestTransfer({
      tenantId: tenantIdOf(req.user),
      studentId: req.body?.student_id,
      fromBranchId: req.body?.from_branch_id ?? null,
      toBranchId: req.body?.to_branch_id,
      actorId: req.user.id,
      reason: req.body?.reason || null,
    }));
  } catch (err) {
    console.error('❌ [branch] POST /transfers/request failed:', err.message);
    return sendError(res, err, 'Failed to request transfer');
  }
});

router.patch('/transfers/:id/decide', auth, flagCheck, authorize(...ADMINS), requirePermission('corporate', 'write'), async (req, res) => {
  try {
    return res.json(await corp.decideTransfer({
      tenantId: tenantIdOf(req.user),
      transferId: req.params.id,
      decision: req.body?.decision,
      actorId: req.user.id,
    }));
  } catch (err) {
    console.error('❌ [branch] PATCH /transfers/:id/decide failed:', err.message);
    return sendError(res, err, 'Failed to decide transfer');
  }
});

// ── switch-context ───────────────────────────────────────────────────────────

router.post('/switch-context', auth, flagCheck, authorize(...STAFF), async (req, res) => {
  try {
    if (!req.body?.branch_id) return res.status(400).json({ error: 'branch_id is required' });
    return res.json(await corp.switchBranchContext({
      tenantId: tenantIdOf(req.user),
      userId: req.user.id,
      branchId: req.body.branch_id,
    }));
  } catch (err) {
    console.error('❌ [branch] POST /switch-context failed:', err.message);
    return sendError(res, err, 'Failed to switch branch');
  }
});

// ── CRUD ─────────────────────────────────────────────────────────────────────

router.get('/', auth, flagCheck, authorize(...STAFF), requireManagerPermission('corporate', 'read'), async (req, res) => {
  try {
    return res.json(await corp.listBranches(tenantIdOf(req.user)));
  } catch (err) {
    console.error('❌ [branch] GET / failed:', err.message);
    return res.status(500).json({ error: 'Failed to load branches' });
  }
});

router.post('/', auth, flagCheck, authorize(...ADMINS), requirePermission('corporate', 'write'), async (req, res) => {
  try {
    return res.status(201).json(await corp.createBranch(tenantIdOf(req.user), req.body || {}, req.user.id));
  } catch (err) {
    console.error('❌ [branch] POST / failed:', err.message);
    return sendError(res, err, 'Failed to create branch');
  }
});

router.get('/:id', auth, flagCheck, authorize(...STAFF), requireManagerPermission('corporate', 'read'), async (req, res) => {
  try {
    const branch = await corp.getBranch(tenantIdOf(req.user), req.params.id);
    if (!branch) return res.status(404).json({ error: 'Branch not found' });
    return res.json(branch);
  } catch (err) {
    console.error('❌ [branch] GET /:id failed:', err.message);
    return res.status(500).json({ error: 'Failed to load branch' });
  }
});

router.put('/:id', auth, flagCheck, authorize(...ADMINS), requirePermission('corporate', 'write'), async (req, res) => {
  try {
    return res.json(await corp.updateBranch(tenantIdOf(req.user), req.params.id, req.body || {}, req.user.id));
  } catch (err) {
    console.error('❌ [branch] PUT /:id failed:', err.message);
    return sendError(res, err, 'Failed to update branch');
  }
});

module.exports = router;
