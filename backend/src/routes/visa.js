/**
 * visa.js — VISA TRACKING routes (flag: visa.tracking).
 *
 * Mount (server.js — snippet only, central file is frozen):
 *   app.use('/api/visa', require('./routes/visa'));
 *
 * Cases CRUD + ordered milestone advance + document submit/verify.
 * Tenancy pins visa_cases.tenant_id; milestones/documents scope through
 * their parent case (061 keeps them join-scoped so both 050/061 shapes work).
 * Pure rules live in services/features/alumniVisaRules.js (no DB there).
 */

'use strict';

const express = require('express');
const router = express.Router();

const { numericIdParam, parseId } = require('../utils/params');
router.param('id', numericIdParam('id'));
router.param('milestoneId', numericIdParam('milestoneId'));
router.param('docId', numericIdParam('docId'));

const pool = require('../config/database');
const { auth, authorize } = require('../middleware/auth');
const { tenantIdOf, sameTenant } = require('../middleware/scope');
const {
  sortMilestones, milestoneProgress, canAdvanceMilestone,
  canTransitionDoc, canVerifyDoc,
} = require('../services/features/alumniVisaRules');

// Flag: featureFlags contract first, fail-open last (missing row = enabled).
let flagCheck = (req, res, next) => next();
try {
  flagCheck = require('../services/featureFlags').requireFlag('visa.tracking');
} catch (_) { /* fail open */ }

// Audit: billing-slice auditLog first, silent last. Best-effort, never throws.
let _audit = null;
try {
  _audit = require('../services/auditLog').auditLog;
} catch (_) { _audit = null; }
function logAudit(fields) {
  if (!_audit) return;
  Promise.resolve(_audit(fields)).catch((e) => console.warn('⚠️ [visa] audit failed:', e.message));
}

const STAFF = ['admin', 'sub_admin', 'teacher', 'channel_partner'];
const CASE_STATUSES = ['open', 'in_progress', 'submitted', 'approved', 'rejected', 'cancelled'];

function isStaff(user) {
  return STAFF.includes(String(user?.role || '').toLowerCase());
}

/** Load a case with tenant scoping; sends 404 and returns null on miss. */
async function loadCase(req, res, id) {
  const r = await pool.query('SELECT * FROM visa_cases WHERE id = $1 LIMIT 1', [id]);
  if (!r.rows.length || !sameTenant(req.user, r.rows[0])) {
    res.status(404).json({ error: 'Not found' });
    return null;
  }
  const c = r.rows[0];
  if (!isStaff(req.user) && String(c.student_id) !== String(req.user.id)) {
    res.status(403).json({ error: 'Access denied' });
    return null;
  }
  return c;
}

// ── cases ──────────────────────────────────────────────────────────────────

router.get('/cases', auth, flagCheck, async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const params = [tid];
    let where = 'c.tenant_id = $1';
    if (isStaff(req.user)) {
      const sid = parseId(req.query.student_id);
      if (sid) { params.push(sid); where += ` AND c.student_id = $${params.length}`; }
      const cid = parseId(req.query.counselor_id);
      if (cid) { params.push(cid); where += ` AND c.counselor_id = $${params.length}`; }
      if (req.query.mine === 'true') { params.push(req.user.id); where += ` AND c.counselor_id = $${params.length}`; }
    } else {
      params.push(req.user.id);
      where += ` AND c.student_id = $${params.length}`;
    }
    if (req.query.status) { params.push(String(req.query.status)); where += ` AND c.status = $${params.length}`; }
    const r = await pool.query(
      `SELECT c.*, s.name AS student_name, o.name AS counselor_name
         FROM visa_cases c
         LEFT JOIN users s ON s.id = c.student_id
         LEFT JOIN users o ON o.id = c.counselor_id
        WHERE ${where} ORDER BY c.id DESC LIMIT 100`,
      params
    );
    return res.json(r.rows);
  } catch (err) {
    console.error('❌ [visa] GET /cases failed:', err.message);
    return res.status(500).json({ error: 'Failed to load visa cases' });
  }
});

