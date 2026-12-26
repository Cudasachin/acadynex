/**
 * assessmentController.js — question bank, test series, online CBT delivery,
 * auto-grading with negative marking, ranks/percentiles, item analysis and the
 * mark-sheet composite.
 *
 * Non-negotiables enforced here:
 *   - the answer key never leaves the server. A student payload is built by
 *     studentViewOfQuestion(); anything that returns correct_options or
 *     explanation to a student is a leak.
 *   - timing is authoritative on the server (deadline_at), never the browser.
 *   - every read/write is scope-checked through middleware/scope.js, because a
 *     teacher must not be able to author or grade another batch's paper.
 */

'use strict';

const crypto = require('crypto');
const pool = require('../config/database');
const { toPaise, fromPaise } = require('../utils/money');
const { toUTCFromIST } = require('../utils/timezone');
const { canAccessBatch, isPrivileged, tenantIdOf, getTenantSetting } = require('../middleware/scope');
const integrity = require('../services/features/assessmentIntegrity');

const LATE_GRACE_DEFAULT_SECONDS = 120;

// ── exam device pinning ─────────────────────────────────────────────────────
// Everyday login allows up to three enrolled devices, but an attempt in
// progress stays on the machine it started on. That is the narrower rule the
// integrity module needs: a student cannot start a paper on a laptop and finish
// it on a phone while someone else answers.
//
// Deliberately permissive when the client presents no token. An un-upgraded
// app version must not be locked out of an exam halfway through; it simply does
// not get the protection until it sends one.

function presentedDeviceHash(req) {
  const devices = require('../services/deviceIdentity');
  const raw = String(
    req.body?.device_token || req.query?.device_token || req.headers['x-device-token'] || ''
  ).trim();
  if (!devices.looksLikeDeviceToken(raw)) return null;
  return devices.hashToken(raw);
}

/**
 * @returns {null}            allowed (same device, or nothing to compare)
 * @returns {{error: string}} refused; caller turns this into a 403
 */
function attemptDeviceProblem(attempt, req) {
  const pinned = attempt?.device_token_hash;
  if (!pinned) return null;
  const presented = presentedDeviceHash(req);
  // If the attempt was opened on a bound device token, stripping the token
  // mid-attempt must not silently bypass device pinning.
  if (!presented || pinned !== presented) {
    return { error: 'This attempt was started on a different device. Return to that device to finish it.' };
  }
  return null;
}

// ── helpers ──────────────────────────────────────────────────────────────────

async function getSetting(key, fallback, tenantId = 1) {
  // One global row set used to mean two institutes shared a grading scale and a
  // report-card weighting; getTenantSetting prefers the tenant's own row and
  // falls back to the deployment default (tenant 1).
  return getTenantSetting(tenantId, key, fallback);
}

async function loadAssessment(id) {
  const r = await pool.query(
    `SELECT a.*, b.name AS batch_name, c.title AS course_title
       FROM assessments a
       LEFT JOIN batches b ON b.id = a.batch_id
       LEFT JOIN courses c ON c.id = a.course_id
      WHERE a.id = $1`,
    [id]
  );
  return r.rows[0] || null;
}

/** Strips every answer-bearing field. The ONLY way a student may see a question. */
function studentViewOfQuestion(q, optionOrder) {
  const options = Array.isArray(q.options) ? q.options : [];
  const ordered = Array.isArray(optionOrder) && optionOrder.length === options.length
    ? optionOrder
    : options.map((_, i) => i);

  return {
    id: q.id,
    question_text: q.question_text,
    answer_type: q.answer_type,
    section_name: q.section_name || null,
    marks: Number(q.marks),
    negative_marks: Number(q.negative_marks),
    time_seconds: q.time_seconds,
    subject: q.subject,
    chapter: q.chapter,
    options: ordered.map((srcIdx) => ({
      index: srcIdx,
      text: options[srcIdx]?.text ?? '',
      image: options[srcIdx]?.image ?? null,
    })),
  };
}

/** Same row for the author — teachers are allowed to see their own key. */
function authorViewOfQuestion(q) {
  return {
    ...q,
    marks: Number(q.marks),
    negative_marks: Number(q.negative_marks),
  };
}

