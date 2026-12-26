'use strict';
/* examService.js — EXAMS DB orchestration (tenant-scoped). No routes. Reuses
   assessments / assessment_questions / assessment_attempts / attempt_responses /
   assessment_integrity_events. Money n/a. */

const pool = require('../config/database');
const rules = require('./features/examRules');

let auditLog = async (a) => console.log('📝 audit (noop):', a && a.action);
try { auditLog = require('./auditLog').auditLog; } catch { /* fallback log */ }

const tid = (v) => Number(v) || 1;
const clean = (v, max = 500) => {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s ? s.slice(0, max) : null;
};
async function audit(fields) {
  try { await auditLog(fields); } catch (err) { console.warn('⚠️ [exams] audit failed:', err.message); }
}

/* ── sections CRUD (exam_sections; paper_id = assessments.id) ── */
async function listSections(tenantId, paperId, db = pool) {
  const r = await db.query(
    `SELECT * FROM exam_sections WHERE tenant_id = $1 AND paper_id = $2 ORDER BY order_index, id`,
    [tid(tenantId), Number(paperId)]);
  return r.rows;
}
async function createSection(tenantId, paperId, body = {}, actorId = null, db = pool) {
  if (!clean(body.name, 200)) throw Object.assign(new Error('name is required'), { status: 400 });
  const r = await db.query(
    `INSERT INTO exam_sections (tenant_id, paper_id, name, time_limit_sec, marks, cutoff, instructions, order_index)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
    [tid(tenantId), Number(paperId), clean(body.name, 200),
     body.time_limit_sec === undefined ? null : Number(body.time_limit_sec),
     body.marks === undefined ? null : Number(body.marks),
     body.cutoff === undefined ? null : Number(body.cutoff),
     clean(body.instructions, 5000), Number(body.order_index) || 0]);
  await audit({ tenantId: tid(tenantId), actorId, action: 'exam.section_created', entity: 'exam_section', entityId: r.rows[0].id, meta: { paper_id: Number(paperId) } });
  return r.rows[0];
}
async function updateSection(tenantId, sectionId, body = {}, actorId = null, db = pool) {
  const sets = [];
  const params = [];
  const put = (col, val) => { params.push(val); sets.push(`${col} = $${params.length}`); };
  if (body.name !== undefined) put('name', clean(body.name, 200));
  for (const c of ['time_limit_sec', 'marks', 'cutoff', 'order_index']) {
    if (body[c] !== undefined) put(c, body[c] === null ? null : Number(body[c]));
  }
  if (body.instructions !== undefined) put('instructions', clean(body.instructions, 5000));
  if (!sets.length) return null;
  params.push(Number(sectionId), tid(tenantId));
  const r = await db.query(
    `UPDATE exam_sections SET ${sets.join(', ')} WHERE id = $${params.length - 1} AND tenant_id = $${params.length} RETURNING *`, params);
  if (r.rows[0]) await audit({ tenantId: tid(tenantId), actorId, action: 'exam.section_updated', entity: 'exam_section', entityId: r.rows[0].id, meta: null });
  return r.rows[0] || null;
}
async function deleteSection(tenantId, sectionId, actorId = null, db = pool) {
  const r = await db.query(`DELETE FROM exam_sections WHERE id = $1 AND tenant_id = $2 RETURNING id`, [Number(sectionId), tid(tenantId)]);
  if (r.rows[0]) await audit({ tenantId: tid(tenantId), actorId, action: 'exam.section_deleted', entity: 'exam_section', entityId: Number(sectionId), meta: null });
  return r.rowCount > 0;
}

/* ── attempt start w/ section timers (server-authoritative) ── */
async function startExamAttempt(tenantId, assessmentId, studentId, opts = {}, db = pool) {
  const a = await db.query(`SELECT * FROM assessments WHERE id = $1 AND tenant_id = $2`, [Number(assessmentId), tid(tenantId)]);
  if (!a.rows.length) throw Object.assign(new Error('Assessment not found'), { status: 404 });
  const paper = a.rows[0];
  const sections = await listSections(tenantId, paper.id, db);
  const totalSec = sections.length && sections.some((s) => s.time_limit_sec)
    ? sections.reduce((n, s) => n + (Number(s.time_limit_sec) || 0), 0)
    : Number(paper.duration_minutes || 60) * 60;
  const serverNow = Date.now();
  const deadline = new Date(Math.min(serverNow + totalSec * 1000, new Date(paper.ends_at).getTime() || (serverNow + totalSec * 1000)));
  const prior = await db.query(
    `SELECT COALESCE(MAX(attempt_number),0)::int AS m FROM assessment_attempts WHERE assessment_id = $1 AND student_id = $2 AND tenant_id = $3`,
    [paper.id, Number(studentId), tid(tenantId)]);
  const q = await db.query(
    `SELECT id FROM assessment_questions WHERE assessment_id = $1 AND tenant_id = $2 AND status = 'published' ORDER BY COALESCE(sort_order, id), id`,
    [paper.id, tid(tenantId)]);
  const r = await db.query(
    `INSERT INTO assessment_attempts (assessment_id, student_id, tenant_id, attempt_number, question_order, deadline_at, status)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,'in_progress') RETURNING *`,
    [paper.id, Number(studentId), tid(tenantId), prior.rows[0].m + 1, JSON.stringify(q.rows.map((x) => x.id)), deadline.toISOString()]);
  let cursor = serverNow;
  const timers = sections.map((s) => {
    const ms = (Number(s.time_limit_sec) || 0) * 1000;
    const t = { section_id: s.id, name: s.name, starts_at_ms: cursor, ends_at_ms: ms ? cursor + ms : null };
    if (ms) cursor += ms;
    return t;
  });
  return { attempt: r.rows[0], sections, section_timers: timers, server_now_ms: serverNow };
}

/* ── autosave (server keeps the clock; newest-wins merge is in examRules) ── */
async function saveExamAutosave(tenantId, attemptId, studentId, answers = {}, db = pool) {
  const a = await db.query(
    `SELECT * FROM assessment_attempts WHERE id = $1 AND student_id = $2 AND tenant_id = $3`, [Number(attemptId), Number(studentId), tid(tenantId)]);
  if (!a.rows.length) throw Object.assign(new Error('Attempt not found'), { status: 404 });
  const attempt = a.rows[0];
  if (attempt.status !== 'in_progress') throw Object.assign(new Error('Attempt already submitted'), { status: 409 });
  const left = rules.serverTimer(new Date(attempt.deadline_at).getTime() - Date.now(), Date.now(), Date.now());
  if (left.expired) throw Object.assign(new Error('Time limit exceeded'), { status: 409, expired: true });
  const order = Array.isArray(attempt.question_order) ? attempt.question_order.map(Number) : [];
  let saved = 0;
  for (const [qidRaw, val] of Object.entries(answers || {})) {
    const qid = Number(qidRaw);
    if (!order.includes(qid)) continue;
    const payload = val && typeof val === 'object' && 'answer' in val ? val.answer : val;
    const secs = val && typeof val === 'object' ? Math.max(0, Number(val.time_spent_seconds) || 0) : 0;
    await db.query(
      `INSERT INTO attempt_responses (attempt_id, question_id, tenant_id, selected_options, time_spent_seconds, answered_at)
       VALUES ($1,$2,$3,$4::jsonb,$5,NOW())
       ON CONFLICT (attempt_id, question_id) DO UPDATE SET selected_options = EXCLUDED.selected_options, time_spent_seconds = EXCLUDED.time_spent_seconds, answered_at = NOW()`,
      [attempt.id, qid, tid(tenantId), JSON.stringify(Array.isArray(payload) ? payload : { value: payload === undefined ? null : payload }), secs]);
    saved += 1;
  }
  return { saved, attempt_id: attempt.id };
}

/* ── grade (auto types via examRules + rubric manual entry) ── */
async function gradeExamAttempt(tenantId, attemptId, opts = {}, db = pool) {
  const manual = opts.manualRubric && typeof opts.manualRubric === 'object' ? opts.manualRubric : {};
  const a = await db.query(`SELECT * FROM assessment_attempts WHERE id = $1 AND tenant_id = $2`, [Number(attemptId), tid(tenantId)]);
  if (!a.rows.length) throw Object.assign(new Error('Attempt not found'), { status: 404 });
  const attempt = a.rows[0];
  const order = Array.isArray(attempt.question_order) ? attempt.question_order.map(Number) : [];
  const qs = await db.query(`SELECT * FROM assessment_questions WHERE id = ANY($1::int[]) AND tenant_id = $2`, [order.length ? order : [0], tid(tenantId)]);
  const byId = new Map(qs.rows.map((x) => [Number(x.id), x]));
  const rs = await db.query(`SELECT * FROM attempt_responses WHERE attempt_id = $1`, [attempt.id]);
  const ansByQ = new Map(rs.rows.map((x) => [Number(x.question_id), x.selected_options]));
  let score = 0;
  let max = 0;
  let correct = 0;
  let wrong = 0;
  let unanswered = 0;
  const perQuestion = [];
  for (const qid of order) {
    const q = byId.get(qid);
    if (!q) continue;
    const qMarks = Number(q.marks) || 0;
    max += qMarks;
    const raw = ansByQ.get(qid);
    const given = raw && typeof raw === 'object' && !Array.isArray(raw) && 'value' in raw ? raw.value : raw;
    const extra = q.qtype_extra && typeof q.qtype_extra === 'object' ? q.qtype_extra : {};
    const kind = String(extra.type || q.answer_type || 'single');
    let frac = null;
    if (given === undefined || given === null || given === '' || (Array.isArray(given) && !given.length)) {
      unanswered += 1;
    } else if (kind === 'numeric') {
      frac = rules.scoreNumeric(given, extra.expected !== undefined ? extra.expected : (q.correct_options && q.correct_options[0]), extra.tolerance || 0);
      if (frac === null) unanswered += 1;
    } else if (kind === 'fib' || kind === 'written_fib') {
      frac = rules.scoreFIB(given, extra.accepted || q.correct_options || []) ? 1 : 0;
    } else if (kind === 'matching') {
      frac = rules.scoreMatching(given, extra.key || {}).fraction;
    } else if (kind === 'rubric' || q.rubric_id) {
      const rub = await db.query(`SELECT criteria FROM grading_rubrics WHERE id = $1 AND tenant_id = $2`, [q.rubric_id, tid(tenantId)]);
      const t = rules.rubricTotal(rub.rows[0] ? rub.rows[0].criteria : [], manual[qid] || manual[String(qid)] || {});
      frac = t.max > 0 ? t.total / t.max : null;
      if (frac === null) unanswered += 1;
    } else {
      const key = Array.isArray(q.correct_options) ? q.correct_options.map(Number) : [];
      const sel = Array.isArray(given) ? [...new Set(given.map(Number))] : [];
      const same = sel.length === key.length && sel.every((v) => key.includes(v));
      frac = same ? 1 : 0;
    }
    let marks = 0;
    let isCorrect = false;
    if (frac !== null) {
      marks = Math.round(frac * qMarks * 100) / 100;
      if (frac <= 0) { marks = -(Number(q.negative_marks) || 0); wrong += 1; }
      else { correct += 1; isCorrect = frac >= 1; }
      score += marks;
    }
    await db.query(`UPDATE attempt_responses SET is_correct = $1, marks_awarded = $2 WHERE attempt_id = $3 AND question_id = $4`,
      [isCorrect, marks.toFixed(2), attempt.id, qid]);
    perQuestion.push({ question_id: qid, section_id: q.section_id || null, fraction: frac, marks });
  }
  const secs = Math.max(0, Math.round((Date.now() - new Date(attempt.started_at).getTime()) / 1000));
  await db.query(
    `UPDATE assessment_attempts SET status = 'submitted', submitted_at = NOW(), raw_score = $1, max_score = $2, correct_count = $3, wrong_count = $4, unanswered_count = $5, time_spent_seconds = $6 WHERE id = $7`,
    [score.toFixed(2), max.toFixed(2), correct, wrong, unanswered, secs, attempt.id]);
  await audit({ tenantId: tid(tenantId), actorId: opts.actorId || null, action: 'exam.graded', entity: 'assessment_attempt', entityId: attempt.id, meta: { score, max } });
  return { attempt_id: attempt.id, score, max, correct, wrong, unanswered, per_question: perQuestion };
}

/* ── proctor ingest (reuse assessment_integrity_events) + live feed ── */
const PROCTOR_MAP = { tab_switch: 'tab_hidden', webcam_missing: 'window_blur', webcam_snapshot_flag: 'window_blur', webcam_no_face: 'window_blur', multiple_faces: 'window_blur' };
async function ingestProctorEvent(tenantId, body = {}, db = pool) {
  const rawType = String(body.event_type || '');
  const eventType = PROCTOR_MAP[rawType] || rawType;
  const allowed = new Set(['tab_hidden', 'tab_visible', 'window_blur', 'window_focus', 'fullscreen_enter', 'fullscreen_exit', 'copy', 'paste', 'offline', 'online']);
  if (!allowed.has(eventType)) throw Object.assign(new Error('Invalid event_type'), { status: 400 });
  const detail = Object.assign({}, body.detail && typeof body.detail === 'object' ? body.detail : {});
  if (PROCTOR_MAP[rawType]) detail.original_type = rawType;
  const r = await db.query(
    `INSERT INTO assessment_integrity_events (tenant_id, assessment_id, attempt_id, student_id, event_type, detail)
     VALUES ($1,$2,$3,$4,$5,$6::jsonb) RETURNING *`,
    [tid(tenantId), Number(body.assessment_id), Number(body.attempt_id), Number(body.student_id), eventType, JSON.stringify(detail).slice(0, 5000)]);
  return r.rows[0];
}
async function getProctorFeed(tenantId, assessmentId, opts = {}, db = pool) {
  const limit = Math.min(200, Math.max(1, Number(opts.limit) || 50));
  const params = [tid(tenantId), Number(assessmentId)];
  let where = 'e.tenant_id = $1 AND e.assessment_id = $2';
  if (opts.since) { params.push(opts.since); where += ` AND e.occurred_at > $${params.length}`; }
  if (opts.attempt_id) { params.push(Number(opts.attempt_id)); where += ` AND e.attempt_id = $${params.length}`; }
  params.push(limit);
  const r = await db.query(
    `SELECT e.*, u.name AS student_name FROM assessment_integrity_events e
     LEFT JOIN users u ON u.id = e.student_id
     WHERE ${where} ORDER BY e.occurred_at DESC LIMIT $${params.length}`, params);
  return r.rows;
}

/* ── simulator presets ── */
async function listSimulatorPresets(tenantId, db = pool) {
  const r = await db.query(`SELECT * FROM exam_simulator_presets WHERE tenant_id IN ($1, 1) ORDER BY exam_family`, [tid(tenantId)]);
  return r.rows;
}
async function getSimulatorPreset(tenantId, examFamily, db = pool) {
  const r = await db.query(
    `SELECT * FROM exam_simulator_presets WHERE exam_family = $1 AND tenant_id IN ($2, 1) ORDER BY CASE WHEN tenant_id = $2 THEN 0 ELSE 1 END LIMIT 1`,
    [String(examFamily), tid(tenantId)]);
  return r.rows[0] || null;
}

module.exports = {
  listSections, createSection, updateSection, deleteSection,
  startExamAttempt, saveExamAutosave, gradeExamAttempt,
  ingestProctorEvent, getProctorFeed, listSimulatorPresets, getSimulatorPreset,
};
