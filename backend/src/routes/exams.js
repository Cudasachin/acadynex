'use strict';
/* exams.js — advanced CBT routes (flag: exams.advanced). No frontend.
 * Mount (server.js snippet only — central file is frozen, DO NOT reuse /api/assessments):
 *   app.use('/api/exams', require('./routes/exams'));
 */

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));

const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { examAutosaveLimiter } = require('../middleware/security');
const { tenantIdOf, canViewStudent, canAccessBatch } = require('../middleware/scope');
const pool = require('../config/database');
const svc = require('../services/examService');
const rules = require('../services/features/examRules');

// F-44: required modules load at require time. A broken featureFlags or
// auditLog module must fail the deploy loudly, not silently turn the flag
// check into "allow" or stop auditing exams.
const { requireFlag } = require('../services/featureFlags');
const { auditLog } = require('../services/auditLog');
const flagCheck = requireFlag('exams.advanced');

const STAFF = ['teacher', 'admin', 'sub_admin'];
const ALL = ['student', 'teacher', 'admin', 'sub_admin', 'channel_partner'];

function sendErr(res, err, fallback) {
  if (err && err.status) return res.status(err.status).json({ error: err.message });
  return res.status(500).json({ error: fallback });
}

async function assertAssessmentInScope(req, assessmentId) {
  const tid = tenantIdOf(req.user);
  const a = await pool.query('SELECT id, batch_id, tenant_id FROM assessments WHERE id = $1', [Number(assessmentId)]);
  if (!a.rows.length || Number(a.rows[0].tenant_id) !== tid) return false;
  return canAccessBatch(req.user, a.rows[0].batch_id);
}

async function assertSectionInScope(req, sectionId) {
  const tid = tenantIdOf(req.user);
  const s = await pool.query(
    `SELECT es.id, a.batch_id, es.tenant_id
       FROM exam_sections es
       JOIN assessments a ON a.id = es.assessment_id
      WHERE es.id = $1`,
    [Number(sectionId)]
  );
  if (!s.rows.length || Number(s.rows[0].tenant_id) !== tid) return false;
  return canAccessBatch(req.user, s.rows[0].batch_id);
}

/* Validate new qtypes by smoke-running the exact scoring export. Returns qtype_extra. */
function buildExtra(type, b) {
  const t = String(type || '').toLowerCase();
  if (t === 'numeric') {
    const exp = Number(b.expected);
    const tol = b.tolerance === undefined ? 0 : Number(b.tolerance);
    if (!Number.isFinite(exp)) throw Object.assign(new Error('expected (number) is required for numeric'), { status: 400 });
    if (!Number.isFinite(tol) || tol < 0) throw Object.assign(new Error('tolerance must be >= 0'), { status: 400 });
    if (rules.scoreNumeric(String(exp), exp, tol) !== 1) throw Object.assign(new Error('numeric key failed validation'), { status: 400 });
    return { type: 'numeric', expected: exp, tolerance: tol };
  }
  if (t === 'fib') {
    const acc = Array.isArray(b.accepted) ? b.accepted : [b.accepted];
    if (!acc.length || !acc.every((s) => String(s || '').trim())) throw Object.assign(new Error('accepted[] (non-empty strings) is required for fib'), { status: 400 });
    if (!rules.scoreFIB(acc[0], acc)) throw Object.assign(new Error('fib key failed validation'), { status: 400 });
    return { type: 'fib', accepted: acc.map((s) => String(s).trim()).slice(0, 20) };
  }
  if (t === 'matching') {
    const key = b.key && typeof b.key === 'object' ? b.key : null;
    if (!key || !Object.keys(key).length) throw Object.assign(new Error('key {left:right} is required for matching'), { status: 400 });
    if (rules.scoreMatching(key, key).fraction !== 1) throw Object.assign(new Error('matching key failed validation'), { status: 400 });
    return { type: 'matching', key };
  }
  if (t === 'short' || t === 'essay' || t === 'rubric') {
    return { type: t === 'rubric' ? 'rubric' : t };
  }
  throw Object.assign(new Error('type must be numeric|fib|matching|short|essay'), { status: 400 });
}

/* ── sections CRUD (paper_id = assessments.id) ── */
router.get('/sections', auth, flagCheck, authorize(...ALL), async (req, res) => {
  try {
    const paperId = Number(req.query.paper_id);
    if (!paperId) return res.status(400).json({ error: 'paper_id is required' });
    if (!(await assertAssessmentInScope(req, paperId))) return res.status(404).json({ error: 'Not found' });
    return res.json(await svc.listSections(tenantIdOf(req.user), paperId));
  } catch (err) { console.error('❌ [exams] GET /sections failed:', err.message); return sendErr(res, err, 'Failed to list sections'); }
});

