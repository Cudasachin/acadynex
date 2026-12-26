/**
 * progressService.js — PROGRESS-PATH + PRONUNCIATION + TEACHER-TRAINING.
 *
 * Path: per-student CEFR level path for one course from course_levels +
 * level_milestones + milestone_completions, with enrollments.progress /
 * batch_students.progress as the legacy progress source.
 * Pronunciation: scorePronunciation is Azure-ready via env but the SDK is NOT
 * installed (package.json frozen), so it ALWAYS falls back to the clearly
 * labeled deterministic stub scorer in progressRules.js.
 * Training: modules link to H5P content by id (h5p_content_id TEXT) — link,
 * never duplicate. Assign = completion row with NULL score; complete = score.
 */

'use strict';

const pool = require('../config/database');
const rules = require('./features/progressRules');

// Optional deps — try/catch require, service works without them.
let _audit = null;
try { _audit = require('./auditLog').auditLog; } catch (_) { _audit = null; }
let _daysBetween = null;
try { _daysBetween = require('./features/learningAnalytics').daysBetween; } catch (_) { _daysBetween = null; }

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

function audit(entry) {
  if (!_audit) return Promise.resolve(null);
  return _audit(entry).catch(() => null);
}

// ── levels + path ────────────────────────────────────────────────────────────

async function listLevels(courseId) {
  const r = await pool.query(
    `SELECT id, course_id, cefr, sort FROM course_levels
      WHERE course_id = $1 ORDER BY sort NULLS LAST, id`,
    [courseId]
  );
  return rules.sortLevelRows(r.rows);
}

async function listMilestones(levelIds) {
  if (!levelIds.length) return [];
  const r = await pool.query(
    `SELECT id, level_id, title, kind, ref_id, sort FROM level_milestones
      WHERE level_id = ANY($1) ORDER BY sort NULLS LAST, id`,
    [levelIds]
  );
  return r.rows;
}

/**
 * Path for one student in one course.
 * Legacy progress source: enrollments.progress, plus best batch_students
 * progress across the student's batches of this course.
 */
async function buildPath({ tenantId, studentId, courseId }) {
  const tid = Number(tenantId) || 1;
  const sid = Number(studentId);
  const cid = Number(courseId);
  if (!sid || !cid) throw httpError(400, 'student_id and course_id are required');

  const levels = await listLevels(cid);
  const levelIds = levels.map((l) => l.id);
  const milestones = await listMilestones(levelIds);
  const mids = milestones.map((m) => m.id);

  let done = new Map(); // milestone_id -> at
  if (mids.length) {
    const r = await pool.query(
      `SELECT milestone_id, at FROM milestone_completions
        WHERE tenant_id = $1 AND student_id = $2 AND milestone_id = ANY($3)`,
      [tid, sid, mids]
    );
    for (const row of r.rows) done.set(Number(row.milestone_id), row.at);
  }

  // Legacy progress source (best effort: enrollments + batch enrolments).
  let legacyProgress = null;
  try {
    const r = await pool.query(
      `SELECT progress FROM enrollments WHERE user_id = $1 AND course_id = $2`,
      [sid, cid]
    );
    if (r.rows.length && r.rows[0].progress !== null) legacyProgress = Number(r.rows[0].progress);
  } catch (err) { console.warn('⚠️ [progress] enrollments progress read failed:', err.message); }
  try {
    const r = await pool.query(
      `SELECT MAX(bs.progress) AS p FROM batch_students bs
         JOIN batches b ON b.id = bs.batch_id
        WHERE bs.student_id = $1 AND b.course_id = $2 AND bs.status = 'active'`,
      [sid, cid]
    );
    if (r.rows.length && r.rows[0].p !== null) {
      legacyProgress = legacyProgress === null ? Number(r.rows[0].p) : Math.max(legacyProgress, Number(r.rows[0].p));
    }
  } catch (err) { console.warn('⚠️ [progress] batch_students progress read failed:', err.message); }

  const now = new Date();
  const levelViews = levels.map((l) => {
    const ms = milestones
      .filter((m) => Number(m.level_id) === Number(l.id))
      .map((m) => {
        const at = done.get(Number(m.id)) || null;
        return {
          id: m.id, title: m.title, kind: m.kind, ref_id: m.ref_id, sort: m.sort,
          completed: !!at, completed_at: at ? new Date(at).toISOString() : null,
          days_since_done: at && _daysBetween ? _daysBetween(at, now) : null,
        };
      });
    const n = ms.filter((m) => m.completed).length;
    return {
      id: l.id, cefr: l.cefr, sort: l.sort, next_cefr: rules.nextCefr(l.cefr),
      pct: rules.milestonePct(n, ms.length), done: n, total: ms.length, milestones: ms,
    };
  });

  const totalDone = levelViews.reduce((a, l) => a + l.done, 0);
  const totalAll = levelViews.reduce((a, l) => a + l.total, 0);
  return {
    student_id: sid,
    course_id: cid,
    generated_at: now.toISOString(), // UTC
    legacy_progress: legacyProgress,
    overall_pct: rules.milestonePct(totalDone, totalAll),
    levels: levelViews,
  };
}