function shuffledCopy(arr, rng) {
  const out = arr.slice();
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Deterministic-per-attempt shuffle: seeded from attempt id so a reload returns
 * the same paper, without trusting the client to hold state.
 */
function makeRng(seed) {
  let s = (Number(seed) || 1) >>> 0;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

function sameIndexSet(a, b) {
  const na = [...new Set((a || []).map(Number))].sort((x, y) => x - y);
  const nb = [...new Set((b || []).map(Number))].sort((x, y) => x - y);
  return na.length === nb.length && na.every((v, i) => v === nb[i]);
}

// ── bank helpers (shared by list / author / pick / import) ───────────────────

/**
 * The fingerprint the duplicate guard uses: case-folded, whitespace-collapsed,
 * so "Find the  <b>value</b>" and "find the value" collide the way a teacher
 * means them to. Kept byte-identical to the SQL expression that backfills the
 * column (migration 043) so the two never disagree.
 */
function fingerprintText(text) {
  return crypto.createHash('md5')
    .update(String(text || '').trim().toLowerCase().replace(/\s+/g, ' '))
    .digest('hex');
}

/**
 * One rule for "which bank items may this caller see", used by the browse
 * list, the facets and the pick-into-paper endpoint, so a paper can never be
 * composed from a question the caller could not list.
 *
 * Admin/sub_admin: the whole tenant (tenant-stamped by migration 011).
 * Teacher: own items, items belonging to a batch they teach, and items another
 *   teacher explicitly shared (is_shared, still bank-only, still same tenant).
 *   Sharing is opt-in per item — nothing is public by default.
 * Anyone else (students): the pre-existing rule, unchanged — published items
 *   from a batch they are actively enrolled in.
 *
 * Every branch is tenant-stamped. Pushes its own values so placeholders stay
 * in order; every comparison is explicitly cast because an unreferenced or
 * ambiguously typed $n is a hard Postgres error, not a warning.
 */
function bankVisibilitySql(req, params, alias = 'q') {
  const user = req.user;
  if (isPrivileged(user)) {
    params.push(tenantIdOf(user));
    return `${alias}.tenant_id = $${params.length}::int`;
  }

  params.push(user.id, tenantIdOf(user));
  const uid = `$${params.length - 1}::int`;
  const tid = `$${params.length}::int`;

  if (user.role === 'teacher') {
    return `${alias}.tenant_id = ${tid}
              AND (${alias}.created_by = ${uid}
                   OR ${alias}.batch_id IN (SELECT batch_id FROM batch_teachers
                                             WHERE teacher_id = ${uid} AND tenant_id = ${tid})
                   OR (${alias}.is_shared AND ${alias}.assessment_id IS NULL))`;
  }

  return `${alias}.tenant_id = ${tid}
            AND ${alias}.status = 'published'
            AND ${alias}.batch_id IN (SELECT batch_id FROM batch_students
                                       WHERE student_id = ${uid} AND tenant_id = ${tid}
                                         AND status = 'active')`;
}

/**
 * Is this text already in the caller's reachable set?
 *
 * Scope is deliberately narrow: inside a paper, a duplicate means "this paper
 * asks it twice"; in the bank it means "already in the pile you could pick
 * from". A 409 with the colliding id is returned to the client, which can
 * resend with allow_duplicate — a guard, never a wall, because two teachers
 * legitimately want the same standard question in different papers.
 */
async function findDuplicateQuestion(db, { req, fingerprint, assessmentId, batchId }) {
  const params = [tenantIdOf(req.user), fingerprint];
  let scope;
  if (assessmentId) {
    params.push(assessmentId);
    scope = `assessment_id = $${params.length}::int`;
  } else {
    scope = `assessment_id IS NULL AND (${bankVisibilitySql(req, params, 'd')})`;
  }
  const r = await db.query(
    `SELECT d.id, d.assessment_id, d.question_text,
            COALESCE(NULLIF(d.chapter, ''), NULLIF(d.subject, ''), '') AS tag
       FROM assessment_questions d
      WHERE d.tenant_id = $1::int
        AND (d.text_fingerprint = $2::text
             OR (d.text_fingerprint IS NULL
                 AND md5(lower(regexp_replace(d.question_text, '\\s+', ' ', 'g'))) = $2::text))
        AND ${scope}
      ORDER BY d.id LIMIT 1`,
    params
  );
  return r.rows[0] || null;
}

/**
 * The bulk-import twin of `findDuplicateQuestion`: one round trip for a whole
 * sheet instead of one per row. Returns the set of fingerprints that already
 * exist in the target scope.
 *
 * Rows written before migration 043 have a NULL column, so the match falls
 * back to the same expression the column is filled from and those rows are
 * still caught. What comes back is the fingerprint itself, so the caller can
 * look it up by the value it already holds.
 */
async function existingFingerprints(db, { req, fingerprints, assessmentId }) {
  const params = [tenantIdOf(req.user), fingerprints];
  let scope;
  if (assessmentId) {
    params.push(assessmentId);
    scope = `d.assessment_id = $${params.length}::int`;
  } else {
    scope = `d.assessment_id IS NULL AND (${bankVisibilitySql(req, params, 'd')})`;
  }
  const norm = "COALESCE(d.text_fingerprint, md5(lower(regexp_replace(d.question_text, '\\s+', ' ', 'g'))))";
  const r = await db.query(
    `SELECT DISTINCT ${norm} AS fp
       FROM assessment_questions d
      WHERE d.tenant_id = $1::int
        AND (${norm} = ANY($2::text[]))
        AND ${scope}`,
    params
  );
  return new Set(r.rows.map((x) => x.fp));
}

function validateQuestionPayload(body) {
  const options = Array.isArray(body.options) ? body.options : null;
  if (!options || options.length < 2 || options.length > 8) {
    return { error: 'A question needs between 2 and 8 options' };
  }
  if (options.some((o) => !o || typeof o.text !== 'string' || !o.text.trim())) {
    return { error: 'Every option needs non-empty text' };
  }
  const correct = Array.isArray(body.correct_options) ? body.correct_options.map(Number) : [];
  if (correct.length === 0 || correct.some((i) => !Number.isInteger(i) || i < 0 || i >= options.length)) {
    return { error: 'correct_options must be valid indexes into options' };
  }
  const answerType = body.answer_type === 'multiple' ? 'multiple' : 'single';
  if (answerType === 'single' && correct.length !== 1) {
    return { error: 'A single-answer question needs exactly one correct option' };
  }
  const marks = Number(body.marks ?? 1);
  const negative = Number(body.negative_marks ?? 0);
  if (!Number.isFinite(marks) || marks <= 0 || marks > 100) {
    return { error: 'marks must be between 0.01 and 100' };
  }
  if (!Number.isFinite(negative) || negative < 0 || negative > marks) {
    return { error: 'negative_marks must be between 0 and marks' };
  }
  return {
    value: {
      subject: (body.subject || '').trim() || null,
      chapter: (body.chapter || '').trim() || null,
      difficulty: ['easy', 'medium', 'hard'].includes(body.difficulty) ? body.difficulty : 'medium',
      bloom_level: ['remember', 'understand', 'apply', 'analyze', 'evaluate', 'create'].includes(body.bloom_level)
        ? body.bloom_level : 'apply',
      question_text: String(body.question_text || '').trim(),
      options,
      correct_options: [...new Set(correct)].sort((a, b) => a - b),
      answer_type: answerType,
      explanation_text: (body.explanation_text || '').trim() || null,
      explanation_media_url: (body.explanation_media_url || '').trim() || null,
      marks: marks.toFixed(2),
      negative_marks: negative.toFixed(2),
      time_seconds: Math.min(600, Math.max(10, parseInt(body.time_seconds, 10) || 60)),
      status: body.status === 'published' ? 'published' : 'draft',
      // Section grouping is a property of the paper the item sits in; it is
      // free text capped at the column width, never validated against a list.
      section_name: (body.section_name || '').trim().slice(0, 80) || null,
      // Opt-in only, and only meaningful on a bank row. A teacher sharing their
      // own question is the whole feature; nothing is shared by default.
      is_shared: body.is_shared === true,
    },
  };
}

// ── assessments: authoring ───────────────────────────────────────────────────

exports.createAssessment = async (req, res) => {
  try {
    const {
      title, description, batch_id, course_id, subject,
      starts_at, ends_at, duration_minutes,
      marks_per_correct, negative_marks, passing_percent,
      question_count, max_attempts_per_student,
      shuffle_questions, shuffle_options, partial_credit_for_multiple,
      show_solutions, integrity_enabled,
    } = req.body;

    if (!title || !String(title).trim()) return res.status(400).json({ error: 'title is required' });
    if (!batch_id) return res.status(400).json({ error: 'batch_id is required' });
    if (!(await canAccessBatch(req.user, batch_id))) {
      return res.status(403).json({ error: 'You are not assigned to this batch', code: 'OUT_OF_SCOPE' });
    }

    // The frontend sends datetime-local strings in IST. `new Date("…T10:00")`
    // reads them in the server's timezone (UTC in production), which shifted
    // every Indian exam 5h30 early.
    const startIso = toUTCFromIST(starts_at);
    const endIso = toUTCFromIST(ends_at);
    const start = startIso ? new Date(startIso) : null;
    const end = endIso ? new Date(endIso) : null;
    if (!start || !end || isNaN(start) || isNaN(end) || end <= start) {
      return res.status(400).json({ error: 'ends_at must be a real datetime after starts_at' });
    }

    const duration = parseInt(duration_minutes, 10);
    if (!Number.isFinite(duration) || duration < 1 || duration > 480) {
      return res.status(400).json({ error: 'duration_minutes must be between 1 and 480' });
    }
    const windowMinutes = (end.getTime() - start.getTime()) / 60000;
    if (duration > windowMinutes) {
      return res.status(400).json({
        error: `duration_minutes (${duration} min) cannot exceed the availability window (${Math.floor(windowMinutes)} min)`,
      });
    }

    const batchBounds = await pool.query(
      'SELECT start_date, end_date, is_active FROM batches WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL',
      [batch_id, tenantIdOf(req.user)]
    );
    if (batchBounds.rows.length > 0) {
      const b = batchBounds.rows[0];
      if (b.is_active === false) {
        return res.status(400).json({ error: 'Cannot create assessments for an inactive batch' });
      }
      if (b.end_date) {
        const bEnd = new Date(b.end_date);
        const endLimit = new Date(Date.UTC(bEnd.getUTCFullYear(), bEnd.getUTCMonth(), bEnd.getUTCDate(), 23, 59, 59, 999));
        if (end > endLimit) {
          return res.status(400).json({ error: 'Assessment end time cannot exceed the batch end date' });
        }
      }
    }

    const result = await pool.query(
      `INSERT INTO assessments
         (title, description, batch_id, course_id, subject, starts_at, ends_at, duration_minutes,
          marks_per_correct, negative_marks, passing_percent, question_count,
          max_attempts_per_student, shuffle_questions, shuffle_options, partial_credit_for_multiple,
          status, created_by, tenant_id, show_solutions, integrity_enabled)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
       RETURNING *`,
      [
        String(title).trim().slice(0, 200), (description || '').trim() || null, batch_id, course_id || null,
        (subject || '').trim() || null, start.toISOString(), end.toISOString(), duration,
        (Number(marks_per_correct) || 1).toFixed(2), (Number(negative_marks) || 0).toFixed(2),
        Math.min(100, Math.max(0, Number(passing_percent) || 33)).toFixed(2),
        question_count ? parseInt(question_count, 10) : null,
        Math.min(10, Math.max(1, parseInt(max_attempts_per_student, 10) || 1)),
        shuffle_questions !== false, shuffle_options === true, partial_credit_for_multiple === true,
        start <= new Date() ? 'active' : 'scheduled', req.user.id, tenantIdOf(req.user),
        show_solutions === true, integrity_enabled === true,
      ]
    );

    res.status(201).json({ assessment: result.rows[0] });
  } catch (error) {
    console.error('Create assessment error:', error);
    res.status(500).json({ error: 'Failed to create assessment' });
  }
};

exports.updateAssessment = async (req, res) => {
  try {
    const existing = await loadAssessment(req.params.id);
    if (!existing) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await canAccessBatch(req.user, existing.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    const attempts = await pool.query(
      `SELECT COUNT(*)::int AS c FROM assessment_attempts
        WHERE assessment_id = $1 AND status <> 'in_progress'`,
      [existing.id]
    );
    const hasSubmissions = attempts.rows[0].c > 0;

    // Grading policy and window must not move under students who already sat it.
    const locked = hasSubmissions
      ? ['marks_per_correct', 'negative_marks', 'duration_minutes', 'starts_at', 'ends_at', 'question_count']
      : [];

    const allowed = [
      'title', 'description', 'subject', 'starts_at', 'ends_at', 'duration_minutes',
      'marks_per_correct', 'negative_marks', 'passing_percent', 'question_count',
      'max_attempts_per_student', 'shuffle_questions', 'shuffle_options',
      'partial_credit_for_multiple', 'show_solutions', 'status', 'integrity_enabled',
    ];

    const sets = [];
    const params = [];
    let i = 1;
    for (const field of allowed) {
      if (!(field in req.body) || locked.includes(field)) continue;
      let value = req.body[field];
      if (['starts_at', 'ends_at'].includes(field)) {
        const iso = toUTCFromIST(value);
        if (!iso) return res.status(400).json({ error: `${field} is not a valid datetime` });
        value = iso;
      }
      if (['marks_per_correct', 'negative_marks', 'passing_percent'].includes(field)) value = Number(value).toFixed(2);
      if (field === 'integrity_enabled') value = value === true || value === 'true';
      sets.push(`${field} = $${i++}`);
      params.push(value);
    }
    if (!sets.length) return res.json({ assessment: existing, unchanged: true, locked_fields: locked });

    params.push(existing.id, tenantIdOf(req.user));
    const updated = await pool.query(
      `UPDATE assessments SET ${sets.join(', ')}, updated_at = NOW()
        WHERE id = $${i} AND tenant_id = $${i + 1} RETURNING *`,
      params
    );
    res.json({ assessment: updated.rows[0], locked_fields: locked });
  } catch (error) {
    console.error('Update assessment error:', error);
    res.status(500).json({ error: 'Failed to update assessment' });
  }
};

exports.listAssessments = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const perPage = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 25));
    const status = ['draft', 'scheduled', 'active', 'closed', 'archived'].includes(req.query.status)
      ? req.query.status : null;

    const params = [];
    let where = '1=1';

    if (isPrivileged(req.user)) {
      // An admin's view is not reached through batch membership, so it needs the
      // tenant predicate explicitly — otherwise every institute's papers appear
      // in one list.
      params.push(tenantIdOf(req.user)); where += ` AND a.tenant_id = $${params.length}`;
      if (req.query.batch_id) { params.push(req.query.batch_id); where += ` AND a.batch_id = $${params.length}`; }
    } else {
      // staff sees only their batches; students see published, in-window papers
      if (req.user.role === 'teacher') {
        params.push(req.user.id);
        where += ` AND a.batch_id IN (SELECT batch_id FROM batch_teachers WHERE teacher_id = $${params.length})`;
      } else if (req.user.role === 'channel_partner') {
        params.push(req.user.id);
        where += ` AND a.batch_id IN (SELECT batch_id FROM channel_partner_batches WHERE partner_id = $${params.length})`;
      } else {
        params.push(req.user.id);
        where += ` AND a.status IN ('active','closed')
                    AND a.batch_id IN (SELECT batch_id FROM batch_students WHERE student_id = $${params.length} AND status = 'active')`;
      }
    }
    if (status) { params.push(status); where += ` AND a.status = $${params.length}`; }

    params.push(perPage, (page - 1) * perPage);
    const rows = await pool.query(
      `SELECT a.*, b.name AS batch_name, c.title AS course_title,
              (SELECT COUNT(*)::int FROM assessment_questions q WHERE q.assessment_id = a.id) AS question_count_actual,
              (SELECT COUNT(*)::int FROM assessment_attempts at WHERE at.assessment_id = a.id AND at.status <> 'in_progress') AS submitted_count,
              (SELECT COUNT(*)::int FROM assessment_attempts at WHERE at.assessment_id = a.id) AS attempt_count
         FROM assessments a
         LEFT JOIN batches b ON b.id = a.batch_id
         LEFT JOIN courses c ON c.id = a.course_id
        WHERE ${where}
        ORDER BY a.starts_at DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    const total = await pool.query(`SELECT COUNT(*)::int AS c FROM assessments a WHERE ${where}`, params.slice(0, -2));

    res.json({
      assessments: rows.rows,
      pagination: { page, per_page: perPage, total: total.rows[0].c },
    });
  } catch (error) {
    console.error('List assessments error:', error);
    res.status(500).json({ error: 'Failed to list assessments' });
  }
};

exports.getAssessment = async (req, res) => {
  try {
    const assessment = await loadAssessment(req.params.id);
    if (!assessment) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await canAccessBatch(req.user, assessment.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    const isStudent = req.user.role === 'student' && !isPrivileged(req.user);
    // Printed order is the teacher's, not the insertion order. NULL sort_order
    // falls back to id, so every paper composed before migration 043 reads
    // exactly as it did before.
    const questions = await pool.query(
      'SELECT * FROM assessment_questions WHERE assessment_id = $1::int ORDER BY COALESCE(sort_order, id), id',
      [assessment.id]
    );

    // A student never receives correct_options or the explanation, published or
    // not — that is the whole answer key. Solutions after publication are
    // delivered as the student's own is_correct flags in getResults, never as
    // the key.
    const payload = {
      assessment,
      questions: questions.rows.map((q) => (isStudent ? studentViewOfQuestion(q) : authorViewOfQuestion(q))),
      can_author: !isStudent,
    };

    // Totals and section groups are author-side only: a student's payload stays
    // byte-identical to what the test screen already reads.
    if (!isStudent) {
      const [totals, attCountRes] = await Promise.all([
        paperTotals(pool, assessment.id),
        pool.query(
          `SELECT COUNT(*)::int AS attempt_count FROM assessment_attempts WHERE assessment_id = $1 AND status <> 'voided'`,
          [assessment.id]
        ),
      ]);
      payload.totals = totals;
      payload.attempt_count = attCountRes.rows[0]?.attempt_count ?? 0;
      const groups = new Map();
      for (const q of questions.rows) {
        const key = q.section_name || '';
        if (!groups.has(key)) groups.set(key, { name: key, count: 0, marks: 0, ids: [] });
        const g = groups.get(key);
        g.count += 1;
        g.marks += Number(q.marks);
        g.ids.push(q.id);
      }
      payload.sections = [...groups.values()].map((g) => ({ ...g, marks: Number(g.marks.toFixed(2)) }));
    }

    res.json(payload);
  } catch (error) {
    console.error('Get assessment error:', error);
    res.status(500).json({ error: 'Failed to load assessment' });
  }
};

// ── questions ────────────────────────────────────────────────────────────────

exports.addQuestion = async (req, res) => {
  try {
    const { assessment_id, batch_id, course_id, allow_duplicate } = req.body;
    const check = validateQuestionPayload(req.body);
    if (check.error) return res.status(400).json({ error: check.error });
    if (!check.value.question_text) return res.status(400).json({ error: 'question_text is required' });

    let scopeBatchId = batch_id || null;
    if (assessment_id) {
      const a = await loadAssessment(assessment_id);
      if (!a) return res.status(404).json({ error: 'Assessment not found' });
      scopeBatchId = a.batch_id;
    }
    if (!(await canAccessBatch(req.user, scopeBatchId))) {
      return res.status(403).json({ error: 'You are not assigned to this batch', code: 'OUT_OF_SCOPE' });
    }

    const q = check.value;
    const fingerprint = fingerprintText(q.question_text);

    // Duplicate guard. 409 with the colliding id, and an explicit escape hatch,
    // so a teacher who really does want the item twice is never stuck — and is
    // never silently storing the same question twice either.
    if (allow_duplicate !== true) {
      const dup = await findDuplicateQuestion(pool, {
        req,
        fingerprint,
        assessmentId: assessment_id || null,
      });
      if (dup) {
        return res.status(409).json({
          error: 'A question with the same text already exists'
            + (assessment_id ? ' on this paper' : ' in the bank you can reach')
            + `. Add it anyway with allow_duplicate, or pick #${dup.id} from the bank instead of retyping it.`,
          code: 'DUPLICATE_QUESTION',
          duplicate_of: dup.id,
          in_paper: dup.assessment_id !== null,
        });
      }
    }

    const result = await pool.query(
      `INSERT INTO assessment_questions
         (assessment_id, batch_id, course_id, subject, chapter, difficulty, bloom_level,
          question_text, options, correct_options, answer_type, explanation_text,
          explanation_media_url, marks, negative_marks, time_seconds, status, created_by, tenant_id,
          section_name, is_shared, text_fingerprint, sort_order)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,
               CASE WHEN $1::int IS NULL THEN NULL
                    ELSE (SELECT COALESCE(MAX(s.sort_order), 0) + 1 FROM assessment_questions s
                           WHERE s.assessment_id = $1::int) END)
       RETURNING *`,
      [assessment_id || null, scopeBatchId, course_id || null, q.subject, q.chapter, q.difficulty, q.bloom_level,
        q.question_text, JSON.stringify(q.options), JSON.stringify(q.correct_options), q.answer_type,
        q.explanation_text, q.explanation_media_url, q.marks, q.negative_marks, q.time_seconds, q.status, req.user.id,
        tenantIdOf(req.user), q.section_name, q.is_shared, fingerprint]
    );

    res.status(201).json({ question: authorViewOfQuestion(result.rows[0]) });
  } catch (error) {
    console.error('Add question error:', error);
    res.status(500).json({ error: 'Failed to add question' });
  }
};

/**
 * The bank browser. One place decides what a caller may see
 * (`bankVisibilitySql`), so the picker, the facet counts and the
 * pick-into-paper endpoint can never disagree about it.
 *
 * Filters a coaching teacher actually uses: subject, chapter, difficulty,
 * type, text search, and "my questions vs the shared pile". Without
 * `assessment_id` the reusable bank is listed; with it, that paper's own
 * questions. `for_assessment` annotates each row with whether it is already on
 * that paper, which is what stops a paper being composed with the same item
 * twice.
 */
