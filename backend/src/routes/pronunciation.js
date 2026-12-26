/**
 * pronunciation.js — PRONUNCIATION routes (flag: learn.voice).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/pronunciation', require('./routes/pronunciation'));
 *
 * POST /attempt   score one attempt {prompt, audio_path}; audio is a stored
 *                 reference only (upload lives elsewhere). Scores via the
 *                 deterministic STUB until Azure Speech SDK is wired.
 * GET  /mine      my attempts (?student_id= for staff, ?limit=)
 */

'use strict';

const express = require('express');
const router = express.Router();

const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf, canViewStudent } = require('../middleware/scope');
const svc = require('../services/progressService');

let flagCheck = (req, res, next) => next();
try {
  flagCheck = require('../services/featureFlags').requireFlag('learn.voice');
} catch (_) { /* fail open */ }

const ROLES = ['student', 'teacher', 'admin', 'sub_admin', 'channel_partner'];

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

router.post('/attempt', auth, flagCheck, authorize(...ROLES), requireManagerPermission('courses', 'write'), async (req, res) => {
  try {
    const { studentId } = await resolveStudent(req, res);
    if (!studentId) return;
    const out = await svc.recordAttempt({
      tenantId: tenantIdOf(req.user),
      studentId,
      prompt: (req.body || {}).prompt,
      audioPath: (req.body || {}).audio_path,
      actorId: req.user.id,
    });
    return res.status(201).json(out);
  } catch (err) {
    console.error('❌ [pron] POST /attempt failed:', err.message);
    return sendError(res, err, 'Failed to record pronunciation attempt');
  }
});

router.get('/mine', auth, flagCheck, authorize(...ROLES), requireManagerPermission('courses', 'read'), async (req, res) => {
  try {
    const { studentId } = await resolveStudent(req, res);
    if (!studentId) return;
    return res.json(await svc.listAttempts({ tenantId: tenantIdOf(req.user), studentId, limit: req.query.limit }));
  } catch (err) {
    console.error('❌ [pron] GET /mine failed:', err.message);
    return res.status(500).json({ error: 'Failed to load pronunciation attempts' });
  }
});

module.exports = router;