async function completeMilestone({ tenantId, studentId, milestoneId, actorId }) {
  const tid = Number(tenantId) || 1;
  const m = await pool.query(`SELECT id, level_id, title FROM level_milestones WHERE id = $1`, [milestoneId]);
  if (!m.rows.length) throw httpError(404, 'Milestone not found');
  const r = await pool.query(
    `INSERT INTO milestone_completions (tenant_id, milestone_id, student_id)
     VALUES ($1, $2, $3)
     ON CONFLICT (milestone_id, student_id) DO UPDATE SET at = NOW()
     RETURNING id, at`,
    [tid, Number(milestoneId), Number(studentId)]
  );
  await audit({ tenantId: tid, actorId, action: 'progress.milestone.complete', entity: 'level_milestones', entityId: Number(milestoneId), meta: { student_id: Number(studentId) } });
  console.log(`✅ [progress] student ${studentId} completed milestone ${milestoneId} (${m.rows[0].title})`);
  return { completed: true, milestone_id: Number(milestoneId), at: new Date(r.rows[0].at).toISOString() };
}

// ── pronunciation ────────────────────────────────────────────────────────────

function azureConfigured() {
  return !!(process.env.AZURE_SPEECH_KEY && process.env.AZURE_SPEECH_REGION);
}

/**
 * Score one attempt. Azure Speech SDK is NOT a dependency (package.json
 * frozen), so even when AZURE_SPEECH_KEY/REGION are set this returns the
 * deterministic STUB score — provider is always 'stub' and detail.stub=true.
 */
async function scorePronunciation({ prompt, audioPath }) {
  if (azureConfigured()) {
    console.warn('⚠️ [pron] AZURE_SPEECH_* set but Speech SDK not installed — using STUB scorer');
  }
  return rules.stubPronunciationScore(prompt, audioPath);
}

async function recordAttempt({ tenantId, studentId, prompt, audioPath, actorId }) {
  const tid = Number(tenantId) || 1;
  const p = String(prompt || '').trim();
  if (!p) throw httpError(400, 'prompt is required');
  if (audioPath !== undefined && audioPath !== null && audioPath !== '' && !rules.isAudioPath(audioPath)) {
    throw httpError(400, 'audio_path must be a stored .mp3/.wav/.webm/.m4a/.ogg reference');
  }
  const scored = await scorePronunciation({ prompt: p, audioPath: audioPath || null });
  const r = await pool.query(
    `INSERT INTO pronunciation_attempts (tenant_id, student_id, prompt, audio_path, score, detail, provider)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING id, tenant_id, student_id, prompt, audio_path, score, detail, provider, at`,
    [tid, Number(studentId), p, audioPath || null, scored.score, JSON.stringify(scored.detail), scored.provider]
  );
  const row = r.rows[0];
  await audit({ tenantId: tid, actorId, action: 'pron.attempt', entity: 'pronunciation_attempts', entityId: row.id, meta: { student_id: Number(studentId), score: scored.score } });
  console.log(`🎙️ [pron] student ${studentId} attempt #${row.id} score ${scored.score} (${scored.provider})`);
  return { ...row, score: Number(row.score), band: rules.pronunciationBand(scored.score), at: new Date(row.at).toISOString() };
}

async function listAttempts({ tenantId, studentId, limit }) {
  const lim = Math.min(100, Math.max(1, Number(limit) || 20));
  const r = await pool.query(
    `SELECT id, student_id, prompt, audio_path, score, detail, provider, at
       FROM pronunciation_attempts
      WHERE tenant_id = $1 AND student_id = $2 ORDER BY at DESC LIMIT $3`,
    [Number(tenantId) || 1, Number(studentId), lim]
  );
  return r.rows.map((row) => ({
    ...row,
    score: row.score === null ? null : Number(row.score),
    band: rules.pronunciationBand(row.score),
    at: new Date(row.at).toISOString(),
  }));
}

// ── teacher training ─────────────────────────────────────────────────────────

async function listTrainingModules({ tenantId }) {
  const r = await pool.query(
    `SELECT m.id, m.tenant_id, m.title, m.body, m.h5p_content_id, m.sort,
            h.title AS h5p_title
       FROM training_modules m
       LEFT JOIN h5p_contents h ON h.id::text = m.h5p_content_id
      WHERE m.tenant_id = $1 ORDER BY m.sort NULLS LAST, m.id`,
    [Number(tenantId) || 1]
  );
  return r.rows;
}