exports.listQuestions = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const perPage = Math.min(100, Math.max(1, parseInt(req.query.per_page, 10) || 30));
    const params = [];
    const clauses = [];

    if (req.query.assessment_id) {
      params.push(req.query.assessment_id);
      clauses.push(`q.assessment_id = $${params.length}::int`);
    } else if (req.query.scope === 'all') {
      // bank + paper items together, used by the "used anywhere" search
    } else {
      clauses.push('q.assessment_id IS NULL');
    }

    if (req.query.subject) { params.push(String(req.query.subject).trim()); clauses.push(`q.subject = $${params.length}::text`); }
    if (req.query.chapter) { params.push(String(req.query.chapter).trim()); clauses.push(`q.chapter = $${params.length}::text`); }
    if (['easy', 'medium', 'hard'].includes(req.query.difficulty)) {
      params.push(req.query.difficulty); clauses.push(`q.difficulty = $${params.length}::text`);
    }
    // The two types the schema can actually store and grade. There is no
    // numerical/written kind: answer_type is CHECK-constrained to single|multiple
    // and options to 2..8, so those would need a constraint replaced, not added.
    if (['single', 'multiple'].includes(req.query.answer_type)) {
      params.push(req.query.answer_type); clauses.push(`q.answer_type = $${params.length}::text`);
    }
    if (['draft', 'published', 'archived'].includes(req.query.status)) {
      params.push(req.query.status); clauses.push(`q.status = $${params.length}::text`);
    }
    if (req.query.search && String(req.query.search).trim()) {
      params.push(`%${String(req.query.search).trim().replace(/[%_\\]/g, '\\$&')}%`);
      clauses.push(`q.question_text ILIKE $${params.length}::text`);
    }

    const owner = ['mine', 'shared', 'all'].includes(req.query.owner) ? req.query.owner : 'all';
    if (owner === 'mine' && !isPrivileged(req.user)) {
      params.push(req.user.id);
      clauses.push(`q.created_by = $${params.length}::int`);
    } else if (owner === 'shared' && !isPrivileged(req.user)) {
      clauses.push('q.is_shared AND q.assessment_id IS NULL');
    }

    // Tenant first, then the per-role reachability rule. Same rule everywhere.
    clauses.push(bankVisibilitySql(req, params, 'q'));

    // "Already picked into this paper?" — matched by lineage or by the same
    // fingerprint, so a retyped copy counts as the duplicate it is.
    const forAssessment = parseInt(req.query.for_assessment, 10) || null;
    if (forAssessment) {
      const target = await loadAssessment(forAssessment);
      if (!target) return res.status(404).json({ error: 'Assessment not found' });
      if (!(await canAccessBatch(req.user, target.batch_id))) {
        return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
      }
    }

    const where = clauses.join(' AND ');
    const whereParams = params.slice();
    const order = ['oldest', 'chapter', 'difficulty'].includes(req.query.sort) ? req.query.sort : 'newest';
    const orderBy = {
      oldest: 'q.created_at ASC, q.id ASC',
      chapter: "COALESCE(q.chapter, ''), COALESCE(q.subject, ''), q.id",
      difficulty: "CASE q.difficulty WHEN 'easy' THEN 1 WHEN 'medium' THEN 2 ELSE 3 END, q.id",
      newest: 'q.created_at DESC, q.id DESC',
    }[order];

    const isStudentViewer = req.user.role === 'student' && !isPrivileged(req.user);

    // The annotation placeholder sits right after the WHERE parameters, so the
    // EXISTS and the LIMIT/OFFSET are numbered against the rows query, not the
    // count query.
    const rowsParams = whereParams.slice();
    let selectList = 'SELECT q.*';
    if (forAssessment) {
      rowsParams.push(forAssessment);
      const aid = `$${rowsParams.length}::int`;
      const norm = (alias) => `COALESCE(${alias}.text_fingerprint,
                                 md5(lower(regexp_replace(${alias}.question_text, '\\s+', ' ', 'g'))))`;
      selectList = `SELECT q.*, EXISTS (
                      SELECT 1 FROM assessment_questions p
                       WHERE p.assessment_id = ${aid}
                         AND (p.origin_question_id = q.id OR ${norm('p')} = ${norm('q')})
                    ) AS already_in_paper`;
    }
    rowsParams.push(perPage, (page - 1) * perPage);

    const rows = await pool.query(
      `${selectList} FROM assessment_questions q WHERE ${where}
        ORDER BY ${orderBy} LIMIT $${rowsParams.length - 1}::int OFFSET $${rowsParams.length}::int`,
      rowsParams
    );

    const total = await pool.query(
      `SELECT COUNT(*)::int AS c FROM assessment_questions q WHERE ${where}`,
      whereParams
    );

    res.json({
      questions: rows.rows.map((q) => (isStudentViewer ? studentViewOfQuestion(q) : authorViewOfQuestion(q))),
      pagination: {
        page,
        per_page: perPage,
        total: total.rows[0].c,
        total_pages: Math.max(1, Math.ceil(total.rows[0].c / perPage)),
      },
      viewer: isStudentViewer ? 'student' : 'author',
    });
  } catch (error) {
    console.error('List questions error:', error);
    res.status(500).json({ error: 'Failed to list questions' });
  }
};

