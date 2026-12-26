/**
 * community.js — COMMUNITY routes (flag: learn.community).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/community', require('./routes/community'));
 *
 * Threads + messages + reactions + attachments on batch_chat_messages
 * (EXTENDED, not forked — the chat-prune cron keeps reaping the same table).
 * Batch access via scope.js canAccessBatch; writes are members-only.
 */

'use strict';

const express = require('express');
const router = express.Router();

const { numericIdParam, parseId } = require('../utils/params');
router.param('id', numericIdParam('id'));

const { auth, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf, sameTenant, canAccessBatch } = require('../middleware/scope');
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

async function guardBatch(req, res) {
  const batchId = parseId(req.query.batch_id ?? req.body?.batch_id);
  if (!batchId) {
    res.status(400).json({ error: 'batch_id is required' });
    return null;
  }
  if (!(await canAccessBatch(req.user, batchId))) {
    res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    return null;
  }
  return batchId;
}

// ── threads ──────────────────────────────────────────────────────────────────

router.get('/threads', auth, flagCheck, async (req, res) => {
  try {
    const batchId = await guardBatch(req, res);
    if (!batchId) return;
    return res.json(await svc.listThreads(batchId, req.query.limit));
  } catch (err) {
    console.error('❌ [community] GET /threads failed:', err.message);
    return sendErr(res, err, 'Failed to load threads');
  }
});

router.get('/threads/:id', auth, flagCheck, async (req, res) => {
  try {
    const thread = await svc.getThread(req.params.id);
    if (!thread) return res.status(404).json({ error: 'Not found' });
    if (!sameTenant(req.user, { tenant_id: await svc.batchTenantId(thread.root.batch_id) })) {
      return res.status(404).json({ error: 'Not found' });
    }
    if (!(await canAccessBatch(req.user, thread.root.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    return res.json(thread);
  } catch (err) {
    console.error('❌ [community] GET /threads/:id failed:', err.message);
    return sendErr(res, err, 'Failed to load thread');
  }
});

router.post('/threads', auth, flagCheck, async (req, res) => {
  try {
    const batchId = await guardBatch(req, res);
    if (!batchId) return;
    const row = await svc.postMessage({
      tenantId: tenantIdOf(req.user),
      batchId,
      userId: req.user.id,
      message: req.body?.message,
      threadId: req.body?.thread_id ?? null,
    });
    return res.status(201).json(row);
  } catch (err) {
    console.error('❌ [community] POST /threads failed:', err.message);
    return sendErr(res, err, 'Failed to post message');
  }
});

// ── messages ─────────────────────────────────────────────────────────────────

router.get('/messages', auth, flagCheck, async (req, res) => {
  try {
    const batchId = await guardBatch(req, res);
    if (!batchId) return;
    return res.json(await svc.listMessages(batchId, { threadId: req.query.thread_id ?? null, limit: req.query.limit }));
  } catch (err) {
    console.error('❌ [community] GET /messages failed:', err.message);
    return sendErr(res, err, 'Failed to load messages');
  }
});

// ── reactions + attachments ──────────────────────────────────────────────────

router.post('/messages/:id/reactions', auth, flagCheck, async (req, res) => {
  try {
    const thread = await svc.getThread(req.params.id);
    if (!thread) return res.status(404).json({ error: 'Not found' });
    if (!(await canAccessBatch(req.user, thread.root.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    const row = await svc.toggleMessageReaction(req.params.id, req.user.id, req.body?.emoji);
    return res.json(row);
  } catch (err) {
    console.error('❌ [community] POST /messages/:id/reactions failed:', err.message);
    return sendErr(res, err, 'Failed to toggle reaction');
  }
});

router.post('/messages/:id/attachments', auth, flagCheck, async (req, res) => {
  try {
    const thread = await svc.getThread(req.params.id);
    if (!thread) return res.status(404).json({ error: 'Not found' });
    if (!(await canAccessBatch(req.user, thread.root.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    const row = await svc.attachToMessage(req.params.id, req.body?.stored_names, req.user);
    return res.status(201).json(row);
  } catch (err) {
    console.error('❌ [community] POST /messages/:id/attachments failed:', err.message);
    return sendErr(res, err, 'Failed to attach files');
  }
});

// Staff prune of a single message (soft delete path stays in batchChat).
router.delete('/messages/:id', auth, flagCheck, requireManagerPermission('community', 'write'), async (req, res) => {
  try {
    const thread = await svc.getThread(req.params.id);
    if (!thread) return res.status(404).json({ error: 'Not found' });
    const r = String(req.user?.role || '').toLowerCase();
    const own = String(thread.root.user_id) === String(req.user.id);
    if (!own && r !== 'admin' && r !== 'sub_admin' && r !== 'teacher') {
      return res.status(403).json({ error: 'Only the author or staff may delete this message' });
    }
    if (!(await canAccessBatch(req.user, thread.root.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    const pool = require('../config/database');
    await pool.query('UPDATE batch_chat_messages SET is_deleted = true WHERE id = $1', [Number(req.params.id)]);
    console.log(`🗑️ [community] chat #${req.params.id} soft-deleted by ${req.user.id}`);
    return res.json({ ok: true, id: Number(req.params.id) });
  } catch (err) {
    console.error('❌ [community] DELETE /messages/:id failed:', err.message);
    return sendErr(res, err, 'Failed to delete message');
  }
});

module.exports = router;