async function createTrainingModule({ tenantId, title, body, h5pContentId, sort, actorId }) {
  const tid = Number(tenantId) || 1;
  const t = String(title || '').trim();
  if (!t) throw httpError(400, 'title is required');
  const h5p = h5pContentId === undefined || h5pContentId === null || h5pContentId === '' ? null : String(h5pContentId);
  if (h5p) { // link only — training content lives in H5P, never duplicated here
    const chk = await pool.query(`SELECT id, title FROM h5p_contents WHERE id::text = $1`, [h5p]);
    if (!chk.rows.length) throw httpError(404, 'Linked H5P content not found');
  }
  const r = await pool.query(
    `INSERT INTO training_modules (tenant_id, title, body, h5p_content_id, sort)
     VALUES ($1, $2, $3, $4, $5) RETURNING id, tenant_id, title, body, h5p_content_id, sort`,
    [tid, t, body || null, h5p, Number(sort) || 0]
  );
  await audit({ tenantId: tid, actorId, action: 'training.module.create', entity: 'training_modules', entityId: r.rows[0].id, meta: { h5p_content_id: h5p } });
  console.log(`🎓 [training] module #${r.rows[0].id} created (${t})`);
  return r.rows[0];
}

async function getTrainingModule(tenantId, moduleId) {
  const r = await pool.query(`SELECT id, tenant_id, title FROM training_modules WHERE id = $1 AND tenant_id = $2`, [moduleId, Number(tenantId) || 1]);
  return r.rows[0] || null;
}

/** Assign = completion row with NULL score (assigned, not yet completed). */
async function assignTraining({ tenantId, moduleId, teacherId, actorId }) {
  const tid = Number(tenantId) || 1;
  const mod = await getTrainingModule(tid, moduleId);
  if (!mod) throw httpError(404, 'Training module not found');
  await pool.query(
    `INSERT INTO training_completions (module_id, teacher_id, score)
     VALUES ($1, $2, NULL) ON CONFLICT (module_id, teacher_id) DO NOTHING`,
    [Number(moduleId), Number(teacherId)]
  );
  await audit({ tenantId: tid, actorId, action: 'training.assign', entity: 'training_modules', entityId: Number(moduleId), meta: { teacher_id: Number(teacherId) } });
  console.log(`🎓 [training] module ${moduleId} assigned to teacher ${teacherId}`);
  return { assigned: true, module_id: Number(moduleId), teacher_id: Number(teacherId) };
}

async function completeTraining({ tenantId, moduleId, teacherId, score, actorId }) {
  const tid = Number(tenantId) || 1;
  const s = Number(score);
  if (!Number.isFinite(s) || s < 0 || s > 100) throw httpError(400, 'score must be 0..100');
  const mod = await getTrainingModule(tid, moduleId);
  if (!mod) throw httpError(404, 'Training module not found');
  const r = await pool.query(
    `INSERT INTO training_completions (module_id, teacher_id, score)
     VALUES ($1, $2, $3)
     ON CONFLICT (module_id, teacher_id) DO UPDATE SET score = $3, at = NOW()
     RETURNING id, module_id, teacher_id, score, at`,
    [Number(moduleId), Number(teacherId), s]
  );
  const passed = rules.trainingPassed(s);
  await audit({ tenantId: tid, actorId, action: 'training.complete', entity: 'training_modules', entityId: Number(moduleId), meta: { teacher_id: Number(teacherId), score: s, passed } });
  console.log(`🎓 [training] teacher ${teacherId} completed module ${moduleId} score ${s} ${passed ? 'PASS' : 'FAIL'}`);
  return { ...r.rows[0], score: Number(r.rows[0].score), passed, pass_mark: rules.TRAINING_PASS_MARK, at: new Date(r.rows[0].at).toISOString() };
}

async function myTraining({ tenantId, teacherId }) {
  const modules = await listTrainingModules({ tenantId });
  if (!modules.length) return [];
  const r = await pool.query(
    `SELECT module_id, score, at FROM training_completions
      WHERE module_id = ANY($1) AND teacher_id = $2`,
    [modules.map((m) => m.id), Number(teacherId)]
  );
  const byModule = new Map(r.rows.map((x) => [Number(x.module_id), x]));
  return modules.map((m) => {
    const c = byModule.get(Number(m.id));
    const score = c && c.score !== null ? Number(c.score) : null;
    return {
      ...m,
      status: score === null ? (c ? 'assigned' : 'open') : 'completed',
      score,
      passed: score === null ? null : rules.trainingPassed(score),
      completed_at: c ? new Date(c.at).toISOString() : null,
    };
  });
}

module.exports = {
  listLevels,
  listMilestones,
  buildPath,
  completeMilestone,
  azureConfigured,
  scorePronunciation,
  recordAttempt,
  listAttempts,
  listTrainingModules,
  createTrainingModule,
  assignTraining,
  completeTraining,
  myTraining,
};