exports.updateQuestion = async (req, res) => {
  try {
    const existing = await pool.query('SELECT * FROM assessment_questions WHERE id = $1', [req.params.id]);
    if (!existing.rows.length) return res.status(404).json({ error: 'Question not found' });
    const q0 = existing.rows[0];
    if (!(await canAccessBatch(req.user, q0.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    // A question on a paper that has been sat (or is being sat) is evidence.
    // Editing the key or deleting it rewrites history and, for deletes,
    // cascades away the stored responses.
    if (q0.assessment_id) {
      const attempts = await pool.query(
        'SELECT 1 FROM assessment_attempts WHERE assessment_id = $1 LIMIT 1',
        [q0.assessment_id]
      );
      if (attempts.rows.length) {
        return res.status(409).json({ error: 'This paper already has attempts; its questions cannot be edited.' });
      }
    }
    const answered = await pool.query(
      'SELECT 1 FROM attempt_responses WHERE question_id = $1 LIMIT 1',
      [q0.id]
    );
    if (answered.rows.length) {
      return res.status(409).json({ error: 'This question has already been answered and cannot be edited.' });
    }

    const merged = { ...q0, ...req.body };
    const check = validateQuestionPayload(merged);
    if (check.error) return res.status(400).json({ error: check.error });

    const q = check.value;
    const updated = await pool.query(
      `UPDATE assessment_questions SET
         subject=$1, chapter=$2, difficulty=$3, bloom_level=$4, question_text=$5,
         options=$6::jsonb, correct_options=$7::jsonb, answer_type=$8,
         explanation_text=$9, explanation_media_url=$10, marks=$11, negative_marks=$12,
         time_seconds=$13, status=$14, section_name=$15, is_shared=$16,
         text_fingerprint=$17, updated_at=NOW()
       WHERE id=$18 RETURNING *`,
      [q.subject, q.chapter, q.difficulty, q.bloom_level, q.question_text,
        JSON.stringify(q.options), JSON.stringify(q.correct_options), q.answer_type,
        q.explanation_text, q.explanation_media_url, q.marks, q.negative_marks,
        q.time_seconds, q.status, q.section_name, q.is_shared,
        fingerprintText(q.question_text), q0.id]
    );
    res.json({ question: authorViewOfQuestion(updated.rows[0]) });
  } catch (error) {
    console.error('Update question error:', error);
    res.status(500).json({ error: 'Failed to update question' });
  }
};

exports.deleteQuestion = async (req, res) => {
  try {
    const existing = await pool.query('SELECT batch_id FROM assessment_questions WHERE id = $1', [req.params.id]);
    if (!existing.rows.length) return res.status(404).json({ error: 'Question not found' });
    if (!(await canAccessBatch(req.user, existing.rows[0].batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    const answered = await pool.query(
      'SELECT 1 FROM attempt_responses WHERE question_id = $1 LIMIT 1',
      [req.params.id]
    );
    if (answered.rows.length) {
      return res.status(409).json({ error: 'This question has been answered; it cannot be deleted.' });
    }
    await pool.query('DELETE FROM assessment_questions WHERE id = $1 AND tenant_id = $2', [
      req.params.id,
      tenantIdOf(req.user),
    ]);
    res.json({ message: 'Question deleted' });
  } catch (error) {
    console.error('Delete question error:', error);
    res.status(500).json({ error: 'Failed to delete question' });
  }
};

/** Bulk import a question bank from the client (CSV/XLSX parsed in the browser). */
exports.bulkAddQuestions = async (req, res) => {
  try {
    const { assessment_id, batch_id, course_id, questions } = req.body;
    if (!Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({ error: 'questions must be a non-empty array' });
    }
    if (questions.length > 500) return res.status(400).json({ error: 'Import up to 500 questions at a time' });

    let scopeBatchId = batch_id || null;
    if (assessment_id) {
      const a = await loadAssessment(assessment_id);
      if (!a) return res.status(404).json({ error: 'Assessment not found' });
      scopeBatchId = a.batch_id;
    }
    if (!(await canAccessBatch(req.user, scopeBatchId))) {
      return res.status(403).json({ error: 'You are not assigned to this batch', code: 'OUT_OF_SCOPE' });
    }

    // Imported rows keep the pasted order: append below whatever is on the
    // paper already.
    let baseOrder = 0;
    if (assessment_id) {
      const maxRow = await pool.query(
        'SELECT COALESCE(MAX(sort_order), 0)::int AS m FROM assessment_questions WHERE assessment_id = $1::int',
        [assessment_id]
      );
      baseOrder = maxRow.rows[0].m;
    }

    const rows = [];
    const errors = [];
    const seen = new Map();

    // Everything already on the target, before inserting anything, so a re-paste
    // of the same sheet reports "already there" per row instead of doubling the
    // paper. `allow_duplicate` opts out of both the DB check and the in-sheet
    // check.
    const fingerprints = [...new Set(
      questions.map((raw) => fingerprintText(raw && raw.question_text)).filter(Boolean)
    )];
    const existing = !fingerprints.length || req.body.allow_duplicate === true
      ? new Set()
      : await existingFingerprints(pool, {
        req, fingerprints, assessmentId: assessment_id || null,
      });

    let slot = 0;
    questions.forEach((raw, idx) => {
      const check = validateQuestionPayload(raw);
      if (check.error) { errors.push({ row: idx + 1, error: check.error }); return; }
      if (!check.value.question_text) { errors.push({ row: idx + 1, error: 'question_text is required' }); return; }
      const q = check.value;
      const fp = fingerprintText(q.question_text);
      if (existing.has(fp)) {
        errors.push({ row: idx + 1, error: 'Already exists in this target — skipped (resend with allow_duplicate to force)', code: 'DUPLICATE_QUESTION' });
        return;
      }
      if (seen.has(fp)) {
        errors.push({ row: idx + 1, error: `Same text as row ${seen.get(fp)} — skipped`, code: 'DUPLICATE_QUESTION' });
        return;
      }
      seen.set(fp, idx + 1);
      rows.push([assessment_id || null, scopeBatchId, course_id || null, q.subject, q.chapter, q.difficulty,
        q.bloom_level, q.question_text, JSON.stringify(q.options), JSON.stringify(q.correct_options),
        q.answer_type, q.explanation_text, q.explanation_media_url, q.marks, q.negative_marks,
        q.time_seconds, q.status, req.user.id, tenantIdOf(req.user),
        q.section_name, q.is_shared, fp, assessment_id ? baseOrder + slot : null]);
      slot += 1;
    });

    if (!rows.length) return res.status(400).json({ error: 'No valid questions', imported: 0, errors });

    const placeholders = rows.map((_, i) => {
      const b = i * 23;
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9}::jsonb,$${b + 10}::jsonb,$${b + 11},$${b + 12},$${b + 13},$${b + 14},$${b + 15},$${b + 16},$${b + 17},$${b + 18},$${b + 19},$${b + 20},$${b + 21},$${b + 22},$${b + 23})`;
    }).join(',');
    const flat = rows.flat();

    const inserted = await pool.query(
      `INSERT INTO assessment_questions
         (assessment_id, batch_id, course_id, subject, chapter, difficulty, bloom_level,
          question_text, options, correct_options, answer_type, explanation_text,
          explanation_media_url, marks, negative_marks, time_seconds, status, created_by, tenant_id,
          section_name, is_shared, text_fingerprint, sort_order)
       VALUES ${placeholders} RETURNING id`,
      flat
    );

    res.status(201).json({ imported: inserted.rows.length, skipped: errors.length, errors });
  } catch (error) {
    console.error('Bulk import questions error:', error);
    res.status(500).json({ error: 'Failed to import questions' });
  }
};

// ── bank browsing helpers for the paper composer ─────────────────────────────

/**
 * Facets for the picker: the subjects/chapters that actually exist in the pile
 * this teacher can reach, so the filter row is a dropdown instead of a text box
 * the teacher has to remember the exact spelling of.
 */
exports.getQuestionFacets = async (req, res) => {
  try {
    const params = [];
    const vis = bankVisibilitySql(req, params, 'q');
    // Kept as its own placeholder rather than reusing the visibility one, so
    // the numbering cannot drift when that helper changes.
    params.push(req.user.id);
    const uid = `$${params.length}::int`;
    const r = await pool.query(
      `SELECT q.subject, q.chapter, q.difficulty, q.answer_type, q.is_shared,
              (q.created_by = ${uid}) AS mine,
              COUNT(*)::int AS c
         FROM assessment_questions q
        WHERE q.assessment_id IS NULL AND ${vis}
        GROUP BY 1, 2, 3, 4, 5, 6`,
      params
    );

    const subjects = new Map();
    const chapters = new Map();
    const difficulty = { easy: 0, medium: 0, hard: 0 };
    const answer_type = { single: 0, multiple: 0 };
    let mine = 0;
    let shared = 0;
    let total = 0;

    for (const row of r.rows) {
      const c = row.c;
      total += c;
      if (row.mine) mine += c;
      if (row.is_shared) shared += c;
      if (difficulty[row.difficulty] !== undefined) difficulty[row.difficulty] += c;
      if (answer_type[row.answer_type] !== undefined) answer_type[row.answer_type] += c;
      if (row.subject) subjects.set(row.subject, (subjects.get(row.subject) || 0) + c);
      if (row.chapter) chapters.set(row.chapter, (chapters.get(row.chapter) || 0) + c);
    }

    const toList = (map) => [...map.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

    res.json({
      total,
      mine,
      shared,
      subjects: toList(subjects).slice(0, 120),
      chapters: toList(chapters).slice(0, 200),
      difficulty,
      answer_type,
    });
  } catch (error) {
    console.error('Question facets error:', error);
    res.status(500).json({ error: 'Failed to load question facets' });
  }
};

/**
 * Pick questions FROM the bank INTO a paper — the "reuse before retype" path.
 *
 * The bank row is never moved or consumed: the paper gets a copy, tagged with
 * `origin_question_id` so the lineage survives and so picking the same item
 * twice is detectable rather than accidental. The bank item stays in the bank
 * for the next paper.
 *
 * Scope: `canAccessBatch` on the target paper's batch (403 otherwise, as it
 * must be), and the source items are filtered by exactly the same
 * `bankVisibilitySql` rule the browser uses — a teacher cannot compose a paper
 * out of a question they could not list, and another tenant's ids come back as
 * `not_visible` because they never existed for this caller.
 */
exports.attachBankQuestions = async (req, res) => {
  const client = await pool.connect();
  try {
    const assessment = await loadAssessment(req.params.id);
    if (!assessment) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await canAccessBatch(req.user, assessment.batch_id))) {
      return res.status(403).json({ error: 'You are not assigned to this batch', code: 'OUT_OF_SCOPE' });
    }

    const requested = Array.isArray(req.body.question_ids)
      ? [...new Set(req.body.question_ids.map((v) => parseInt(v, 10)).filter(Number.isInteger))]
      : [];
    if (!requested.length) return res.status(400).json({ error: 'question_ids must be a non-empty array' });
    if (requested.length > 200) return res.status(400).json({ error: 'Pick up to 200 questions at a time' });

    // Same evidence rule as editing a question: once anyone has sat the paper,
    // its composition is frozen.
    const att = await client.query(
      'SELECT COUNT(*)::int AS c FROM assessment_attempts WHERE assessment_id = $1::int',
      [assessment.id]
    );
    if (att.rows[0].c > 0) {
      return res.status(409).json({ error: 'This paper already has attempts; its question set cannot be changed.' });
    }

    const section = String(req.body.section_name || '').trim().slice(0, 80) || null;
    const forceStatus = req.body.publish === true ? 'published' : null;

    await client.query('BEGIN');

    const visParams = [requested];
    const vis = bankVisibilitySql(req, visParams, 'q');
    const found = await client.query(
      `SELECT q.* FROM assessment_questions q
        WHERE q.id = ANY($1::int[]) AND ${vis}`,
      visParams
    );
    const byId = new Map(found.rows.map((q) => [q.id, q]));
    const notVisible = requested.filter((id) => !byId.has(id));

    const onPaper = await client.query(
      `SELECT origin_question_id,
              COALESCE(text_fingerprint,
                       md5(lower(regexp_replace(question_text, '\\s+', ' ', 'g')))) AS fp
         FROM assessment_questions WHERE assessment_id = $1::int`,
      [assessment.id]
    );
    const usedOrigins = new Set(onPaper.rows.map((r) => r.origin_question_id).filter((v) => v != null));
    const usedFps = new Set(onPaper.rows.map((r) => r.fp));

    const maxRow = await client.query(
      'SELECT COALESCE(MAX(sort_order), 0)::int AS m FROM assessment_questions WHERE assessment_id = $1::int',
      [assessment.id]
    );
    let nextOrder = maxRow.rows[0].m;

    const toInsert = [];
    const already = [];
    for (const id of requested) {
      const q = byId.get(id);
      if (!q) continue;
      const fp = q.text_fingerprint
        || fingerprintText(q.question_text);
      if (usedOrigins.has(id) || usedFps.has(fp)) { already.push(id); continue; }
      nextOrder += 1;
      toInsert.push([q, nextOrder]);
      usedOrigins.add(id);
      usedFps.add(fp);
    }

    if (!toInsert.length) {
      await client.query('COMMIT');
      return res.json({
        attached: 0, skipped_already: already, not_visible: notVisible,
        message: already.length ? 'Already on this paper' : 'Nothing to attach',
      });
    }

    const cols = ['assessment_id', 'batch_id', 'course_id', 'subject', 'chapter', 'difficulty', 'bloom_level',
      'question_text', 'options', 'correct_options', 'answer_type', 'explanation_text', 'explanation_media_url',
      'marks', 'negative_marks', 'time_seconds', 'status', 'created_by', 'tenant_id', 'section_name',
      'is_shared', 'text_fingerprint', 'sort_order', 'origin_question_id'];
    const perRow = cols.length;
    const values = [];
    const flat = [];
    toInsert.forEach(([q, order], i) => {
      const b = i * perRow;
      values.push(`(${cols.map((c, j) => (c === 'options' || c === 'correct_options'
        ? `$${b + j + 1}::jsonb` : `$${b + j + 1}`)).join(',')})`);
      flat.push(
        assessment.id, assessment.batch_id, q.course_id ?? assessment.course_id, q.subject, q.chapter,
        q.difficulty, q.bloom_level, q.question_text, JSON.stringify(q.options), JSON.stringify(q.correct_options),
        q.answer_type, q.explanation_text, q.explanation_media_url, q.marks, q.negative_marks, q.time_seconds,
        forceStatus || q.status, req.user.id, tenantIdOf(req.user), section || q.section_name,
        false, q.text_fingerprint || fingerprintText(q.question_text), order, q.id);
    });

    const inserted = await client.query(
      `INSERT INTO assessment_questions (${cols.join(', ')})
       VALUES ${values.join(',')} RETURNING *`,
      flat
    );

    await client.query('COMMIT');
    res.status(201).json({
      attached: inserted.rows.length,
      skipped_already: already,
      not_visible: notVisible,
      questions: inserted.rows.map(authorViewOfQuestion),
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Attach bank questions error:', error);
    res.status(500).json({ error: 'Failed to add bank questions to the paper' });
  } finally {
    client.release();
  }
};

/**
 * Section grouping and printed order for a paper. The whole list is sent in
 * the order the teacher wants; anything omitted keeps its current position.
 * Frozen once the paper has been sat, exactly like a question edit.
 */
exports.reorderPaperQuestions = async (req, res) => {
  const client = await pool.connect();
  try {
    const assessment = await loadAssessment(req.params.id);
    if (!assessment) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await canAccessBatch(req.user, assessment.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    const order = Array.isArray(req.body.order) ? req.body.order : [];
    if (!order.length) return res.status(400).json({ error: 'order must be a non-empty array' });
    if (order.length > 500) return res.status(400).json({ error: 'Re-order at most 500 questions at a time' });
    const entries = order.map((o) => ({
      id: parseInt(o && o.id, 10),
      section_name: String((o && o.section_name) || '').trim().slice(0, 80) || null,
    }));
    if (entries.some((e) => !Number.isInteger(e.id) || e.id <= 0)) {
      return res.status(400).json({ error: 'Every order entry needs a numeric id' });
    }

    const att = await client.query(
      'SELECT COUNT(*)::int AS c FROM assessment_attempts WHERE assessment_id = $1::int',
      [assessment.id]
    );
    if (att.rows[0].c > 0) {
      return res.status(409).json({ error: 'This paper already has attempts; its order cannot be changed.' });
    }

    await client.query('BEGIN');

    // Ownership check, not just a scope check: a caller must not re-order
    // another paper's questions through this paper's id.
    const ids = entries.map((e) => e.id);
    const owned = await client.query(
      `SELECT id, COALESCE(section_name, '') AS section_name
         FROM assessment_questions
        WHERE assessment_id = $1::int AND tenant_id = $2::int AND id = ANY($3::int[])`,
      [assessment.id, tenantIdOf(req.user), ids]
    );
    if (owned.rows.length !== ids.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Some questions do not belong to this paper' });
    }

    let position = 0;
    for (const entry of entries) {
      position += 1;
      await client.query(
        `UPDATE assessment_questions
            SET sort_order = $1::int, section_name = $2::text, updated_at = NOW()
          WHERE id = $3::int AND assessment_id = $4::int AND tenant_id = $5::int`,
        [position, entry.section_name, entry.id, assessment.id, tenantIdOf(req.user)]
      );
    }

    await client.query('COMMIT');
    const rows = await pool.query(
      'SELECT id, section_name, sort_order FROM assessment_questions WHERE assessment_id = $1::int ORDER BY COALESCE(sort_order, id), id',
      [assessment.id]
    );
    res.json({ message: 'Order saved', questions: rows.rows });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Reorder paper questions error:', error);
    res.status(500).json({ error: 'Failed to save the paper order' });
  } finally {
    client.release();
  }
};

/**
 * Sum of a paper's marks. Derived from the questions, never stored, so the
 * figure a teacher publishes with is the figure the paper is actually worth.
 */
async function paperTotals(db, assessmentId) {
  const r = await db.query(
    `SELECT COUNT(*)::int AS question_count,
            COALESCE(SUM(marks), 0)::numeric AS total_marks,
            COALESCE(SUM(negative_marks), 0)::numeric AS total_negative,
            COUNT(*) FILTER (WHERE status = 'published')::int AS published_count,
            COALESCE(MAX(time_seconds), 0)::int AS slowest_seconds
       FROM assessment_questions WHERE assessment_id = $1::int`,
    [assessmentId]
  );
  const t = r.rows[0];
  return {
    question_count: t.question_count,
    published_count: t.published_count,
    total_marks: Number(t.total_marks),
    total_negative: Number(t.total_negative),
    slowest_seconds: t.slowest_seconds,
  };
}

/**
 * Publish the paper itself (this is not publishing marks — that stays
 * `publish-results`, and marks stay hidden until a teacher runs it).
 *
 * Refuses an empty paper, refuses a paper with no published questions unless
 * the teacher asks for its drafts to be published as part of this act, and
 * refuses to reopen a closed paper that has already been sat.
 */
exports.publishPaper = async (req, res) => {
  const client = await pool.connect();
  try {
    const assessment = await loadAssessment(req.params.id);
    if (!assessment) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await canAccessBatch(req.user, assessment.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    const totals = await paperTotals(client, assessment.id);
    if (!totals.question_count) {
      return res.status(400).json({ error: 'Add questions before publishing this paper' });
    }

    const att = await client.query(
      'SELECT COUNT(*)::int AS c FROM assessment_attempts WHERE assessment_id = $1::int',
      [assessment.id]
    );
    if (att.rows[0].c > 0 && ['closed', 'archived'].includes(assessment.status)) {
      return res.status(409).json({ error: 'This paper is closed and has been sat; it cannot be reopened.' });
    }

    // A paper whose window has already gone by cannot be published as open —
    // startAttempt would 403 every student who tried it, and the teacher would
    // be told it is live. Say so here instead.
    if (new Date(assessment.ends_at) <= new Date()) {
      return res.status(400).json({
        error: 'The open window for this paper has already passed. Set a future closing time first.',
        ends_at: assessment.ends_at,
      });
    }

    await client.query('BEGIN');

    if (req.body.publish_questions !== false && totals.published_count < totals.question_count) {
      await client.query(
        `UPDATE assessment_questions SET status = 'published', updated_at = NOW()
          WHERE assessment_id = $1::int AND tenant_id = $2::int AND status <> 'published'`,
        [assessment.id, tenantIdOf(req.user)]
      );
    }

    const recheck = await paperTotals(client, assessment.id);
    if (!recheck.published_count) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'No published questions on this paper yet' });
    }

    const now = new Date();
    const status = new Date(assessment.starts_at) <= now ? 'active' : 'scheduled';
    const updated = await client.query(
      `UPDATE assessments
          SET status = $2::varchar, updated_at = NOW()
        WHERE id = $1::int AND tenant_id = $3::int
        RETURNING *`,
      [assessment.id, status, tenantIdOf(req.user)]
    );

    await client.query('COMMIT');
    res.json({
      assessment: updated.rows[0],
      totals: { ...recheck, duration_minutes: updated.rows[0].duration_minutes, status },
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Publish paper error:', error);
    res.status(500).json({ error: 'Failed to publish the paper' });
  } finally {
    client.release();
  }
};

// ── delivery ─────────────────────────────────────────────────────────────────

exports.startAttempt = async (req, res) => {
  const client = await pool.connect();
  try {
    const assessment = await loadAssessment(req.params.id);
    if (!assessment) return res.status(404).json({ error: 'Assessment not found' });
    if (req.user.role !== 'student' && !req.user.is_demo) {
      return res.status(403).json({ error: 'Only students sit papers' });
    }
    if (!(await canAccessBatch(req.user, assessment.batch_id))) {
      return res.status(403).json({ error: 'Not enrolled in this batch', code: 'OUT_OF_SCOPE' });
    }
    const now = new Date();
    if (now < new Date(assessment.starts_at) || now > new Date(assessment.ends_at)) {
      return res.status(403).json({ error: 'This test is not open right now', window: { starts_at: assessment.starts_at, ends_at: assessment.ends_at } });
    }

    // A paper scheduled for the future used to stay 'scheduled' forever because
    // nothing promoted it. The cron now does, and this lazy promotion makes a
    // seconds-old window work even between ticks.
    if (assessment.status === 'scheduled') {
      await pool.query(
        `UPDATE assessments SET status = 'active', updated_at = NOW()
          WHERE id = $1 AND tenant_id = $2 AND status = 'scheduled'`,
        [assessment.id, tenantIdOf(req.user)]
      );
      assessment.status = 'active';
    }
    if (assessment.status !== 'active') {
      return res.status(403).json({ error: 'This test is not accepting attempts right now' });
    }

    await client.query('BEGIN');

    const enrollment = await client.query(
      `SELECT access_status, status FROM batch_students
        WHERE batch_id = $1 AND student_id = $2 AND status = 'active'
        FOR UPDATE`,
      [assessment.batch_id, req.user.id]
    );
    if (!enrollment.rows.length || enrollment.rows[0].access_status === 'locked') {
      await client.query('ROLLBACK');
      return res.status(403).json({
        error: 'Access is locked. Clear your dues to take tests.', code: 'ACCESS_LOCKED',
      });
    }

    const prior = await client.query(
      `SELECT COUNT(*)::int AS c FROM assessment_attempts
        WHERE assessment_id = $1 AND student_id = $2 AND status <> 'voided'`,
      [assessment.id, req.user.id]
    );
    const attemptNumber = prior.rows[0].c + 1;
    if (attemptNumber > assessment.max_attempts_per_student) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: `You have used all ${assessment.max_attempts_per_student} attempt(s)` });
    }

    // Resume an in-progress attempt instead of creating a parallel one.
    const open = await client.query(
      `SELECT * FROM assessment_attempts
        WHERE assessment_id = $1 AND student_id = $2 AND status = 'in_progress'
        ORDER BY id DESC LIMIT 1`,
      [assessment.id, req.user.id]
    );
    if (open.rows.length) {
      await client.query('COMMIT');
      return res.json(await buildAttemptPayload(open.rows[0], assessment, true));
    }

    // Freeze the paper: per-student draw when question_count is set, else all
    // in the author's PaperBuilder order (COALESCE(sort_order, id), id).
    const bank = await pool.query(
      `SELECT id FROM assessment_questions
        WHERE ${assessment.question_count
          ? 'assessment_id = $1 OR (assessment_id IS NULL AND batch_id = $2)'
          : 'assessment_id = $1'}
          AND status = 'published'
        ORDER BY COALESCE(sort_order, id), id`,
      assessment.question_count ? [assessment.id, assessment.batch_id] : [assessment.id]
    );
    if (!bank.rows.length) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'No published questions on this paper yet' });
    }

    const rng = makeRng(Number(assessment.id) * 1000003 + req.user.id * 97 + attemptNumber);
    const ids = bank.rows.map((r) => r.id);
    let picked = assessment.question_count ? shuffledCopy(ids, rng).slice(0, assessment.question_count) : ids;
    const order = assessment.shuffle_questions ? shuffledCopy(picked, rng) : picked;
    // An attempt can never outlive the paper's window: a 60-minute paper
    // opened 10 minutes before it closes is a 10-minute attempt.
    const deadline = new Date(Math.min(
      now.getTime() + assessment.duration_minutes * 60000,
      new Date(assessment.ends_at).getTime()
    ));

    const created = await client.query(
      `INSERT INTO assessment_attempts
         (assessment_id, student_id, tenant_id, attempt_number, question_order, deadline_at, device_id, ip_address, device_token_hash)
       VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9) RETURNING *`,
      [assessment.id, req.user.id, tenantIdOf(req.user), attemptNumber, JSON.stringify(order), deadline.toISOString(),
        req.body?.device_id || null, req.ip || null, presentedDeviceHash(req)]
    );

    await client.query('COMMIT');
    res.status(201).json(await buildAttemptPayload(created.rows[0], assessment, false));
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});

    // A DOUBLE-TAP on "Start" (or a retried request) can make two concurrent
    // transactions count the same number of prior sittings, so both try to
    // insert the same attempt_number. The UNIQUE
    // (assessment_id, student_id, attempt_number) constraint catches it — and
    // the loser used to answer the student with a raw 500 "Failed to start the
    // attempt", when the correct outcome is to RESUME the attempt the winner
    // just created.
    //
    // So the unique violation is handled as the same case as the "there is
    // already an open attempt" branch above.
    if (error && (error.code === '23505' || /duplicate key|unique/i.test(String(error.message)))) {
      try {
        const existing = await pool.query(
          `SELECT * FROM assessment_attempts
            WHERE assessment_id = $1 AND student_id = $2 AND status = 'in_progress'
            ORDER BY id DESC LIMIT 1`,
          [req.params.id, req.user.id]
        );
        if (existing.rows.length) {
          return res.json(await buildAttemptPayload(existing.rows[0], assessment, true));
        }
      } catch (resumeErr) {
        console.error('Could not resume the concurrent attempt:', resumeErr.message);
      }
    }

    console.error('Start attempt error:', error);
    res.status(500).json({ error: 'Failed to start the attempt' });
  } finally {
    client.release();
  }
};

/** Assemble what a student is allowed to hold for an in-flight attempt. */
async function buildAttemptPayload(attempt, assessment, resumed) {
  const ids = Array.isArray(attempt.question_order) ? attempt.question_order : [];
  if (!ids.length) {
    return { attempt: { id: attempt.id, status: attempt.status }, assessment, questions: [], resumed };
  }

  const rows = await pool.query(
    `SELECT * FROM assessment_questions WHERE id = ANY($1::int[])`,
    [ids]
  );
  const byId = new Map(rows.rows.map((q) => [q.id, q]));

  const rng = makeRng(attempt.id * 31 + 7);
  const questions = ids
    .map((id) => byId.get(id))
    .filter(Boolean)
    .map((q) => studentViewOfQuestion(
      q,
      assessment.shuffle_options ? shuffledCopy(q.options.map((_, i) => i), rng) : q.options.map((_, i) => i)
    ));

  const saved = await pool.query(
    'SELECT question_id, selected_options, marked_for_review FROM attempt_responses WHERE attempt_id = $1',
    [attempt.id]
  );

  // Hydrate persisted proctoring strike count so refreshing the browser cannot
  // reset a student's warning counter. Safe on mock DBs used by unit tests.
  let integrityStrikes = 0;
  if (assessment.integrity_enabled) {
    try {
      const strikeRes = await pool.query(
        `SELECT COUNT(*)::int AS c FROM assessment_integrity_events
          WHERE attempt_id = $1
            AND event_type IN ('tab_hidden', 'window_blur', 'fullscreen_exit', 'copy', 'paste')`,
        [attempt.id]
      );
      integrityStrikes = strikeRes.rows[0]?.c || 0;
    } catch {
      integrityStrikes = 0;
    }
  }

  return {
    attempt: {
      id: attempt.id,
      attempt_number: attempt.attempt_number,
      started_at: attempt.started_at,
      deadline_at: attempt.deadline_at,
      seconds_left: Math.max(0, Math.floor((new Date(attempt.deadline_at) - Date.now()) / 1000)),
      status: attempt.status,
      integrity_strikes: integrityStrikes,
    },
    assessment: {
      id: assessment.id, title: assessment.title, duration_minutes: assessment.duration_minutes,
      passing_percent: Number(assessment.passing_percent), total_questions: questions.length,
      shuffle_options: assessment.shuffle_options,
      integrity_enabled: Boolean(assessment.integrity_enabled),
      max_integrity_strikes: 3,
    },
    answers: Object.fromEntries(saved.rows.map((r) => [r.question_id, r.selected_options])),
    review_ids: saved.rows.filter((r) => r.marked_for_review).map((r) => Number(r.question_id)),
    questions,
    resumed,
  };
}

exports.getMyAttempt = async (req, res) => {
  try {
    const attemptRes = await pool.query(
      `SELECT at.*, a.batch_id FROM assessment_attempts at
         JOIN assessments a ON a.id = at.assessment_id
        WHERE at.id = $1 AND at.student_id = $2`,
      [req.params.attemptId, req.user.id]
    );
    if (!attemptRes.rows.length) return res.status(404).json({ error: 'Attempt not found' });
    const row = attemptRes.rows[0];
    const wrongDevice = attemptDeviceProblem(row, req);
    if (wrongDevice) return res.status(403).json({ error: wrongDevice.error, code: 'EXAM_DEVICE_CHANGED' });
    const assessment = await loadAssessment(row.assessment_id);
    res.json(await buildAttemptPayload(row, assessment, true));
  } catch (error) {
    console.error('Get attempt error:', error);
    res.status(500).json({ error: 'Failed to load attempt' });
  }
};

/** Autosave. Cheap enough to fire per question, and the server keeps the clock. */
exports.saveResponse = async (req, res) => {
  try {
    const { question_id, selected_options, time_spent_seconds, marked_for_review } = req.body;
    const attemptRes = await pool.query(
      `SELECT at.*, a.marks_per_correct, a.negative_marks, a.partial_credit_for_multiple
         FROM assessment_attempts at JOIN assessments a ON a.id = at.assessment_id
        WHERE at.id = $1 AND at.student_id = $2`,
      [req.params.attemptId, req.user.id]
    );
    if (!attemptRes.rows.length) return res.status(404).json({ error: 'Attempt not found' });
    const attempt = attemptRes.rows[0];

    const wrongDevice = attemptDeviceProblem(attempt, req);
    if (wrongDevice) return res.status(403).json({ error: wrongDevice.error, code: 'EXAM_DEVICE_CHANGED' });

    if (attempt.status !== 'in_progress') return res.status(409).json({ error: 'Attempt already submitted' });
    if (new Date() > new Date(attempt.deadline_at)) {
      return res.status(409).json({ error: 'Time limit exceeded — the attempt must be submitted', expired: true });
    }
    const order = Array.isArray(attempt.question_order) ? attempt.question_order : [];
    if (!order.includes(Number(question_id))) return res.status(403).json({ error: 'Question is not on this paper' });

    const selected = Array.isArray(selected_options) ? [...new Set(selected_options.map(Number))] : [];
    if (selected.some((i) => !Number.isInteger(i) || i < 0 || i > 7)) {
      return res.status(400).json({ error: 'selected_options must be option indexes' });
    }

    const reviewFlag = marked_for_review === undefined ? null : Boolean(marked_for_review);
    await pool.query(
      `INSERT INTO attempt_responses (attempt_id, question_id, tenant_id, selected_options, time_spent_seconds, marked_for_review, answered_at)
       VALUES ($1,$2,$3,$4::jsonb,$5,COALESCE($6, false),NOW())
       ON CONFLICT (attempt_id, question_id)
       DO UPDATE SET selected_options = EXCLUDED.selected_options,
                     time_spent_seconds = COALESCE(attempt_responses.time_spent_seconds, 0) + EXCLUDED.time_spent_seconds,
                     marked_for_review = COALESCE($6, attempt_responses.marked_for_review),
                     answered_at = NOW()`,
      [attempt.id, question_id, attempt.tenant_id, JSON.stringify(selected), Math.max(0, parseInt(time_spent_seconds, 10) || 0), reviewFlag]
    );

    const saved = await pool.query(
      `SELECT COUNT(*)::int AS answered FROM attempt_responses
        WHERE attempt_id = $1 AND selected_options <> '[]'::jsonb`,
      [attempt.id]
    );

    res.json({ saved: true, answered: saved.rows[0].answered, of: order.length });
  } catch (error) {
    console.error('Save response error:', error);
    res.status(500).json({ error: 'Failed to save answer' });
  }
};

/**
 * Pure marking core — no database, no clock. Negative marking, multi-correct
 * partial credit and the unanswered case all live here so they can be tested
 * directly; gradeAttempt() is only its persistence wrapper.
 *
 * All arithmetic is in integer hundredths (utils/money) so 0.25-mark penalties
 * never drift through float addition.
 */
function scoreResponses({ order, questionsById, answers, policy }) {
  let scoreH = 0;
  let maxH = 0;
  let correct = 0;
  let wrong = 0;
  let unanswered = 0;
  const graded = [];

  for (const qid of order) {
    const q = questionsById.get(Number(qid));
    if (!q) continue;

    const qMarks = toPaise(q.marks ?? policy.defaultMarks);
    const qNegative = toPaise(q.negative_marks ?? policy.defaultNegative);
    maxH += qMarks;

    const selected = answers.get(Number(qid));
    if (!Array.isArray(selected) || selected.length === 0) {
      unanswered++;
      graded.push({ question_id: q.id, is_correct: false, marksH: 0 });
      continue;
    }

    const key = (q.correct_options || []).map(Number);
    const fullMark = key.length > 0 && sameIndexSet(selected, key);

    let marksH = 0;
    if (fullMark) {
      correct++;
      marksH = qMarks;
    } else if (q.answer_type === 'multiple' && policy.partialCreditForMultiple) {
      const chosen = [...new Set(selected.map(Number))];
      const right = chosen.filter((c) => key.includes(c)).length;
      const wrongPicks = chosen.length - right;
      // Pro-rata on the keys actually hit, minus the penalty for each wrong
      // pick, bounded by the question: never more than full marks and never
      // worse than its own negative-mark value. The old floor of zero let
      // three wrong picks subtract three times the penalty from a single
      // question.
      marksH = Math.max(
        -qNegative,
        Math.min(qMarks, Math.round((right / key.length) * qMarks) - wrongPicks * qNegative)
      );
      if (marksH > 0) correct++; else wrong++;
    } else {
      wrong++;
      marksH = -qNegative;
    }

    scoreH += marksH;
    graded.push({ question_id: q.id, is_correct: fullMark, marksH });
  }

  return { scoreH, maxH, correct, wrong, unanswered, graded };
}

/**
 * Grade an attempt. Server-side only, idempotent, and honest about negative
 * marking: a wrong answer subtracts, and the raw total may go below zero (the
 * standard JEE/NEET convention) while the percentage floor is 0.
 */
async function gradeAttempt(client, attemptId) {
  const attemptRes = await client.query(
    `SELECT at.*, a.marks_per_correct, a.negative_marks, a.partial_credit_for_multiple, a.passing_percent
       FROM assessment_attempts at JOIN assessments a ON a.id = at.assessment_id
      WHERE at.id = $1 FOR UPDATE`,
    [attemptId]
  );
  if (!attemptRes.rows.length) throw Object.assign(new Error('attempt not found'), { status: 404 });
  const attempt = attemptRes.rows[0];

  const questions = await client.query(
    `SELECT q.id, q.options, q.correct_options, q.answer_type, q.marks, q.negative_marks
       FROM assessment_questions q WHERE q.id = ANY($1::int[])`,
    [attempt.question_order]
  );
  const responses = await client.query(
    'SELECT question_id, selected_options FROM attempt_responses WHERE attempt_id = $1',
    [attempt.id]
  );

  const scored = scoreResponses({
    order: attempt.question_order,
    questionsById: new Map(questions.rows.map((q) => [q.id, q])),
    answers: new Map(responses.rows.map((r) => [r.question_id, r.selected_options])),
    policy: {
      defaultMarks: attempt.marks_per_correct,
      defaultNegative: attempt.negative_marks,
      partialCreditForMultiple: attempt.partial_credit_for_multiple,
    },
  });

  const { scoreH, maxH, correct, wrong, unanswered, graded } = scored;

  // One set-based write for the whole paper instead of one UPDATE per question.
  // The VALUES are built from the pure marking core, so marks, negative marking
  // and the unanswered case are unchanged; re-grading the same attempt writes
  // the same marks (idempotent) and every response is still matched by its
  // (attempt_id, question_id) key.
  if (graded.length) {
    const marks = graded.map((g) => ({
      question_id: g.question_id,
      is_correct: g.is_correct,
      marks_awarded: fromPaise(g.marksH).toFixed(2),
    }));
    await client.query(
      `UPDATE attempt_responses ar
          SET is_correct = v.is_correct, marks_awarded = v.marks_awarded
         FROM jsonb_to_recordset($1::jsonb) AS v(
                question_id int, is_correct boolean, marks_awarded numeric)
        WHERE ar.attempt_id = $2 AND ar.question_id = v.question_id`,
      [JSON.stringify(marks), attempt.id]
    );
  }

  const duration = Math.max(0, Math.round((Date.now() - new Date(attempt.started_at)) / 1000));

  await client.query(
    `UPDATE assessment_attempts
        SET status = 'submitted', submitted_at = NOW(), raw_score = $1, max_score = $2,
            correct_count = $3, wrong_count = $4, unanswered_count = $5, time_spent_seconds = $6
      WHERE id = $7`,
    [fromPaise(scoreH).toFixed(2), fromPaise(maxH).toFixed(2), correct, wrong, unanswered, duration, attempt.id]
  );

  return { attempt, scoreH, maxH, correct, wrong, unanswered };
}

exports.submitAttempt = async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const attemptRes = await client.query(
      `SELECT at.*, a.id AS aid FROM assessment_attempts at
         JOIN assessments a ON a.id = at.assessment_id
        WHERE at.id = $1 AND at.student_id = $2 FOR UPDATE OF at`,
      [req.params.attemptId, req.user.id]
    );
    if (!attemptRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Attempt not found' });
    }
    const attempt = attemptRes.rows[0];

    // Deliberately NOT a block. Reading and answering are pinned to the starting
    // device, but a student whose laptop died mid-paper must still be able to
    // hand in on a phone. Refusing here destroys work and creates an appeal the
    // institute cannot answer; submitting with a flag lets the teacher judge it.
    const switched = Boolean(attemptDeviceProblem(attempt, req));
    if (switched) {
      console.warn(`[exam-device] attempt ${attempt.id} submitted from a device other than the one it started on`);
    }

    if (attempt.status === 'submitted' || attempt.status === 'auto_submitted') {
      await client.query('COMMIT');
      return res.json({ already_submitted: true, attempt_id: attempt.id, score: attempt.raw_score });
    }
    if (attempt.status !== 'in_progress') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: 'Attempt is not active' });
    }

    const graceSeconds = parseInt(await getSetting('assessment_late_grace_seconds', String(LATE_GRACE_DEFAULT_SECONDS)), 10);
    const late = Date.now() > new Date(attempt.deadline_at).getTime() + graceSeconds * 1000;
    const terminatedForViolation = req.body?.auto_reason === 'integrity_violation';

    const graded = await gradeAttempt(client, attempt.id);
    if (late || terminatedForViolation) {
      await client.query(
        `UPDATE assessment_attempts
            SET auto_submitted_at = NOW(),
                status = CASE WHEN $2 THEN 'auto_submitted' ELSE status END
          WHERE id = $1`,
        [attempt.id, terminatedForViolation]
      );
    }

    const maxH = graded.maxH || 1;
    const pct = Math.max(0, Math.min(100, (graded.scoreH / maxH) * 100));
    const passing = Number(attempt.passing_percent || 33);
    const outcome = pct >= passing ? 'pass' : 'fail';
    const resultVisible = Boolean(attempt.results_published_at);

    await client.query('COMMIT');
    res.json({
      submitted: true,
      attempt_id: attempt.id,
      score: fromPaise(graded.scoreH),
      max_score: fromPaise(graded.maxH),
      percentage: Number(pct.toFixed(2)),
      passing_percent: passing,
      outcome,
      correct: graded.correct,
      wrong: graded.wrong,
      unanswered: graded.unanswered,
      marked_late: late,
      terminated_for_violation: terminatedForViolation,
      termination_reason: terminatedForViolation ? 'integrity_violation' : null,
      // Handed to the client so a teacher reviewing the paper can be told the
      // submission did not come from the device that opened the paper.
      device_switched: switched,
      result_visible: resultVisible,
    });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Submit attempt error:', error);
    res.status(500).json({ error: 'Failed to submit attempt' });
  } finally {
    client.release();
  }
};

/** Cron-able: expire attempts whose deadline blew out without a submit. */
exports.expireStaleAttempts = async () => {
  const graceSeconds = parseInt(await getSetting('assessment_late_grace_seconds', String(LATE_GRACE_DEFAULT_SECONDS)), 10);
  const stale = await pool.query(
    `SELECT id FROM assessment_attempts
      WHERE status = 'in_progress'
        AND deadline_at < NOW() - make_interval(secs => $1::int)`,
    [graceSeconds * 2]
  );
  if (stale.rows.length === 0) return 0;

  const client = await pool.connect();
  let expired = 0;
  try {
    for (const row of stale.rows) {
      try {
        await client.query('BEGIN');
        await gradeAttempt(client, row.id);
        await client.query(
          `UPDATE assessment_attempts
              SET status = 'auto_submitted', auto_submitted_at = NOW(),
                  submitted_at = COALESCE(submitted_at, deadline_at)
            WHERE id = $1`,
          [row.id]
        );
        await client.query('COMMIT');
        expired++;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        console.error(`Auto-submit failed for attempt ${row.id}:`, err.message);
      }
    }
  } finally {
    client.release();
  }
  if (expired) console.log(`📝 auto-submitted ${expired} expired attempt(s)`);
  return expired;
};

// ── results, ranks, percentiles ──────────────────────────────────────────────

/**
 * Publish: snapshot the best attempt per student, then rank and percentile.
 * Percentile here = share of candidates who scored strictly lower, which is the
 * definition coaching institutes use in India (not the "≤" academic variant).
 */
exports.publishResults = async (req, res) => {
  const client = await pool.connect();
  try {
    const assessment = await loadAssessment(req.params.id);
    if (!assessment) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await canAccessBatch(req.user, assessment.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    await client.query('BEGIN');

    const best = await client.query(
      `SELECT DISTINCT ON (student_id)
               id, student_id, raw_score, max_score, time_spent_seconds
          FROM assessment_attempts
         WHERE assessment_id = $1 AND status IN ('submitted','auto_submitted')
         ORDER BY student_id, raw_score DESC, time_spent_seconds ASC, id ASC`,
      [assessment.id]
    );

    // Set-based equivalent of the old per-student loop: clear is_best on every
    // attempt of each student and set it on that student's chosen best attempt.
    // One statement for the whole cohort, same idempotent result on re-publish.
    if (best.rows.length) {
      const bestByStudent = best.rows.map((r) => ({ student_id: r.student_id, attempt_id: r.id }));
      await client.query(
        `UPDATE assessment_attempts a
            SET is_best = (a.id = v.attempt_id)
           FROM jsonb_to_recordset($1::jsonb) AS v(student_id int, attempt_id int)
          WHERE a.assessment_id = $2 AND a.student_id = v.student_id`,
        [JSON.stringify(bestByStudent), assessment.id]
      );
    }

    // best.rows comes back ordered by student_id, so it must be re-sorted by
    // score (tie-break: faster submission) before ranks mean anything.
    const ranked = best.rows.slice().sort((a, b) =>
      Number(b.raw_score) - Number(a.raw_score) ||
      Number(a.time_spent_seconds) - Number(b.time_spent_seconds) ||
      a.id - b.id);

    const total = ranked.length;
    const passing = Number(assessment.passing_percent);

    // Build every result row in memory, then write the whole cohort in one
    // statement. Ranks and percentiles use the same ranked list and the same
    // "strictly lower" rule as before; the conflict target keeps a re-publish
    // idempotent.
    if (total > 0) {
      let currentRank = 1;
      const resultRows = ranked.map((row, i) => {
        const prev = i > 0 ? ranked[i - 1] : null;
        if (prev && (toPaise(prev.raw_score) !== toPaise(row.raw_score) || Number(prev.time_spent_seconds) !== Number(row.time_spent_seconds))) {
          currentRank = i + 1;
        }
        const maxH = toPaise(row.max_score) || 1;
        const pct = Math.max(0, Math.min(100, (toPaise(row.raw_score) / maxH) * 100));
        // NTA-style percentile (scores <= yours / total * 100) so tied toppers get 100.00
        const leq = ranked.filter((o) => toPaise(o.raw_score) <= toPaise(row.raw_score)).length;
        return {
          assessment_id: assessment.id,
          student_id: row.student_id,
          tenant_id: assessment.tenant_id,
          attempt_id: row.id,
          score: row.raw_score,
          max_score: row.max_score,
          percentage: pct.toFixed(2),
          rank: currentRank,
          percentile: ((leq / total) * 100).toFixed(2),
          outcome: pct >= passing ? 'pass' : 'fail',
        };
      });

      await client.query(
        `INSERT INTO assessment_results
           (assessment_id, student_id, tenant_id, attempt_id, score, max_score, percentage, rank, percentile, outcome, computed_at)
         SELECT v.assessment_id, v.student_id, v.tenant_id, v.attempt_id, v.score, v.max_score,
                v.percentage, v.rank, v.percentile, v.outcome, NOW()
           FROM jsonb_to_recordset($1::jsonb) AS v(
                  assessment_id int, student_id int, tenant_id int, attempt_id int,
                  score numeric, max_score numeric, percentage numeric, rank int,
                  percentile numeric, outcome text)
         ON CONFLICT (assessment_id, student_id) DO UPDATE SET
           score = EXCLUDED.score, max_score = EXCLUDED.max_score, percentage = EXCLUDED.percentage,
           rank = EXCLUDED.rank, percentile = EXCLUDED.percentile, outcome = EXCLUDED.outcome,
           attempt_id = EXCLUDED.attempt_id, computed_at = NOW()`,
        [JSON.stringify(resultRows)]
      );
    }

    await client.query(
      `UPDATE assessments SET results_published_at = NOW(), status = 'closed', updated_at = NOW()
        WHERE id = $1 AND tenant_id = $2`,
      [assessment.id, assessment.tenant_id]
    );

    await client.query('COMMIT');

    // "When do the marks come out?" is asked more than any other question in an
    // Indian test series, and the publish button used to be silent. Read the
    // committed results back rather than reusing loop locals, so what a parent is
    // emailed is exactly what the portal shows.
    let mailed = 0;
    try {
      const { notify } = require('../services/notificationService');
      const published = await pool.query(
        `SELECT ar.student_id, u.name, u.email, ar.score, ar.max_score,
                ar.percentage, ar.rank, ar.percentile, ar.outcome
           FROM assessment_results ar
           JOIN users u ON u.id = ar.student_id AND u.tenant_id = ar.tenant_id
          WHERE ar.assessment_id = $1
          ORDER BY ar.rank ASC NULLS LAST
          LIMIT 500`,
        [assessment.id]
      );
      const batchRow = await pool.query('SELECT name FROM batches WHERE id = $1', [assessment.batch_id]);
      const batchName = batchRow.rows[0]?.name || null;

      for (const r of published.rows) {
        // eslint-disable-next-line no-await-in-loop
        const outcome = await notify({
          userId: r.student_id,
          tenantId: assessment.tenant_id,
          title: 'Result published',
          message: `${assessment.title}: ${r.score}/${r.max_score}, rank #${r.rank ?? '—'}.`,
          type: 'info',
          referenceId: assessment.id,
          referenceType: 'assessment',
          email: {
            template: 'test_results_published',
            to: r.email,
            data: {
              name: r.name,
              assessmentTitle: assessment.title,
              batchName,
              score: r.score,
              maxScore: r.max_score,
              percentage: r.percentage,
              rank: r.rank,
              percentile: r.percentile,
              totalStudents: total,
              outcome: r.outcome,
              resultsPath: '/dashboard/tests',
            },
          },
        });
        if (outcome?.ok) mailed++;
      }
    } catch (err) {
      // Results are published and visible regardless; a failed mail batch must
      // never turn a successful publish into a 500.
      console.error('[ASSESSMENT] result notifications failed:', err.message);
    }

    res.json({ published: true, students: total, assessment_id: assessment.id, notified: mailed });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Publish results error:', error);
    res.status(500).json({ error: 'Failed to publish results' });
  } finally {
    client.release();
  }
};

exports.getResults = async (req, res) => {
  try {
    const assessment = await loadAssessment(req.params.id);
    if (!assessment) return res.status(404).json({ error: 'Assessment not found' });
    if (!assessment.results_published_at) {
      return res.status(403).json({ error: 'Results have not been published yet', code: 'NOT_PUBLISHED' });
    }
    const isStudent = req.user.role === 'student' && !isPrivileged(req.user);
    if (!(await canAccessBatch(req.user, assessment.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    if (isStudent) {
      const mine = await pool.query(
        `SELECT r.*, u.name AS student_name
           FROM assessment_results r JOIN users u ON u.id = r.student_id
          WHERE r.assessment_id = $1 AND r.student_id = $2`,
        [assessment.id, req.user.id]
      );
      if (!mine.rows.length) return res.status(404).json({ error: 'No result for this student' });
      const totals = await pool.query(
        'SELECT COUNT(*)::int AS candidates FROM assessment_results WHERE assessment_id = $1',
        [assessment.id]
      );
      const answers = assessment.show_solutions && mine.rows[0].attempt_id
        ? await pool.query(
            `SELECT ar.question_id, ar.selected_options, ar.is_correct, ar.marks_awarded,
                    ar.time_spent_seconds, q.question_text, q.options, q.correct_options, q.explanation_text
               FROM attempt_responses ar
               JOIN assessment_questions q ON q.id = ar.question_id
              WHERE ar.attempt_id = $1
              ORDER BY COALESCE(q.sort_order, q.id), q.id`,
            [mine.rows[0].attempt_id])
        : { rows: [] };
      return res.json({
        assessment: { id: assessment.id, title: assessment.title, show_solutions: assessment.show_solutions },
        result: mine.rows[0],
        candidates: totals.rows[0].candidates,
        responses: answers.rows,
        // solutions only when the teacher opted in — and even then the key is
        // never sent; the stored is_correct flag is enough
      });
    }

    const rows = await pool.query(
      `SELECT r.*, u.name AS student_name, u.roll_number, u.email
         FROM assessment_results r JOIN users u ON u.id = r.student_id
        WHERE r.assessment_id = $1 ORDER BY r.rank ASC NULLS LAST, u.name ASC`,
      [assessment.id]
    );

    // Integrity travels WITH the result, so a teacher marking a paper does not
    // have to open a second screen to notice the attempt that needs a look.
    // One grouped query; the weighting itself stays in the service so this can
    // never drift from the report.
    let integrityByStudent = new Map();
    let reviewByStudent = new Map();
    if (assessment.integrity_enabled) {
      const [counts, reviews] = await Promise.all([
        pool.query(
          `SELECT student_id, event_type, COUNT(*)::int AS c
             FROM assessment_integrity_events
            WHERE assessment_id = $1 AND tenant_id = $2
            GROUP BY student_id, event_type`,
          [assessment.id, assessment.tenant_id]
        ),
        pool.query(
          `SELECT DISTINCT ON (student_id) student_id, integrity_review_status
             FROM assessment_attempts
            WHERE assessment_id = $1 AND tenant_id = $2
            ORDER BY student_id, attempt_number DESC`,
          [assessment.id, assessment.tenant_id]
        ),
      ]);

      const grouped = new Map();
      for (const row of counts.rows) {
        if (!grouped.has(row.student_id)) grouped.set(row.student_id, []);
        const bucket = grouped.get(row.student_id);
        for (let i = 0; i < row.c; i += 1) bucket.push({ event_type: row.event_type });
      }
      for (const [studentId, events] of grouped.entries()) {
        const scored = integrity.computeIntegrityScore(events);
        integrityByStudent.set(studentId, {
          score: scored.score,
          points: scored.points,
          band: scored.band,
          reasons: scored.reasons,
        });
      }
      reviewByStudent = new Map(reviews.rows.map((r) => [r.student_id, r.integrity_review_status || 'pending']));
    }

    // Platform PII policy: only a full admin sees the raw address.
    const { maskEmail } = require('../utils/privacy');
    res.json({
      assessment,
      results: rows.rows.map((r) => ({
        ...r,
        email: maskEmail(r.email, req.user.role),
        integrity: integrityByStudent.get(r.student_id) || null,
        integrity_review_status: assessment.integrity_enabled
          ? (reviewByStudent.get(r.student_id) || 'pending')
          : null,
      })),
    });
  } catch (error) {
    console.error('Get results error:', error);
    res.status(500).json({ error: 'Failed to load results' });
  }
};

/**
 * Item analysis: difficulty index (p), discrimination (D = top-27% minus
 * bottom-27% correct rate) and option response counts — the thing that tells a
 * teacher which question to retire. Canvas and Moodle ship this included, so it
 * is a parity requirement, not a premium.
 */
exports.getItemAnalysis = async (req, res) => {
  try {
    const assessment = await loadAssessment(req.params.id);
    if (!assessment) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await canAccessBatch(req.user, assessment.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    const rows = await pool.query(
      `SELECT ar.attempt_id, ar.question_id, ar.is_correct, ar.selected_options, at.raw_score, at.max_score,
              q.options, q.correct_options, q.subject, q.chapter, q.difficulty
         FROM attempt_responses ar
         JOIN assessment_attempts at ON at.id = ar.attempt_id
         JOIN assessment_questions q ON q.id = ar.question_id
        WHERE at.assessment_id = $1 AND at.status IN ('submitted','auto_submitted')`,
      [assessment.id]
    );

    if (!rows.rows.length) return res.json({ items: [], message: 'No submissions yet' });

    // Group by distinct attempt_id so n / top 27% / bottom 27% / mean_percentage
    // reflect real candidates rather than response row count.
    const attemptMap = new Map();
    for (const r of rows.rows) {
      if (!attemptMap.has(r.attempt_id)) {
        attemptMap.set(r.attempt_id, {
          attempt_id: r.attempt_id,
          raw_score: Number(r.raw_score) || 0,
          max_score: Number(r.max_score) || 0,
        });
      }
    }
    const attemptsSorted = [...attemptMap.values()].sort((a, b) => b.raw_score - a.raw_score);
    const n = attemptsSorted.length;
    const group = Math.max(1, Math.round(n * 0.27));
    const topAttemptIds = new Set(attemptsSorted.slice(0, group).map((a) => a.attempt_id));
    const bottomAttemptIds = new Set(attemptsSorted.slice(-group).map((a) => a.attempt_id));

    const byQuestion = new Map();
    for (const r of rows.rows) {
      if (!byQuestion.has(r.question_id)) byQuestion.set(r.question_id, { meta: r, responses: [] });
      byQuestion.get(r.question_id).responses.push(r);
    }

    const items = [...byQuestion.entries()].map(([questionId, { meta, responses }]) => {
      const correctCount = responses.filter((r) => r.is_correct).length;
      const p = responses.length ? correctCount / responses.length : 0;
      const topResp = responses.filter((r) => topAttemptIds.has(r.attempt_id));
      const bottomResp = responses.filter((r) => bottomAttemptIds.has(r.attempt_id));
      const topP = topResp.length ? topResp.filter((r) => r.is_correct).length / topResp.length : 0;
      const bottomP = bottomResp.length ? bottomResp.filter((r) => r.is_correct).length / bottomResp.length : 0;

      const optionCount = (meta.options || []).length;
      const key = (meta.correct_options || []).map(Number);
      const optionResponses = Array.from({ length: optionCount }, (_, idx) =>
        responses.filter((r) => (r.selected_options || []).map(Number).includes(idx)).length);

      return {
        question_id: questionId,
        subject: meta.subject, chapter: meta.chapter, difficulty: meta.difficulty,
        answered: responses.length, correct: correctCount,
        difficulty_index: Number(p.toFixed(3)),
        discrimination: Number((topP - bottomP).toFixed(3)),
        // distractors nobody picks are not doing a job
        dead_distractors: optionResponses
          .map((count, idx) => ({ idx, count }))
          .filter(({ idx, count }) => !key.includes(idx) && count === 0)
          .map(({ idx }) => idx),
        option_responses: optionResponses,
        flag: p > 0.95 ? 'too_easy' : p < 0.2 ? 'too_hard' : (topP - bottomP) < 0 ? 'negative_discrimination' : 'ok',
      };
    });

    const meanPct = attemptsSorted.reduce((s, a) => s + (a.max_score > 0 ? (a.raw_score / a.max_score) * 100 : 0), 0) / n;

    res.json({
      assessment_id: assessment.id,
      candidates: n,
      items: items.sort((a, b) => a.difficulty_index - b.difficulty_index),
      summary: {
        mean_percentage: Number(meanPct.toFixed(2)),
        flagged: items.filter((i) => i.flag !== 'ok').length,
      },
    });
  } catch (error) {
    console.error('Item analysis error:', error);
    res.status(500).json({ error: 'Failed to compute item analysis' });
  }
};

// ── mark sheet / report card ─────────────────────────────────────────────────

function parseWeights(raw) {
  try { return JSON.parse(raw); } catch { return { attendance: 25, homework: 25, assessments: 50 }; }
}

/**
 * Pure composite assembly shared by the single and the batched mark sheet, so
 * the two paths can never drift. Every component is a 0-100 percentage; weights
 * are re-normalised over the components that actually have data.
 */
function assembleReportCard({ studentId, batchId, weights, scale, attendanceRow, homeworkRow, tests }) {
  const gradeFor = (pct) => {
    const entries = Object.entries(scale)
      .map(([g, lower]) => [g, Number(lower)])
      .sort((a, b) => b[1] - a[1]);
    for (const [g, lower] of entries) if (pct >= lower) return g;
    return pct > 0 ? 'D' : '-';
  };

  const held = Number(attendanceRow.held) || 0;
  const present = Number(attendanceRow.present) || 0;
  const attendancePct = held ? (present / held) * 100 : null;

  const hw = homeworkRow;
  const submissionPct = hw.assigned ? (hw.submitted / hw.assigned) * 100 : null;
  const gradePct = Number(hw.possible) ? (Number(hw.earned) / Number(hw.possible)) * 100 : null;
  const homeworkPct = gradePct !== null
    ? (0.5 * (submissionPct ?? 0) + 0.5 * gradePct)
    : submissionPct;

  const assessmentsPct = tests.length
    ? tests.reduce((s, t) => s + Number(t.percentage), 0) / tests.length
    : null;

  const components = [
    { key: 'attendance', label: 'Attendance', pct: attendancePct, detail: { present, held } },
    { key: 'homework', label: 'Homework & submissions', pct: homeworkPct, detail: { assigned: hw.assigned, submitted: hw.submitted } },
    { key: 'assessments', label: 'Assessments', pct: assessmentsPct, detail: { tests_taken: tests.length } },
  ];

  const available = components.filter((c) => c.pct !== null);
  const weightSum = available.reduce((s, c) => s + (Number(weights[c.key]) || 0), 0);
  const composite = weightSum > 0
    ? available.reduce((s, c) => s + c.pct * (Number(weights[c.key]) || 0), 0) / weightSum
    : null;

  return {
    student_id: Number(studentId),
    batch_id: Number(batchId),
    weights,
    components,
    tests,
    composite_percentage: composite === null ? null : Number(composite.toFixed(2)),
    grade: composite === null ? null : gradeFor(composite),
    generated_at: new Date().toISOString(),
  };
}

/**
 * Composite score across attendance, homework and assessments using the
 * configured weights. Every component is a 0-100 percentage, so the weights are
 * plain percentages of the composite.
 */
exports.buildReportCard = async (studentId, batchId, tenantId = 1) => {
  const weights = parseWeights(await getSetting('report_weights', '{"attendance":25,"homework":25,"assessments":50}', tenantId));
  let scale;
  try { scale = JSON.parse(await getSetting('report_grading_scale', '{}', tenantId)); } catch { scale = {}; }

  // Attendance
  const attendance = await pool.query(
    `SELECT
        COUNT(*) FILTER (WHERE cp.joined_at IS NOT NULL) AS present,
        COUNT(*) AS held
       FROM live_classes lc
       LEFT JOIN class_participants cp ON cp.class_id = lc.id AND cp.user_id = $1
      WHERE lc.batch_id = $2 AND lc.status = 'completed'`,
    [studentId, batchId]
  );
  // Homework
  const homework = await pool.query(
    `SELECT COUNT(*)::int AS assigned,
            COUNT(s.id)::int AS submitted,
            COALESCE(SUM(s.grade), 0) AS earned,
            COALESCE(SUM(CASE WHEN s.grade IS NOT NULL THEN a.max_score ELSE 0 END), 0) AS possible
       FROM assignments a
       LEFT JOIN assignment_submissions s ON s.assignment_id = a.id AND s.student_id = $1
      WHERE a.batch_id = $2`,
    [studentId, batchId]
  );
  // Assessments
  const assessmentsRes = await pool.query(
    `SELECT r.*, a.title, a.subject, a.passing_percent
       FROM assessment_results r
       JOIN assessments a ON a.id = r.assessment_id
      WHERE r.student_id = $1 AND a.batch_id = $2 AND a.results_published_at IS NOT NULL
      ORDER BY a.starts_at`,
    [studentId, batchId]
  );
  return assembleReportCard({
    studentId, batchId, weights, scale,
    attendanceRow: attendance.rows[0],
    homeworkRow: homework.rows[0],
    tests: assessmentsRes.rows,
  });
};

/**
 * Whole-batch mark sheets in a CONSTANT number of queries. buildReportCard runs
 * five queries per student (two of them tenant-level settings); for an N-student
 * batch that is 5N round trips. Here the settings are read once and attendance,
 * homework and published results are each fetched for the entire roster in one
 * grouped query, then assembled in memory with the same pure function.
 */
async function buildBatchReportCards(batchId, tenantId, studentRows) {
  const weights = parseWeights(await getSetting('report_weights', '{"attendance":25,"homework":25,"assessments":50}', tenantId));
  let scale;
  try { scale = JSON.parse(await getSetting('report_grading_scale', '{}', tenantId)); } catch { scale = {}; }

  const [attendanceRes, homeworkRes, assessmentsRes] = await Promise.all([
    pool.query(
      `SELECT bs.student_id,
              COUNT(lc.id)::int AS held,
              COUNT(*) FILTER (WHERE cp.joined_at IS NOT NULL)::int AS present
         FROM batch_students bs
         LEFT JOIN live_classes lc ON lc.batch_id = bs.batch_id AND lc.status = 'completed'
         LEFT JOIN class_participants cp ON cp.class_id = lc.id AND cp.user_id = bs.student_id
        WHERE bs.batch_id = $1 AND bs.tenant_id = $2 AND bs.status = 'active'
        GROUP BY bs.student_id`,
      [batchId, tenantId]
    ),
    pool.query(
      `SELECT bs.student_id,
              COUNT(a.id)::int AS assigned,
              COUNT(s.id)::int AS submitted,
              COALESCE(SUM(s.grade), 0) AS earned,
              COALESCE(SUM(CASE WHEN s.grade IS NOT NULL THEN a.max_score ELSE 0 END), 0) AS possible
         FROM batch_students bs
         LEFT JOIN assignments a ON a.batch_id = bs.batch_id
         LEFT JOIN assignment_submissions s ON s.assignment_id = a.id AND s.student_id = bs.student_id
        WHERE bs.batch_id = $1 AND bs.tenant_id = $2 AND bs.status = 'active'
        GROUP BY bs.student_id`,
      [batchId, tenantId]
    ),
    pool.query(
      `SELECT r.*, a.title, a.subject, a.passing_percent
         FROM assessment_results r
         JOIN assessments a ON a.id = r.assessment_id
        WHERE a.batch_id = $1 AND a.results_published_at IS NOT NULL
        ORDER BY r.student_id, a.starts_at`,
      [batchId]
    ),
  ]);

  const attendanceBy = new Map(attendanceRes.rows.map((r) => [String(r.student_id), r]));
  const homeworkBy = new Map(homeworkRes.rows.map((r) => [String(r.student_id), r]));
  const testsBy = new Map();
  for (const r of assessmentsRes.rows) {
    const sid = String(r.student_id);
    if (!testsBy.has(sid)) testsBy.set(sid, []);
    testsBy.get(sid).push(r);
  }

  return studentRows.map((s) => assembleReportCard({
    studentId: s.id,
    batchId,
    weights,
    scale,
    attendanceRow: attendanceBy.get(String(s.id)) || { held: 0, present: 0 },
    homeworkRow: homeworkBy.get(String(s.id)) || { assigned: 0, submitted: 0, earned: 0, possible: 0 },
    tests: testsBy.get(String(s.id)) || [],
  }));
}

exports.getReportCard = async (req, res) => {
  try {
    const { student_id, batch_id } = req.query;
    if (!student_id || !batch_id) return res.status(400).json({ error: 'student_id and batch_id are required' });

    const { canViewStudent } = require('../middleware/scope');
    if (!(await canViewStudent(req.user, student_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    if (!(await canAccessBatch(req.user, batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    const tenantId = tenantIdOf(req.user);
    const student = await pool.query(
      `SELECT id, name, roll_number, email, phone, date_of_birth
         FROM users WHERE id = $1 AND role = 'student' AND tenant_id = $2`,
      [student_id, tenantId]
    );
    if (!student.rows.length) return res.status(404).json({ error: 'Student not found' });

    // A mark sheet printed another institute's name/GSTIN because this query
    // had no tenant predicate at all.
    const institute = await pool.query(
      `SELECT DISTINCT ON (key) key, value
         FROM system_settings
        WHERE key LIKE 'institute_%' AND tenant_id IN ($1, 1)
        ORDER BY key, tenant_id DESC`,
      [tenantId]
    );
    const settings = {};
    institute.rows.forEach((r) => { settings[r.key] = r.value; });

    const batch = await pool.query(
      `SELECT b.id, b.name, b.start_date, b.end_date, c.title AS course_title, c.language, c.level
         FROM batches b LEFT JOIN courses c ON c.id = b.course_id
        WHERE b.id = $1 AND b.tenant_id = $2`,
      [batch_id, tenantId]
    );

    const card = await exports.buildReportCard(student_id, batch_id, tenantIdOf(req.user));
    const s = student.rows[0];
    const isSelf = Number(req.user.id) === Number(student_id);
    const mask = require('../utils/privacy');

    res.json({
      student: {
        ...s,
        email: (isPrivileged(req.user) && req.user.role === 'admin') || isSelf ? s.email : mask.maskEmail(s.email, req.user.role),
        phone: (isPrivileged(req.user) && req.user.role === 'admin') || isSelf ? s.phone : mask.maskPhone(s.phone, req.user.role),
      },
      batch: batch.rows[0],
      institute: {
        name: settings.institute_name || 'Acadynex',
        address: settings.institute_address || '',
        phone: settings.institute_phone || '',
        email: settings.institute_email || '',
        gstin: settings.institute_gstin || null,
      },
      ...card,
    });
  } catch (error) {
    console.error('Report card error:', error);
    res.status(500).json({ error: 'Failed to build report card' });
  }
};

/** Batch mark sheets for the whole batch — the PTM / notice-board artefact. */
exports.getBatchReportCards = async (req, res) => {
  try {
    const { batchId } = req.params;
    // A student is entitled to their own card (`/report-card`), not to every
    // classmate's. The route is auth-only, so the role check must live here.
    if (req.user.role === 'student') {
      return res.status(403).json({ error: 'Students can only view their own report card' });
    }
    if (!(await canAccessBatch(req.user, batchId))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    const students = await pool.query(
      `SELECT u.id, u.name, u.roll_number FROM batch_students bs
         JOIN users u ON u.id = bs.student_id
        WHERE bs.batch_id = $1 AND bs.tenant_id = $2 AND bs.status = 'active' ORDER BY u.name`,
      [batchId, tenantIdOf(req.user)]
    );

    const cards = await buildBatchReportCards(batchId, tenantIdOf(req.user), students.rows);
    res.json({ batch_id: Number(batchId), students: cards, generated_at: new Date().toISOString() });
  } catch (error) {
    console.error('Batch report cards error:', error);
    res.status(500).json({ error: 'Failed to build batch report cards' });
  }
};

/**
 * Cron-able: move papers out of `scheduled` when their window opens and out of
 * `active` when it closes. Nothing did this, so a future-dated paper was
 * invisible and unstartable forever.
 */
exports.promoteAssessmentWindows = async () => {
  const opened = await pool.query(
    `UPDATE assessments
        SET status = 'active', updated_at = NOW()
      WHERE status = 'scheduled'
        AND starts_at <= NOW()
        AND ends_at > NOW()`
  );
  const closed = await pool.query(
    `UPDATE assessments
        SET status = 'closed', updated_at = NOW()
      WHERE status = 'active'
        AND ends_at < NOW()`
  );
  return { opened: opened.rowCount || 0, closed: closed.rowCount || 0 };
};

exports.getMyTests = async (req, res) => {
  try {
    // Two defects here, both fatal on every call: the query referenced $2 while the
    // parameter array held a single value, so Postgres answered "there is no
    // parameter $2" and the student's test list was a permanent 500; and it carried
    // no tenant predicate at all, unlike every other read in this file. The chain
    // is anchored on the caller's own enrolments, so it was not actually leaking —
    // but "not leaking because of how the JOIN falls out" is not how the rest of
    // this codebase decides who may see a row.
    const rows = await pool.query(
      `SELECT a.id, a.title, a.subject, a.starts_at, a.ends_at, a.duration_minutes,
              a.question_count, a.max_attempts_per_student, a.passing_percent, a.status,
              a.results_published_at, b.name AS batch_name,
              (SELECT COUNT(*)::int FROM assessment_attempts at
                WHERE at.assessment_id = a.id AND at.student_id = $2 AND at.status <> 'voided') AS attempts_used,
              (SELECT r.percentage FROM assessment_results r
                WHERE r.assessment_id = a.id AND r.student_id = $2) AS my_percentage,
              (SELECT r.rank FROM assessment_results r
                WHERE r.assessment_id = a.id AND r.student_id = $2) AS my_rank
         FROM assessments a
         JOIN batches b ON b.id = a.batch_id AND b.tenant_id = $1
        WHERE a.status IN ('active','scheduled','closed')
          AND a.tenant_id = $1
          AND a.batch_id IN (SELECT batch_id FROM batch_students
                              WHERE student_id = $2 AND status = 'active')
        ORDER BY a.starts_at DESC
        LIMIT 100`,
      [tenantIdOf(req.user), req.user.id]
    );
    res.json({ tests: rows.rows });
  } catch (error) {
    console.error('My tests error:', error);
    res.status(500).json({ error: 'Failed to load tests' });
  }
};

// Marking core and payload-shape helpers, exported so the parts that must never
// regress (negative marking, answer-key leakage) are directly testable without
// a database.
/**
 * POST /api/assessments/attempts/:attemptId/integrity
 *
 * Student-reported browser signal. It is evidence for a teacher, never a
 * trigger: no score, status or access decision is changed here. Only the
 * student's own in-progress attempt can be written, and only when the paper
 * opted in.
 */
exports.logIntegrityEvent = async (req, res) => {
  try {
    const eventType = String(req.body?.event_type || '');
    if (!integrity.isValidIntegrityEvent(eventType)) {
      return res.status(400).json({ error: 'Unknown integrity event type' });
    }

    const attemptRes = await pool.query(
      `SELECT at.id, at.assessment_id, at.student_id, at.status, at.tenant_id,
              a.integrity_enabled
         FROM assessment_attempts at
         JOIN assessments a ON a.id = at.assessment_id
        WHERE at.id = $1 AND at.student_id = $2 AND at.tenant_id = $3`,
      [req.params.attemptId, req.user.id, tenantIdOf(req.user)]
    );
    if (!attemptRes.rows.length) return res.status(404).json({ error: 'Attempt not found' });
    const attempt = attemptRes.rows[0];

    if (!attempt.integrity_enabled) {
      return res.status(403).json({ error: 'Integrity recording is not enabled for this paper' });
    }
    if (attempt.status !== 'in_progress') {
      return res.status(409).json({ error: 'Attempt is no longer in progress' });
    }

    const countRes = await pool.query(
      'SELECT COUNT(*)::int AS c FROM assessment_integrity_events WHERE attempt_id = $1',
      [attempt.id]
    );
    if (countRes.rows[0].c >= integrity.MAX_EVENTS_PER_ATTEMPT) {
      return res.status(429).json({ error: 'Integrity event limit reached for this attempt' });
    }

    // Collapse repeats of the same signal inside the dedupe window, and also
    // treat tab_hidden + window_blur as one switch when fired together.
    const isFocusSignal = eventType === 'tab_hidden' || eventType === 'window_blur';
    const recent = await pool.query(
      isFocusSignal
        ? `SELECT 1 FROM assessment_integrity_events
            WHERE attempt_id = $1 AND event_type IN ('tab_hidden', 'window_blur')
              AND occurred_at > NOW() - make_interval(secs => $2)
            LIMIT 1`
        : `SELECT 1 FROM assessment_integrity_events
            WHERE attempt_id = $1 AND event_type = $2
              AND occurred_at > NOW() - make_interval(secs => $3)
            LIMIT 1`,
      isFocusSignal
        ? [attempt.id, integrity.DEDUPE_WINDOW_SECONDS]
        : [attempt.id, eventType, integrity.DEDUPE_WINDOW_SECONDS]
    );
    const countStrikes = async () => {
      const s = await pool.query(
        `SELECT COUNT(*)::int AS c FROM assessment_integrity_events
          WHERE attempt_id = $1
            AND event_type IN ('tab_hidden', 'window_blur', 'fullscreen_exit', 'copy', 'paste')`,
        [attempt.id]
      );
      return s.rows[0]?.c || 0;
    };
    if (recent.rows.length) {
      return res.json({ recorded: false, deduplicated: true, strike_count: await countStrikes(), max_strikes: 3 });
    }

    await pool.query(
      `INSERT INTO assessment_integrity_events
         (tenant_id, assessment_id, attempt_id, student_id, event_type, detail)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
      [
        attempt.tenant_id,
        attempt.assessment_id,
        attempt.id,
        attempt.student_id,
        eventType,
        JSON.stringify(integrity.sanitizeIntegrityDetail(req.body?.detail)),
      ]
    );

    const strikeCount = await countStrikes();
    res.status(201).json({ recorded: true, strike_count: strikeCount, max_strikes: 3 });
  } catch (error) {
    console.error('Log integrity event error:', error);
    res.status(500).json({ error: 'Could not record the event' });
  }
};

/**
 * GET /api/assessments/:id/integrity
 * Staff-only review of the recorded signals. Deliberately no "cheating score".
 */
exports.getIntegrityReport = async (req, res) => {
  try {
    const assessment = await loadAssessment(req.params.id);
    if (!assessment) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await canAccessBatch(req.user, assessment.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    const rows = await pool.query(
      `SELECT e.attempt_id, e.student_id, e.event_type, e.occurred_at,
              u.name AS student_name, u.roll_number,
              at.attempt_number,
              at.integrity_review_status, at.integrity_reviewed_at,
              reviewer.name AS reviewed_by_name
         FROM assessment_integrity_events e
         JOIN users u ON u.id = e.student_id
         JOIN assessment_attempts at ON at.id = e.attempt_id
         LEFT JOIN users reviewer ON reviewer.id = at.integrity_reviewed_by
        WHERE e.assessment_id = $1 AND e.tenant_id = $2
        ORDER BY e.occurred_at DESC
        LIMIT 2000`,
      [assessment.id, assessment.tenant_id]
    );

    // Per-attempt signal lists, so the score is computed from the same rows the
    // teacher sees (and can be explained line by line).
    const eventsByAttempt = new Map();
    const reviewByAttempt = new Map();
    for (const row of rows.rows) {
      if (!eventsByAttempt.has(row.attempt_id)) eventsByAttempt.set(row.attempt_id, []);
      eventsByAttempt.get(row.attempt_id).push({ event_type: row.event_type });
      reviewByAttempt.set(row.attempt_id, {
        status: row.integrity_review_status || 'pending',
        reviewed_at: row.integrity_reviewed_at || null,
        reviewed_by: row.reviewed_by_name || null,
      });
    }

    const attempts = integrity.summarizeIntegrityEvents(rows.rows).map((attempt) => {
      const scored = integrity.computeIntegrityScore(eventsByAttempt.get(attempt.attempt_id) || []);
      return {
        ...attempt,
        score: scored.score,
        points: scored.points,
        band: scored.band,
        reasons: scored.reasons,
        scoring_version: scored.scoring_version,
        review: reviewByAttempt.get(attempt.attempt_id) || { status: 'pending' },
      };
    });
    // Review-first: highest points rise to the top, because that is the order a
    // teacher should open them in.
    attempts.sort((a, b) => b.points - a.points);

    res.json({
      assessment_id: assessment.id,
      integrity_enabled: Boolean(assessment.integrity_enabled),
      total_events: rows.rows.length,
      truncated: rows.rows.length >= 2000,
      scoring_version: integrity.SCORING_VERSION,
      attempts,
    });
  } catch (error) {
    console.error('Integrity report error:', error);
    res.status(500).json({ error: 'Could not build the integrity report' });
  }
};

/**
 * POST /api/assessments/:id/integrity/:attemptId/review
 * body: { status: 'cleared' | 'flagged' | 'pending', note?: string }
 *
 * The decision that closes the loop. A score alone teaches nobody anything; this
 * records that a teacher read the signals and what they concluded, so a flagged
 * attempt is a deliberate human act and a cleared one is not silently forgotten.
 */
exports.reviewIntegrityAttempt = async (req, res) => {
  try {
    const status = String(req.body?.status || '').toLowerCase();
    const ALLOWED = new Set(['cleared', 'flagged', 'pending']);
    if (!ALLOWED.has(status)) {
      return res.status(400).json({ error: 'Status must be cleared, flagged or pending' });
    }
    const note = req.body?.note === undefined || req.body?.note === null
      ? null
      : String(req.body.note).trim().slice(0, 1000);

    const assessment = await loadAssessment(req.params.id);
    if (!assessment) return res.status(404).json({ error: 'Assessment not found' });
    if (!(await canAccessBatch(req.user, assessment.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    const attemptId = Number(req.params.attemptId);
    if (!Number.isInteger(attemptId) || attemptId <= 0) {
      return res.status(400).json({ error: 'Invalid attempt id' });
    }

    const updated = await pool.query(
      `UPDATE assessment_attempts
          SET integrity_review_status = $1::varchar,
              integrity_reviewed_by = CASE WHEN $1::text = 'pending' THEN NULL ELSE $2::int END,
              integrity_reviewed_at = CASE WHEN $1::text = 'pending' THEN NULL ELSE NOW() END,
              integrity_review_note = $3
        WHERE id = $4 AND assessment_id = $5 AND tenant_id = $6
        RETURNING id, integrity_review_status, integrity_reviewed_at, integrity_review_note`,
      [status, req.user.id, note, attemptId, assessment.id, assessment.tenant_id]
    );
    if (updated.rows.length === 0) return res.status(404).json({ error: 'Attempt not found' });

    const row = updated.rows[0];
    res.json({
      message: status === 'pending' ? 'Review reset' : 'Review saved',
      review: {
        attempt_id: row.id,
        status: row.integrity_review_status,
        reviewed_at: row.integrity_reviewed_at,
        reviewed_by: status === 'pending' ? null : (req.user.name || null),
        note: row.integrity_review_note,
      },
    });
  } catch (error) {
    console.error('Review integrity attempt error:', error);
    res.status(500).json({ error: 'Could not save the review' });
  }
};

exports._internals = {
  scoreResponses,
  validateQuestionPayload,
  sameIndexSet,
  studentViewOfQuestion,
  makeRng,
  shuffledCopy,
  fingerprintText,
  bankVisibilitySql,
  assembleReportCard,
  buildBatchReportCards,
};