router.post('/sections', auth, flagCheck, authorize(...STAFF), requireManagerPermission('assessments', 'write'), async (req, res) => {
  try {
    const paperId = Number((req.body || {}).paper_id);
    if (!paperId) return res.status(400).json({ error: 'paper_id is required' });
    if (!(await assertAssessmentInScope(req, paperId))) return res.status(404).json({ error: 'Not found' });
    return res.json(await svc.createSection(tenantIdOf(req.user), paperId, req.body || {}, req.user.id));
  } catch (err) { console.error('❌ [exams] POST /sections failed:', err.message); return sendErr(res, err, 'Failed to create section'); }
});

router.put('/sections/:id', auth, flagCheck, authorize(...STAFF), requireManagerPermission('assessments', 'write'), async (req, res) => {
  try {
    if (!(await assertSectionInScope(req, req.params.id))) return res.status(404).json({ error: 'Not found' });
    const row = await svc.updateSection(tenantIdOf(req.user), req.params.id, req.body || {}, req.user.id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    return res.json(row);
  } catch (err) { console.error('❌ [exams] PUT /sections/:id failed:', err.message); return sendErr(res, err, 'Failed to update section'); }
});

router.delete('/sections/:id', auth, flagCheck, authorize(...STAFF), requireManagerPermission('assessments', 'write'), async (req, res) => {
  try {
    if (!(await assertSectionInScope(req, req.params.id))) return res.status(404).json({ error: 'Not found' });
    const ok = await svc.deleteSection(tenantIdOf(req.user), req.params.id, req.user.id);
    if (!ok) return res.status(404).json({ error: 'Not found' });
    return res.json({ deleted: true });
  } catch (err) { console.error('❌ [exams] DELETE /sections/:id failed:', err.message); return sendErr(res, err, 'Failed to delete section'); }
});

/* ── questions: new types + rubric attach ── */
router.post('/questions', auth, flagCheck, authorize(...STAFF), requireManagerPermission('assessments', 'write'), async (req, res) => {
  try {
    const b = req.body || {};
    const assessmentId = Number(b.assessment_id);
    const text = String(b.question_text || '').trim();
    if (!assessmentId) return res.status(400).json({ error: 'assessment_id is required' });
    if (!text) return res.status(400).json({ error: 'question_text is required' });
    if (!(await assertAssessmentInScope(req, assessmentId))) return res.status(404).json({ error: 'Not found' });
    const extra = buildExtra(b.type, b);
    const tid = tenantIdOf(req.user);
    let rubricId = b.rubric_id === undefined || b.rubric_id === null ? null : Number(b.rubric_id);
    if (rubricId) {
      const rub = await pool.query('SELECT criteria FROM grading_rubrics WHERE id = $1 AND tenant_id = $2', [rubricId, tid]);
      if (!rub.rows.length) return res.status(400).json({ error: 'rubric not found' });
      rules.rubricTotal(rub.rows[0].criteria, {}); // shape check via exact export
    } else rubricId = null;
    // answer_type stays single + dummy options: 009 CHECKs forbid new answer_types.
    const r = await pool.query(
      `INSERT INTO assessment_questions (tenant_id, assessment_id, section_id, question_text, options, correct_options, answer_type, marks, negative_marks, status, rubric_id, qtype_extra, created_by)
       VALUES ($1,$2,$3,$4,'[{"text":"A"},{"text":"B"}]'::jsonb,'[]'::jsonb,'single',$5,$6,'published',$7,$8::jsonb,$9) RETURNING *`,
      [tid, assessmentId, b.section_id ? Number(b.section_id) : null, text.slice(0, 5000),
       b.marks === undefined ? 1 : Number(b.marks), b.negative_marks === undefined ? 0 : Number(b.negative_marks),
       rubricId, JSON.stringify(extra), req.user.id]);
    try { await auditLog({ tenantId: tid, actorId: req.user.id, action: 'exam.question_created', entity: 'assessment_question', entityId: r.rows[0].id, meta: { type: extra.type } }); } catch (e) { console.warn('⚠️ [exams] audit failed:', e.message); }
    return res.json(r.rows[0]);
  } catch (err) { console.error('❌ [exams] POST /questions failed:', err.message); return sendErr(res, err, 'Failed to create question'); }
});

router.post('/questions/:id/rubric', auth, flagCheck, authorize(...STAFF), requireManagerPermission('assessments', 'write'), async (req, res) => {
  try {
    const rubricId = Number((req.body || {}).rubric_id);
    if (!rubricId) return res.status(400).json({ error: 'rubric_id is required' });
    const tid = tenantIdOf(req.user);
    const qRow = await pool.query(
      `SELECT aq.id, aq.assessment_id FROM assessment_questions aq WHERE aq.id = $1 AND aq.tenant_id = $2`,
      [Number(req.params.id), tid]
    );
    if (!qRow.rows.length || (qRow.rows[0].assessment_id && !(await assertAssessmentInScope(req, qRow.rows[0].assessment_id)))) {
      return res.status(404).json({ error: 'Not found' });
    }
    const rub = await pool.query('SELECT id FROM grading_rubrics WHERE id = $1 AND tenant_id = $2', [rubricId, tid]);
    if (!rub.rows.length) return res.status(400).json({ error: 'rubric not found' });
    const r = await pool.query(
      `UPDATE assessment_questions SET rubric_id = $1, updated_at = NOW() WHERE id = $2 AND tenant_id = $3 RETURNING *`,
      [rubricId, Number(req.params.id), tid]);
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    return res.json(r.rows[0]);
  } catch (err) { console.error('❌ [exams] POST /questions/:id/rubric failed:', err.message); return sendErr(res, err, 'Failed to attach rubric'); }
});

/* ── attempts: server timers, autosave, grade ── */
router.post('/attempts/start', auth, flagCheck, authorize(...ALL), async (req, res) => {
  try {
    const assessmentId = Number((req.body || {}).assessment_id);
    if (!assessmentId) return res.status(400).json({ error: 'assessment_id is required' });
    if (!(await assertAssessmentInScope(req, assessmentId))) return res.status(404).json({ error: 'Not found' });
    let studentId = Number(req.user.id);
    const q = (req.body || {}).student_id;
    if (q && String(q) !== String(req.user.id)) {
      if (req.user.role === 'student') return res.status(403).json({ error: 'Access denied' });
      if (!(await canViewStudent(req.user, q))) return res.status(404).json({ error: 'Not found' });
      studentId = Number(q);
    }
    return res.json(await svc.startExamAttempt(tenantIdOf(req.user), assessmentId, studentId));
  } catch (err) { console.error('❌ [exams] POST /attempts/start failed:', err.message); return sendErr(res, err, 'Failed to start attempt'); }
});

router.post('/attempts/:id/autosave', auth, flagCheck, authorize(...ALL), examAutosaveLimiter, async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const prior = await pool.query(
      `SELECT ar.question_id, ar.selected_options, ar.answered_at
         FROM attempt_responses ar
         JOIN assessment_attempts at ON at.id = ar.attempt_id
        WHERE ar.attempt_id = $1 AND at.student_id = $2 AND at.tenant_id = $3`,
      [Number(req.params.id), req.user.id, tid]
    );
    const existingMap = {};
    for (const r of prior.rows) {
      existingMap[String(r.question_id)] = {
        answer: r.selected_options,
        updated_at: r.answered_at ? new Date(r.answered_at).getTime() : 0,
      };
    }
    const merged = rules.autosaveMerge(existingMap, (req.body || {}).answers || {});
    return res.json(await svc.saveExamAutosave(tid, req.params.id, req.user.id, merged));
  } catch (err) { console.error('❌ [exams] POST /attempts/:id/autosave failed:', err.message); return sendErr(res, err, 'Failed to autosave'); }
});

