'use strict';
/* proctoring.js — consent + integrity feed (flag: exams.advanced). No frontend.
 * Mount (server.js snippet only — central file is frozen):
 *   app.use('/api/proctoring', require('./routes/proctoring'));
 */

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));
router.param('assessmentId', numericIdParam('assessmentId'));

const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf, canViewStudent, canAccessBatch } = require('../middleware/scope');
const pool = require('../config/database');
const svc = require('../services/examService');
const rules = require('../services/features/examRules');

let flagCheck = (req, res, next) => next();
try { flagCheck = require('../services/featureFlags').requireFlag('exams.advanced'); } catch (_) { /* fail open */ }

const STAFF = ['teacher', 'admin', 'sub_admin'];
const ALL = ['student', 'teacher', 'admin', 'sub_admin', 'channel_partner'];

function sendErr(res, err, fallback) {
  if (err && err.status) return res.status(err.status).json({ error: err.message });
  return res.status(500).json({ error: fallback });
}

/* Student consent receipt (065_proctor_consent). */
router.post('/consent', auth, flagCheck, authorize(...ALL), async (req, res) => {
  try {
    const b = req.body || {};
    const assessmentId = Number(b.assessment_id);
    if (!assessmentId) return res.status(400).json({ error: 'assessment_id is required' });
    if (typeof b.consented !== 'boolean') return res.status(400).json({ error: 'consented (boolean) is required' });
    const tid = tenantIdOf(req.user);
    const r = await pool.query(
      `INSERT INTO proctor_consents (tenant_id, student_id, assessment_id, consented, at)
       VALUES ($1,$2,$3,$4,NOW())
       ON CONFLICT (student_id, assessment_id) DO UPDATE SET consented = EXCLUDED.consented, at = NOW()
       RETURNING *`,
      [tid, Number(req.user.id), assessmentId, b.consented]);
    console.log('✅ [proctoring] consent saved:', r.rows[0].id);
    return res.json(r.rows[0]);
  } catch (err) { console.error('❌ [proctoring] POST /consent failed:', err.message); return sendErr(res, err, 'Failed to save consent'); }
});

/* Consent receipts lookup (read side of POST /consent above). Students see only
 * their own receipts; staff see a paper's receipts after the same batch-scope
 * check the integrity report uses. There was previously no read endpoint, so
 * the Proctor page could record receipts but never show them. */
router.get('/consents', auth, flagCheck, authorize(...ALL), async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const raw = req.query.assessment_id;
    const aid = raw === undefined || raw === '' ? null : Number(raw);
    if (raw !== undefined && raw !== '' && !aid) return res.status(400).json({ error: 'assessment_id must be a valid id' });

    if (req.user.role === 'student') {
      const params = [tid, Number(req.user.id)];
      let where = 'c.tenant_id = $1 AND c.student_id = $2';
      if (aid) { params.push(aid); where += ` AND c.assessment_id = $${params.length}`; }
      const r = await pool.query(
        `SELECT c.*, u.name AS student_name FROM proctor_consents c
          LEFT JOIN users u ON u.id = c.student_id
         WHERE ${where} ORDER BY c.at DESC LIMIT 200`, params);
      return res.json(r.rows);
    }

    // Staff: an assessment scope is required — no unbounded cross-paper dump.
    if (!aid) return res.status(400).json({ error: 'assessment_id is required' });
    const a = await pool.query('SELECT id, batch_id, tenant_id FROM assessments WHERE id = $1', [aid]);
    if (!a.rows.length || Number(a.rows[0].tenant_id) !== tid) return res.status(404).json({ error: 'Not found' });
    if (!(await canAccessBatch(req.user, a.rows[0].batch_id))) return res.status(404).json({ error: 'Not found' });
    const r = await pool.query(
      `SELECT c.*, u.name AS student_name, u.roll_number FROM proctor_consents c
         LEFT JOIN users u ON u.id = c.student_id
        WHERE c.tenant_id = $1 AND c.assessment_id = $2 ORDER BY c.at DESC LIMIT 500`,
      [tid, aid]);
    return res.json(r.rows);
  } catch (err) { console.error('❌ [proctoring] GET /consents failed:', err.message); return sendErr(res, err, 'Failed to load consents'); }
});

/* Proctor event ingest → assessment_integrity_events via examService. */
router.post('/events', auth, flagCheck, authorize(...ALL), async (req, res) => {
  try {
    const b = req.body || {};
    let studentId = Number(req.user.id);
    if (b.student_id && String(b.student_id) !== String(req.user.id)) {
      if (req.user.role === 'student') return res.status(403).json({ error: 'Access denied' });
      if (!(await canViewStudent(req.user, b.student_id))) return res.status(404).json({ error: 'Not found' });
      studentId = Number(b.student_id);
    }
    if (!Number(b.assessment_id) || !Number(b.attempt_id)) return res.status(400).json({ error: 'assessment_id and attempt_id are required' });
    const row = await svc.ingestProctorEvent(tenantIdOf(req.user), { ...b, student_id: studentId });
    return res.json(row);
  } catch (err) { console.error('❌ [proctoring] POST /events failed:', err.message); return sendErr(res, err, 'Failed to ingest event'); }
});

/* Teacher live dashboard feed for one paper (batch-scoped). */
router.get('/live/:assessmentId', auth, flagCheck, authorize(...STAFF), requireManagerPermission('assessments', 'read'), async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const aid = Number(req.params.assessmentId);
    const a = await pool.query('SELECT id, batch_id, tenant_id FROM assessments WHERE id = $1', [aid]);
    if (!a.rows.length || Number(a.rows[0].tenant_id) !== tid) return res.status(404).json({ error: 'Not found' });
    if (!(await canAccessBatch(req.user, a.rows[0].batch_id))) return res.status(404).json({ error: 'Not found' });
    const rows = await svc.getProctorFeed(tid, aid, {
      limit: req.query.limit, since: req.query.since, attempt_id: req.query.attempt_id,
    });
    return res.json(rows);
  } catch (err) { console.error('❌ [proctoring] GET /live/:assessmentId failed:', err.message); return sendErr(res, err, 'Failed to load feed'); }
});

/* Per-attempt flag summary via exact flagScore export. */
router.get('/attempt/:id/flags', auth, flagCheck, authorize(...ALL), async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const a = await pool.query('SELECT id, student_id, assessment_id FROM assessment_attempts WHERE id = $1 AND tenant_id = $2', [Number(req.params.id), tid]);
    if (!a.rows.length) return res.status(404).json({ error: 'Not found' });
    if (req.user.role === 'student' && String(a.rows[0].student_id) !== String(req.user.id)) {
      return res.status(403).json({ error: 'Access denied' });
    }
    if (req.user.role !== 'student' && !(await canViewStudent(req.user, a.rows[0].student_id)) && !['admin', 'sub_admin'].includes(req.user.role)) {
      return res.status(404).json({ error: 'Not found' });
    }
    const ev = await pool.query(
      `SELECT event_type, detail, occurred_at FROM assessment_integrity_events WHERE attempt_id = $1 AND tenant_id = $2 ORDER BY occurred_at DESC LIMIT 500`,
      [Number(req.params.id), tid]);
    return res.json({ attempt_id: Number(req.params.id), ...rules.flagScore(ev.rows) });
  } catch (err) { console.error('❌ [proctoring] GET /attempt/:id/flags failed:', err.message); return sendErr(res, err, 'Failed to load flags'); }
});

module.exports = router;