router.post('/cases', auth, flagCheck, authorize(...STAFF), async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const studentId = parseId(req.body?.student_id);
    if (!studentId) return res.status(400).json({ error: 'student_id is required' });
    const s = await pool.query('SELECT id, tenant_id FROM users WHERE id = $1 LIMIT 1', [studentId]);
    if (!s.rows.length || !sameTenant(req.user, s.rows[0])) {
      return res.status(404).json({ error: 'Student not found' });
    }
    const counselorId = parseId(req.body?.counselor_id);
    const r = await pool.query(
      `INSERT INTO visa_cases (tenant_id, student_id, counselor_id, country, visa_type, status)
       VALUES ($1, $2, $3, $4, $5, 'open') RETURNING *`,
      [
        tid, studentId, counselorId || null,
        (req.body?.country || '').toString().slice(0, 100) || null,
        (req.body?.visa_type || '').toString().slice(0, 100) || null,
      ]
    );
    logAudit({ tenantId: tid, actorId: req.user.id, action: 'visa.case.create', entity: 'visa_case', entityId: r.rows[0].id, meta: { student_id: studentId } });
    console.log(`🛂 [visa] case #${r.rows[0].id} opened for student ${studentId} by ${req.user.id}`);
    return res.status(201).json(r.rows[0]);
  } catch (err) {
    console.error('❌ [visa] POST /cases failed:', err.message);
    return res.status(500).json({ error: 'Failed to open visa case' });
  }
});

router.get('/cases/:id', auth, flagCheck, async (req, res) => {
  try {
    const c = await loadCase(req, res, req.params.id);
    if (!c) return;
    const ms = await pool.query('SELECT * FROM visa_milestones WHERE case_id = $1 ORDER BY sort, id', [c.id]);
    const docs = await pool.query('SELECT * FROM visa_documents WHERE case_id = $1 ORDER BY id', [c.id]);
    const progress = milestoneProgress(ms.rows);
    return res.json({ ...c, milestones: sortMilestones(ms.rows), documents: docs.rows, progress: { total: progress.total, done: progress.done, pct: progress.pct, next_id: progress.next?.id || null } });
  } catch (err) {
    console.error('❌ [visa] GET /cases/:id failed:', err.message);
    return res.status(500).json({ error: 'Failed to load visa case' });
  }
});

router.patch('/cases/:id', auth, flagCheck, authorize(...STAFF), async (req, res) => {
  try {
    const c = await loadCase(req, res, req.params.id);
    if (!c) return;
    const status = req.body?.status !== undefined ? String(req.body.status) : c.status;
    if (!CASE_STATUSES.includes(status)) {
      return res.status(400).json({ error: `status must be one of: ${CASE_STATUSES.join(', ')}` });
    }
    const u = await pool.query(
      `UPDATE visa_cases SET status = $1, country = $2, visa_type = $3, counselor_id = $4 WHERE id = $5 RETURNING *`,
      [
        status,
        req.body?.country !== undefined ? (req.body.country || '').toString().slice(0, 100) || null : c.country,
        req.body?.visa_type !== undefined ? (req.body.visa_type || '').toString().slice(0, 100) || null : c.visa_type,
        req.body?.counselor_id !== undefined ? parseId(req.body.counselor_id) : c.counselor_id,
        c.id,
      ]
    );
    logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'visa.case.update', entity: 'visa_case', entityId: c.id, meta: { from: c.status, to: status } });
    console.log(`🛂 [visa] case #${c.id} → ${status} by ${req.user.id}`);
    return res.json(u.rows[0]);
  } catch (err) {
    console.error('❌ [visa] PATCH /cases/:id failed:', err.message);
    return res.status(500).json({ error: 'Failed to update visa case' });
  }
});

// ── milestones (advance strictly in order) ─────────────────────────────────

router.post('/cases/:id/milestones', auth, flagCheck, authorize(...STAFF), async (req, res) => {
  try {
    const c = await loadCase(req, res, req.params.id);
    if (!c) return;
    const title = (req.body?.title || '').toString().trim().slice(0, 300);
    if (!title) return res.status(400).json({ error: 'title is required' });
    const sort = Number.isInteger(req.body?.sort) ? req.body.sort : 0;
    const r = await pool.query(
      'INSERT INTO visa_milestones (case_id, title, due_at, sort) VALUES ($1, $2, $3, $4) RETURNING *',
      [c.id, title, req.body?.due_at ? new Date(req.body.due_at) : null, sort]
    );
    console.log(`📌 [visa] milestone #${r.rows[0].id} added to case #${c.id} by ${req.user.id}`);
    return res.status(201).json(r.rows[0]);
  } catch (err) {
    console.error('❌ [visa] POST /cases/:id/milestones failed:', err.message);
    return res.status(500).json({ error: 'Failed to add milestone' });
  }
});