router.post('/attempts/:id/grade', auth, flagCheck, authorize(...STAFF), requireManagerPermission('assessments', 'write'), async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const att = await pool.query('SELECT assessment_id FROM assessment_attempts WHERE id = $1 AND tenant_id = $2', [Number(req.params.id), tid]);
    if (!att.rows.length || !(await assertAssessmentInScope(req, att.rows[0].assessment_id))) {
      return res.status(404).json({ error: 'Not found' });
    }
    return res.json(await svc.gradeExamAttempt(tid, req.params.id, { manualRubric: (req.body || {}).manualRubric, actorId: req.user.id }));
  } catch (err) { console.error('❌ [exams] POST /attempts/:id/grade failed:', err.message); return sendErr(res, err, 'Failed to grade attempt'); }
});

/* ── simulator presets → attempt scaffold ── */
router.get('/presets', auth, flagCheck, authorize(...ALL), async (req, res) => {
  try {
    return res.json(await svc.listSimulatorPresets(tenantIdOf(req.user)));
  } catch (err) { console.error('❌ [exams] GET /presets failed:', err.message); return sendErr(res, err, 'Failed to list presets'); }
});

router.get('/presets/:family/attempt', auth, flagCheck, authorize(...ALL), async (req, res) => {
  try {
    const preset = await svc.getSimulatorPreset(tenantIdOf(req.user), req.params.family);
    if (!preset) return res.status(404).json({ error: 'Not found' });
    const cfg = preset.config && typeof preset.config === 'object' ? preset.config : {};
    const sections = Array.isArray(cfg.sections) ? cfg.sections : [];
    const now = Date.now(); // UTC ms; server is the clock
    const totalMs = Math.max(1, Number(cfg.total_min || 60)) * 60 * 1000;
    return res.json({ preset, scaffold: { family: preset.exam_family, sections, total_min: Number(cfg.total_min || 60), server_now_ms: now, deadline_ms: now + totalMs, integrity: cfg.integrity !== false } });
  } catch (err) { console.error('❌ [exams] GET /presets/:family/attempt failed:', err.message); return sendErr(res, err, 'Failed to build scaffold'); }
});

module.exports = router;
