/**
 * doubtSessions.js — LIVE DOUBT SESSIONS routes (flag: learn.community).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/doubt-sessions', require('./routes/doubtSessions'));
 *
 * NOTE: routes/doubts.js + /api/doubts already exist (batch Q&A board), so
 * this slice ships as a NEW file under /api/doubt-sessions instead of
 * overwriting them. Schedule + list + recording handoff; auto_record is
 * persisted for the recordings worker (see socialService.handoffAutoRecord).
 */

'use strict';

const express = require('express');
const router = express.Router();

const { numericIdParam, parseId } = require('../utils/params');
router.param('id', numericIdParam('id'));

const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf, canAccessBatch } = require('../middleware/scope');
const svc = require('../services/socialService');

// Flag: featureFlags contract first, fail-open last (missing row = enabled).
let flagCheck = (req, res, next) => next();
try {
  flagCheck = require('../services/featureFlags').requireFlag('learn.community');
} catch (_) { /* fail open */ }

function sendErr(res, err, fallback) {
  if (err && err.status) return res.status(err.status).json({ error: err.message });
  return res.status(500).json({ error: fallback });
}

router.get('/', auth, flagCheck, async (req, res) => {
  try {
    const batchId = req.query.batch_id ? parseId(req.query.batch_id) : null;
    if (req.query.batch_id && !batchId) return res.status(400).json({ error: 'batch_id must be numeric' });
    if (batchId && !(await canAccessBatch(req.user, batchId))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    return res.json(await svc.listDoubtSessions(tenantIdOf(req.user), { batchId }));
  } catch (err) {
    console.error('❌ [doubt-sessions] GET / failed:', err.message);
    return sendErr(res, err, 'Failed to load doubt sessions');
  }
});

router.get('/:id', auth, flagCheck, async (req, res) => {
  try {
    const s = await svc.getDoubtSession(tenantIdOf(req.user), req.params.id);
    if (!s) return res.status(404).json({ error: 'Not found' });
    if (s.batch_id && !(await canAccessBatch(req.user, s.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    return res.json(s);
  } catch (err) {
    console.error('❌ [doubt-sessions] GET /:id failed:', err.message);
    return sendErr(res, err, 'Failed to load doubt session');
  }
});

router.post(
  '/',
  auth, flagCheck,
  authorize('teacher', 'admin', 'sub_admin'),
  requireManagerPermission('doubts', 'write'),
  async (req, res) => {
    try {
      const batchId = req.body?.batch_id ? parseId(req.body.batch_id) : null;
      if (req.body?.batch_id && !batchId) return res.status(400).json({ error: 'batch_id must be numeric' });
      if (batchId && !(await canAccessBatch(req.user, batchId))) {
        return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
      }
      const row = await svc.scheduleDoubtSession({
        tenantId: tenantIdOf(req.user),
        batchId,
        teacherId: req.body?.teacher_id ? parseId(req.body.teacher_id) : req.user.id,
        topic: req.body?.topic,
        startsAt: req.body?.starts_at,
        autoRecord: req.body?.auto_record,
      });
      return res.status(201).json(row);
    } catch (err) {
      console.error('❌ [doubt-sessions] POST / failed:', err.message);
      return sendErr(res, err, 'Failed to schedule doubt session');
    }
  }
);

router.patch(
  '/:id/recording',
  auth, flagCheck,
  authorize('teacher', 'admin', 'sub_admin'),
  requireManagerPermission('doubts', 'write'),
  async (req, res) => {
    try {
      const tid = tenantIdOf(req.user);
      const s = await svc.getDoubtSession(tid, req.params.id);
      if (!s) return res.status(404).json({ error: 'Not found' });
      if (s.batch_id && !(await canAccessBatch(req.user, s.batch_id))) {
        return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
      }
      const row = await svc.setDoubtRecording(req.params.id, req.body?.recording_url, tid);
      return res.json(row);
    } catch (err) {
      console.error('❌ [doubt-sessions] PATCH /:id/recording failed:', err.message);
      return sendErr(res, err, 'Failed to set recording');
    }
  }
);

module.exports = router;
