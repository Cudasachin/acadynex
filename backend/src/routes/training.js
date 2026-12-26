/**
 * training.js — TEACHER-TRAINING routes (no flag; staff-only surface).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/training', require('./routes/training'));
 *
 * GET  /modules             all modules (+ linked H5P title, + my status)
 * POST /modules             create module {title, body?, h5p_content_id?, sort?}
 * GET  /mine                my training status (?teacher_id= admin override)
 * POST /modules/:id/assign  assign to teacher {teacher_id}
 * POST /modules/:id/complete record score {teacher_id?, score}
 */

'use strict';

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));

const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf, isPrivileged } = require('../middleware/scope');
const svc = require('../services/progressService');

const STAFF = ['teacher', 'admin', 'sub_admin'];

// Self by default; admins may act for another teacher via ?teacher_id= /
// body.teacher_id (no batch-membership model exists for teachers).
function resolveTeacher(req, res) {
  const q = req.query.teacher_id || (req.body || {}).teacher_id;
  if (q && String(q) !== String(req.user.id)) {
    if (!isPrivileged(req.user)) {
      res.status(403).json({ error: 'Access denied' });
      return {};
    }
    return { teacherId: Number(q) };
  }
  return { teacherId: Number(req.user.id) };
}

function sendError(res, err, fallback) {
  if (err && err.status === 404) return res.status(404).json({ error: err.message });
  if (err && err.status === 400) return res.status(400).json({ error: err.message });
  return res.status(500).json({ error: fallback });
}

router.get('/modules', auth, authorize(...STAFF), requireManagerPermission('courses', 'read'), async (req, res) => {
  try {
    return res.json(await svc.myTraining({ tenantId: tenantIdOf(req.user), teacherId: req.user.id }));
  } catch (err) {
    console.error('❌ [training] GET /modules failed:', err.message);
    return res.status(500).json({ error: 'Failed to load training modules' });
  }
});

router.post('/modules', auth, authorize(...STAFF), requireManagerPermission('courses', 'write'), async (req, res) => {
  try {
    const b = req.body || {};
    const out = await svc.createTrainingModule({
      tenantId: tenantIdOf(req.user), title: b.title, body: b.body,
      h5pContentId: b.h5p_content_id, sort: b.sort, actorId: req.user.id,
    });
    return res.status(201).json(out);
  } catch (err) {
    console.error('❌ [training] POST /modules failed:', err.message);
    return sendError(res, err, 'Failed to create training module');
  }
});

router.get('/mine', auth, authorize(...STAFF), requireManagerPermission('courses', 'read'), async (req, res) => {
  try {
    const { teacherId } = resolveTeacher(req, res);
    if (!teacherId) return;
    return res.json(await svc.myTraining({ tenantId: tenantIdOf(req.user), teacherId }));
  } catch (err) {
    console.error('❌ [training] GET /mine failed:', err.message);
    return res.status(500).json({ error: 'Failed to load my training' });
  }
});

router.post('/modules/:id/assign', auth, authorize('admin', 'sub_admin'), requireManagerPermission('courses', 'write'), async (req, res) => {
  try {
    const teacherId = Number((req.body || {}).teacher_id);
    if (!teacherId) return res.status(400).json({ error: 'teacher_id is required' });
    return res.json(await svc.assignTraining({
      tenantId: tenantIdOf(req.user), moduleId: req.params.id, teacherId, actorId: req.user.id,
    }));
  } catch (err) {
    console.error('❌ [training] POST /modules/:id/assign failed:', err.message);
    return sendError(res, err, 'Failed to assign training');
  }
});

router.post('/modules/:id/complete', auth, authorize(...STAFF), requireManagerPermission('courses', 'write'), async (req, res) => {
  try {
    const { teacherId } = resolveTeacher(req, res);
    if (!teacherId) return;
    return res.json(await svc.completeTraining({
      tenantId: tenantIdOf(req.user), moduleId: req.params.id,
      teacherId, score: (req.body || {}).score, actorId: req.user.id,
    }));
  } catch (err) {
    console.error('❌ [training] POST /modules/:id/complete failed:', err.message);
    return sendError(res, err, 'Failed to complete training');
  }
});

module.exports = router;
