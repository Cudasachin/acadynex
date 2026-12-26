/**
 * progress.js — PROGRESS-PATH routes (flag: learn.gamify).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/progress', require('./routes/progress'));
 *
 * GET  /path                      CEFR level path for one student+course
 * POST /milestones/:id/complete   mark a milestone done for a student
 */

'use strict';

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));

const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf, canViewStudent } = require('../middleware/scope');
const svc = require('../services/progressService');

let flagCheck = (req, res, next) => next();
try {
  flagCheck = require('../services/featureFlags').requireFlag('learn.gamify');
} catch (_) { /* fail open */ }

const ROLES = ['student', 'teacher', 'admin', 'sub_admin', 'channel_partner'];

// Self by default; staff may pass ?student_id= / body.student_id for a student
// in scope (students only ever see themselves).
async function resolveStudent(req, res) {
  const q = req.query.student_id || (req.body || {}).student_id;
  if (q && String(q) !== String(req.user.id)) {
    if (req.user.role === 'student') {
      res.status(403).json({ error: 'Access denied' });
      return {};
    }
    if (!(await canViewStudent(req.user, q))) {
      res.status(404).json({ error: 'Not found' });
      return {};
    }
    return { studentId: Number(q) };
  }
  return { studentId: Number(req.user.id) };
}

function sendError(res, err, fallback) {
  if (err && err.status === 404) return res.status(404).json({ error: err.message });
  if (err && err.status === 400) return res.status(400).json({ error: err.message });
  return res.status(500).json({ error: fallback });
}

router.get('/path', auth, flagCheck, authorize(...ROLES), requireManagerPermission('courses', 'read'), async (req, res) => {
  try {
    const courseId = Number(req.query.course_id);
    if (!courseId) return res.status(400).json({ error: 'course_id is required' });
    const { studentId } = await resolveStudent(req, res);
    if (!studentId) return;
    return res.json(await svc.buildPath({ tenantId: tenantIdOf(req.user), studentId, courseId }));
  } catch (err) {
    console.error('❌ [progress] GET /path failed:', err.message);
    return sendError(res, err, 'Failed to load learning path');
  }
});

router.post('/milestones/:id/complete', auth, flagCheck, authorize(...ROLES), requireManagerPermission('courses', 'write'), async (req, res) => {
  try {
    const { studentId } = await resolveStudent(req, res);
    if (!studentId) return;
    return res.json(await svc.completeMilestone({
      tenantId: tenantIdOf(req.user), studentId, milestoneId: req.params.id, actorId: req.user.id,
    }));
  } catch (err) {
    console.error('❌ [progress] POST /milestones/:id/complete failed:', err.message);
    return sendError(res, err, 'Failed to complete milestone');
  }
});

module.exports = router;