router.patch('/cases/:id/milestones/:milestoneId', auth, flagCheck, authorize(...STAFF), async (req, res) => {
  try {
    const c = await loadCase(req, res, req.params.id);
    if (!c) return;
    const all = await pool.query('SELECT * FROM visa_milestones WHERE case_id = $1', [c.id]);
    const complete = req.body?.completed !== false;
    if (!canAdvanceMilestone(all.rows, req.params.milestoneId, complete)) {
      const p = milestoneProgress(all.rows);
      return res.status(400).json({
        error: complete
          ? `Milestones complete in order — next up is #${p.next?.id || '—'}`
          : 'Only the most recently completed milestone may be reopened',
      });
    }
    const u = await pool.query(
      'UPDATE visa_milestones SET completed_at = $1 WHERE id = $2 AND case_id = $3 RETURNING *',
      [complete ? new Date() : null, req.params.milestoneId, c.id]
    );
    if (!u.rows.length) return res.status(404).json({ error: 'Not found' });
    const after = await pool.query('SELECT * FROM visa_milestones WHERE case_id = $1', [c.id]);
    const p = milestoneProgress(after.rows);
    logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: complete ? 'visa.milestone.complete' : 'visa.milestone.reopen', entity: 'visa_milestone', entityId: u.rows[0].id, meta: { case_id: c.id, pct: p.pct } });
    console.log(`✅ [visa] milestone #${u.rows[0].id} (case #${c.id}) ${complete ? 'completed' : 'reopened'} by ${req.user.id} — ${p.pct}%`);
    return res.json({ milestone: u.rows[0], progress: { total: p.total, done: p.done, pct: p.pct, next_id: p.next?.id || null } });
  } catch (err) {
    console.error('❌ [visa] PATCH milestone failed:', err.message);
    return res.status(500).json({ error: 'Failed to advance milestone' });
  }
});

// ── documents (submit / verify) ────────────────────────────────────────────

router.post('/cases/:id/documents', auth, flagCheck, async (req, res) => {
  try {
    const c = await loadCase(req, res, req.params.id);
    if (!c) return;
    const filePath = (req.body?.file_path || '').toString().trim().slice(0, 1000);
    if (!filePath) return res.status(400).json({ error: 'file_path is required' });
    const milestoneId = parseId(req.body?.milestone_id);
    if (milestoneId) {
      const m = await pool.query('SELECT id FROM visa_milestones WHERE id = $1 AND case_id = $2 LIMIT 1', [milestoneId, c.id]);
      if (!m.rows.length) return res.status(400).json({ error: 'milestone_id does not belong to this case' });
    }
    const r = await pool.query(
      'INSERT INTO visa_documents (case_id, milestone_id, file_path, status) VALUES ($1, $2, $3, $4) RETURNING *',
      [c.id, milestoneId || null, filePath, 'pending']
    );
    console.log(`📄 [visa] doc #${r.rows[0].id} submitted to case #${c.id} by ${req.user.id}`);
    return res.status(201).json(r.rows[0]);
  } catch (err) {
    console.error('❌ [visa] POST document failed:', err.message);
    return res.status(500).json({ error: 'Failed to submit document' });
  }
});

router.patch('/cases/:id/documents/:docId', auth, flagCheck, async (req, res) => {
  try {
    const c = await loadCase(req, res, req.params.id);
    if (!c) return;
    const d = await pool.query('SELECT * FROM visa_documents WHERE id = $1 AND case_id = $2 LIMIT 1', [req.params.docId, c.id]);
    if (!d.rows.length) return res.status(404).json({ error: 'Not found' });
    const to = String(req.body?.action || '');
    if (!canTransitionDoc(d.rows[0].status, to)) {
      return res.status(400).json({ error: `Cannot move document from ${d.rows[0].status} to ${to || '(none)'}` });
    }
    // Staff verify; the owning student may only resubmit a rejected doc.
    if (!canVerifyDoc(req.user, d.rows[0], to)
        || (!isStaff(req.user) && String(c.student_id) !== String(req.user.id))) {
      return res.status(403).json({ error: 'Only staff may verify documents' });
    }
    if (!isStaff(req.user) && to !== 'pending') {
      return res.status(403).json({ error: 'Only staff may verify documents' });
    }
    const u = await pool.query(
      'UPDATE visa_documents SET status = $1, verified_by = $2, verified_at = $3 WHERE id = $4 RETURNING *',
      [to, to === 'pending' ? null : req.user.id, to === 'pending' ? null : new Date(), d.rows[0].id]
    );
    logAudit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: `visa.doc.${to}`, entity: 'visa_document', entityId: u.rows[0].id, meta: { case_id: c.id, from: d.rows[0].status } });
    console.log(`🔍 [visa] doc #${u.rows[0].id} (case #${c.id}) → ${to} by ${req.user.id}`);
    return res.json(u.rows[0]);
  } catch (err) {
    console.error('❌ [visa] PATCH document failed:', err.message);
    return res.status(500).json({ error: 'Failed to verify document' });
  }
});

module.exports = router;
