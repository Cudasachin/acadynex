/**
 * smartboard.js — SMART-BOARD stub (flag: mobile.push).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/smartboard', require('./routes/smartboard'));
 *
 * TEACHMINT-X FEASIBILITY (assessed 2026-11-10, no public API verified):
 *   No public Teachmint X / smart-board API could be verified at slice time,
 *   so there is deliberately NO direct integration here. The contract this
 *   stub defines is the two things a board needs WITHOUT an API:
 *     (1) GET /roster.csv — batch roster an operator sideloads onto the board;
 *     (2) session-link display — the board (or a paired browser) opens a normal
 *         class URL, no vendor SDK required.
 *   If Teachmint publishes an API later, the seam is this router + a persisted
 *   devices table (follow-up in docs/mobile-readiness.md).
 *
 * POST /devices/register   STUB: pairing code + poll URL (NOT persisted)
 * GET  /devices/:id/link   STUB: session-link display contract (?class_id=)
 * GET  /roster.csv         REAL: tenant-scoped batch roster CSV (?batch_id=)
 */

'use strict';

const crypto = require('crypto');
const express = require('express');
const router = express.Router();

const pool = require('../config/database');
const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { assertSameTenant, canAccessBatch } = require('../middleware/scope');
const { numericIdParam } = require('../utils/params');

router.param('id', numericIdParam('id'));

let flagCheck = (req, res, next) => next();
try {
  flagCheck = require('../services/featureFlags').requireFlag('mobile.push');
} catch (_) { /* fail open */ }

const STAFF = ['teacher', 'admin', 'sub_admin'];
const ROLES = ['student', 'teacher', 'admin', 'sub_admin', 'channel_partner'];

router.post('/devices/register', auth, flagCheck, authorize(...STAFF), async (req, res) => {
  try {
    const body = req.body || {};
    // Stub id: numeric so it round-trips through /devices/:id/link. Nothing is
    // persisted — any numeric id returns the same contract shape.
    const id = Number(String(Date.now()).slice(-6));
    const pairingCode = crypto.randomBytes(3).toString('hex').toUpperCase();
    console.log(`📺 [smartboard] stub device registered: ${body.name || 'unnamed'} (id ${id})`);
    return res.status(201).json({
      device: {
        id,
        name: body.name || null,
        classroom: body.classroom || null,
        pairing_code: pairingCode,
        poll_url: `/api/smartboard/devices/${id}/link`,
        poll_interval_sec: 15,
      },
      note: 'Stub — device is NOT persisted. Persist via a devices table when a vendor API exists.',
    });
  } catch (err) {
    console.error('❌ [smartboard] POST /devices/register failed:', err.message);
    return res.status(500).json({ error: 'Failed to register smart-board device' });
  }
});

router.get('/devices/:id/link', auth, flagCheck, authorize(...ROLES), async (req, res) => {
  try {
    const classId = req.query.class_id === undefined ? null : Number(req.query.class_id);
    if (req.query.class_id !== undefined && !Number.isInteger(classId)) {
      return res.status(400).json({ error: 'class_id must be an integer' });
    }
    return res.json({
      device_id: Number(req.params.id),
      session_link: classId ? `/dashboard/classes?id=${classId}` : null,
      class_id: classId,
      poll_interval_sec: 15,
      note: classId
        ? 'Display contract: open session_link on the board browser.'
        : 'Stub — pass ?class_id= to bind a live class.',
    });
  } catch (err) {
    console.error('❌ [smartboard] GET /devices/:id/link failed:', err.message);
    return res.status(500).json({ error: 'Failed to load session link' });
  }
});

function csvCell(v) {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

router.get('/roster.csv', auth, flagCheck, authorize(...STAFF), requireManagerPermission('courses', 'read'), async (req, res) => {
  try {
    const batchId = Number(req.query.batch_id);
    if (!Number.isInteger(batchId)) return res.status(400).json({ error: 'batch_id is required' });
    const b = await pool.query('SELECT id, tenant_id, name FROM batches WHERE id = $1', [batchId]);
    const gate = assertSameTenant(req, b.rows[0]);
    if (!gate.ok) return res.status(gate.status).json({ error: gate.error });
    if (!(await canAccessBatch(req.user, batchId))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    const s = await pool.query(
      `SELECT u.id, u.name, u.email
         FROM batch_students bs JOIN users u ON u.id = bs.student_id
        WHERE bs.batch_id = $1 AND bs.status = 'active' ORDER BY u.name, u.id`,
      [batchId]
    );
    const lines = ['student_id,name,email', ...s.rows.map((r) => [r.id, csvCell(r.name), csvCell(r.email)].join(','))];
    console.log(`📺 [smartboard] roster.csv for batch ${batchId}: ${s.rows.length} student(s)`);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="batch-${batchId}-roster.csv"`);
    return res.send(lines.join('\n'));
  } catch (err) {
    console.error('❌ [smartboard] GET /roster.csv failed:', err.message);
    return res.status(500).json({ error: 'Failed to export roster' });
  }
});

module.exports = router;
