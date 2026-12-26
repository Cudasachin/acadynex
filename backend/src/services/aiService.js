/**
 * aiService.js — the AI API the controllers call.
 *
 * Nothing here builds an Express response and nothing here speaks HTTP except
 * through aiProvider. The shape of every public method is the same on purpose:
 *
 *    authorise  ->  assemble context server-side  ->  decide budget
 *              ->  scrub + build prompt  ->  call provider  ->  validate output
 *              ->  persist (as draft)  ->  record spend  ->  return
 *
 * The order is the security model. Budget is checked BEFORE the provider call
 * (a check after it is an invoice, not a control), output is validated BEFORE
 * anything is persisted, and the persist step is a transaction that writes
 * status='draft' with no caller override. Guardrails themselves live in
 * aiGuardrails.js; this file is the sequencing and the SQL.
 *
 * Honest limits: no method here has been run against a live provider, because
 * there is no AI_API_KEY on this machine. Everything exercised in
 * tests/ai.test.cjs runs against a fake provider that captures prompts and
 * returns canned payloads, plus a real Postgres engine (PGlite) for the SQL.
 * Unconfigured credentials fail closed with AI_NOT_CONFIGURED / HTTP 503 and
 * zero spend recorded.
 */

'use strict';

const pool = require('../config/database');
const provider = require('./aiProvider');
const guard = require('./aiGuardrails');
const { toPaise, paiseToFixed } = require('../utils/money');
const { tenantIdOf, canAccessBatch, canViewStudent, isPrivileged, getTenantSetting } = require('../middleware/scope');

const { AiProviderError, AI_ERROR_CODES } = provider;

/** Error type the controllers catch. `status` + machine-readable `code`. */
class AiError extends Error {
  constructor(status, code, message, detail = null) {
    super(message);
    this.name = 'AiError';
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

// ── small utilities ──────────────────────────────────────────────────────────

function int(value, fallback) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : fallback;
}
/** Env read at CALL time (never at require time), same rule as aiProvider.js. */
function env(name, fallback = '') {
  const raw = process.env[name];
  return raw === undefined || raw === null || String(raw).trim() === '' ? fallback : String(raw).trim();
}
function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}
function boolSetting(raw, fallback = true) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'boolean') return raw;
  return !/^(0|false|off|no|disabled)$/i.test(String(raw).trim());
}
/** UTC date string: the pool sets `timezone='UTC'` per connection (config/database.js). */
function ymd(d = new Date()) {
  return d.toISOString().slice(0, 10);
}
function truncate(value, max) {
  const s = String(value == null ? '' : value);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const MAX_ATTEMPTS_DEFAULT = 4;
const LEASE_MINUTES_DEFAULT = 10;
const NO_KEY_BACKOFF_MINUTES = 30;

/** Map a provider failure onto the HTTP status + code the caller should see. */
function toAiError(err) {
  if (err instanceof AiError) return err;
  if (err && err.name === 'AiProviderError') {
    const status = ({
      [AI_ERROR_CODES.TIMEOUT]: 504,
      [AI_ERROR_CODES.ABORTED]: 504,
      [AI_ERROR_CODES.NETWORK]: 502,
      [AI_ERROR_CODES.UNAVAILABLE]: 502,
      [AI_ERROR_CODES.RATE_LIMITED]: 429,
      [AI_ERROR_CODES.AUTH]: 502,
      [AI_ERROR_CODES.NOT_CONFIGURED]: 503,
      [AI_ERROR_CODES.BAD_RESPONSE]: 502,
      [AI_ERROR_CODES.RESPONSE_TOO_LARGE]: 502,
      [AI_ERROR_CODES.UNSUPPORTED]: 400,
    })[err.code] || 502;
    return new AiError(status, err.code, err.message, { provider: err.provider, model: err.model, retryable: err.retryable === true });
  }
  // A guardrail error (AI_PII_UNSAFE / AI_CROSS_STUDENT_DATA / AI_PROMPT_TOO_LARGE)
  // or a plain bug. Guardrail rejections are the caller's request being unsafe,
  // so 422 — and they are logged, never silently swallowed.
  if (err && typeof err.code === 'string' && err.code.startsWith('AI_')) {
    return new AiError(422, err.code, err.message, err.detail || null);
  }
  return new AiError(500, 'AI_INTERNAL', 'AI request failed', null);
}

// ── settings / kill switch / budget resolution ───────────────────────────────

/**
 * Guardrail 6's kill switch, read from settings rather than env so the owner can
 * stop spend from the admin screen during an incident without a deploy. Absent =
 * enabled, because the hard stop for an unconfigured install is the missing
 * AI_API_KEY; the switch exists to stop a CONFIGURED system.
 */
async function isAiEnabled(tenantId) {
  const raw = await getTenantSetting(tenantId, 'ai_enabled', 'true');
  return boolSetting(raw, true);
}

/**
 * Resolve a tenant's ceilings. ai_budget is authoritative; the system_settings
 * mirror only seeds the first row's numbers, so the two can never both be
 * "half in force". A tenant with no ai_budget row gets the seeded defaults —
 * NOT unlimited, which is the failure mode a missing row would otherwise cause.
 *
 * Resolution order for each knob: ai_budget row > system_settings (per tenant,
 * falling back to tenant 1) > env > hard default. The env tier is what makes a
 * brand-new install with no settings rows enforceable instead of open.
 */
async function getBudget(tenantId) {
  const r = await pool.query('SELECT * FROM ai_budget WHERE tenant_id = $1', [tenantId]);
  if (r.rows.length) return r.rows[0];

  const [inrRaw, studentCapRaw, staffCapRaw, tutorRaw, transcribeRaw] = await Promise.all([
    getTenantSetting(tenantId, 'ai_monthly_budget_inr', env('AI_MONTHLY_BUDGET_INR', '5000')),
    getTenantSetting(tenantId, 'ai_student_daily_cap', env('AI_STUDENT_DAILY_CAP', '20')),
    getTenantSetting(tenantId, 'ai_staff_daily_cap', env('AI_STAFF_DAILY_CAP', '200')),
    getTenantSetting(tenantId, 'ai_doubt_tutor_enabled', 'true'),
    getTenantSetting(tenantId, 'ai_transcription_enabled', env('AI_TRANSCRIPTION_ENABLED', 'true')),
  ]);
  return {
    tenant_id: Number(tenantId),
    monthly_limit_paise: toPaise(inrRaw),
    per_student_daily_requests: clamp(int(studentCapRaw, 20), 1, 200),
    per_staff_daily_requests: clamp(int(staffCapRaw, 200), 1, 5000),
    max_questions_per_call: 25,
    max_options_per_question: 8,
    allowed_models: [],
    doubt_tutor_enabled: boolSetting(tutorRaw, true),
    transcription_enabled: boolSetting(transcribeRaw, true),
    inferred_from_settings: true,
  };
}

/** SUM(cost_paise) for the calendar month containing `now`. */
async function monthlySpendPaise(tenantId, now = new Date()) {
  const r = await pool.query(
    `SELECT COALESCE(SUM(cost_paise), 0)::bigint AS cost_paise,
            COALESCE(SUM(requests), 0)::int     AS requests
       FROM ai_usage
      WHERE tenant_id = $1
        AND usage_date >= date_trunc('month', $2::date)::date`,
    [tenantId, ymd(now)]
  );
  return { cost_paise: Number(r.rows[0].cost_paise), requests: Number(r.rows[0].requests) };
}

/** Requests by THIS user today. Counted from ai_generations, not ai_usage,
 *  because the ledger is deliberately anonymous (per tenant/day/model) and a
 *  per-student cap needs a per-user count. */
async function dailyRequestsByUser(tenantId, userId, now = new Date()) {
  const r = await pool.query(
    `SELECT COUNT(*)::int AS c
       FROM ai_generations
      WHERE tenant_id = $1 AND created_by = $2
        AND created_at >= date_trunc('day', $3::timestamp)`,
    [tenantId, userId, now]
  );
  return Number(r.rows[0].c);
}

/**
 * The one budget gate. Takes the resolved ceilings plus the day's counters and
 * returns a go/no-go; on no-go the block is written to ai_guardrail_events
 * BEFORE the error is thrown, so a refusal is always auditable.
 */
async function assertBudget({ tenantId, user, kind, projectedCostPaise = 0, now = new Date(), budget = null }) {
  const cfg = budget || await getBudget(tenantId);
  const [enabled, spend] = await Promise.all([
    isAiEnabled(tenantId),
    monthlySpendPaise(tenantId, now),
  ]);
  const isStudent = user && (user.role === 'student' || user.is_demo);
  const today = await dailyRequestsByUser(tenantId, user ? user.id : null, now);

  const decision = guard.evaluateBudget({
    killSwitchOn: enabled,
    kind,
    role: isStudent ? 'student' : 'staff',
    monthlySpentPaise: spend.cost_paise,
    monthlyLimitPaise: Number(cfg.monthly_limit_paise),
    projectedCostPaise,
    todayRequests: today,
    studentDailyCap: Number(cfg.per_student_daily_requests),
    staffDailyCap: Number(cfg.per_staff_daily_requests),
    providerConfigured: provider.hasFakeProvider() || provider.isConfigured(),
  });

  if (!decision.allowed) {
    await logGuardrailEvent({
      tenantId,
      event: decision.event,
      code: decision.code,
      userId: user ? user.id : null,
      detail: { kind, ...(decision.detail || {}), limit_source: cfg.inferred_from_settings ? 'system_settings' : 'ai_budget' },
    });
    throw new AiError(decision.status, decision.code, decision.message, decision.detail || null);
  }
  return { decision, cfg, spend };
}

/** Guardrail logging is best-effort but never silent. */
async function logGuardrailEvent({ tenantId, event, code, userId = null, detail = {} }) {
  try {
    await pool.query(
      `INSERT INTO ai_guardrail_events (tenant_id, event, code, user_id, detail)
       VALUES ($1, $2, $3, $4, $5::jsonb)`,
      [tenantId, event, code, userId, JSON.stringify(detail || {})]
    );
  } catch (err) {
    // The event row failing must not replace the business error the caller is
    // about to get, but it must be visible: this is the only record that a
    // guardrail fired.
    console.error(`[AI] guardrail event '${event}/${code}' could not be persisted: ${err.message}`);
  }
}

/**
 * Guardrail 6's ledger write. One upsert per call, INCLUDING calls that failed
 * before a model answered: `requests` counts the attempt so hammering a
 * misconfigured provider is still bounded, while cost stays 0 because nothing
 * was spent. Model must be priced or the call is refused upstream (see
 * assertPriced) — an unpriced model would silently ledger at ₹0.
 */
async function recordUsage({ tenantId, model, promptTokens = 0, completionTokens = 0, audioMinutes = 0, requests = 1, date = null }) {
  const costPaise = guard.estimateCostPaise({ model, promptTokens, completionTokens, audioMinutes });
  await pool.query(
    `INSERT INTO ai_usage (tenant_id, usage_date, model, requests, prompt_tokens, completion_tokens, audio_minutes, cost_paise, created_at, updated_at)
     VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8, NOW(), NOW())
     ON CONFLICT (tenant_id, usage_date, model) DO UPDATE
       SET requests           = ai_usage.requests + EXCLUDED.requests,
           prompt_tokens      = ai_usage.prompt_tokens + EXCLUDED.prompt_tokens,
           completion_tokens  = ai_usage.completion_tokens + EXCLUDED.completion_tokens,
           audio_minutes      = ai_usage.audio_minutes + EXCLUDED.audio_minutes,
           cost_paise         = ai_usage.cost_paise + EXCLUDED.cost_paise,
           updated_at         = NOW()`,
    [tenantId, date || ymd(), String(model).slice(0, 120), requests,
      Math.max(0, int(promptTokens, 0)), Math.max(0, int(completionTokens, 0)),
      Number(audioMinutes) > 0 ? Number(audioMinutes).toFixed(2) : 0, costPaise]
  );
  return { cost_paise: costPaise, cost_inr: paiseToFixed(costPaise) };
}

/**
 * Refuse an unpriced model BEFORE the call. Failing closed here is the honest
 * choice: silently ledgering an unknown model at ₹0 would make the tenant's
 * monthly ceiling meaningless.
 */
function assertPriced(model) {
  if (guard.isPriced(model)) return;
  throw new AiError(501, 'AI_PRICE_UNKNOWN',
    `No verified price for model '${model}' in services/aiGuardrails.js (prices as of ${guard.PRICE_TABLE_DATE}). Add it to PRICE_TABLE before enabling it — an unpriced model cannot be budget-enforced.`);
}

// ── generation rows (guardrail 7) ────────────────────────────────────────────

async function createGeneration({ tenantId, kind, model, temperature, source, userId }) {
  const r = await pool.query(
    `INSERT INTO ai_generations
       (tenant_id, kind, status, model, prompt_version, temperature, source, created_by, created_at)
     VALUES ($1, $2, 'running', $3, $4, $5, $6::jsonb, $7, NOW())
     RETURNING id, created_at`,
    [tenantId, kind, String(model).slice(0, 120), guard.PROMPT_VERSION,
      temperature === null || temperature === undefined ? null : Number(temperature).toFixed(3),
      JSON.stringify(source || {}), userId || null]
  );
  return r.rows[0];
}

async function finishGeneration(id, { status, output = null, rejected = [], acceptedCount = 0, usage = null, errorCode = null, latencyMs = null }) {
  await pool.query(
    `UPDATE ai_generations
        SET status = $2, output = COALESCE($3::jsonb, output), rejected = $4::jsonb,
            accepted_count = $5, prompt_tokens = $6, completion_tokens = $7, cost_paise = $8,
            error_code = $9, latency_ms = $10, finished_at = NOW()
      WHERE id = $1`,
    [id, status, output ? JSON.stringify(output) : null, JSON.stringify(rejected || []),
      acceptedCount, usage ? usage.prompt_tokens : 0, usage ? usage.completion_tokens : 0,
      usage ? usage.cost_paise : 0, errorCode, latencyMs]
  );
}

// ── server-assembled context (guardrail 1) ──────────────────────────────────

/**
 * Everything the prompt may contain, fetched with the tenant predicate. Note
 * what is NOT a parameter anywhere in this file: a list of question ids, a
 * student id belonging to someone else, or a context blob from the request body.
 * The caller supplies course_id/batch_id/chapter and we resolve them.
 */
async function loadBatchContext(tenantId, batchId, requestedCourseId) {
  const r = await pool.query(
    `SELECT b.id, b.name, b.course_id, b.tenant_id, b.is_demo_batch,
            c.title AS course_title, c.level AS course_level, c.language AS course_language
       FROM batches b
       JOIN courses c ON c.id = b.course_id
      WHERE b.id = $1 AND b.tenant_id = $2 AND b.deleted_at IS NULL`,
    [batchId, tenantId]
  );
  const batch = r.rows[0];
  if (!batch) {
    // 404-shaped on purpose: another tenant's batch id must be indistinguishable
    // from one that does not exist (middleware/scope.js#assertSameTenant).
    throw new AiError(404, 'AI_BATCH_NOT_FOUND', 'Batch not found in your institute');
  }
  if (requestedCourseId && Number(requestedCourseId) !== Number(batch.course_id)) {
    throw new AiError(400, 'AI_CONTEXT_MISMATCH', 'course_id does not belong to this batch');
  }
  return batch;
}

async function loadExistingQuestions(tenantId, batchId, chapter, limit = 12) {
  const r = await pool.query(
    `SELECT question_text, difficulty, bloom_level, chapter
       FROM assessment_questions
      WHERE tenant_id = $1 AND batch_id = $2
        AND ($3::text IS NULL OR chapter = $3)
        AND status <> 'archived'
      ORDER BY created_at DESC
      LIMIT $4`,
    [tenantId, batchId, chapter || null, limit]
  );
  return r.rows;
}

async function loadMaterialTitles(tenantId, batchId, courseId, limit = 10) {
  const r = await pool.query(
    `SELECT id, title, type, tenant_id, COALESCE(file_url, external_url) AS url, 'material'::text AS kind
       FROM study_materials
      WHERE tenant_id = $1 AND is_published = true
        AND (batch_id = $2 OR ($3::int IS NOT NULL AND course_id = $3))
      ORDER BY created_at DESC
      LIMIT $4`,
    [tenantId, batchId, courseId || null, limit]
  );
  return r.rows;
}

async function loadLectureTitles(tenantId, batchId, limit = 5) {
  const r = await pool.query(
    `SELECT id, title, tenant_id, NULL::text AS url, 'lecture'::text AS kind
       FROM live_classes
      WHERE tenant_id = $1 AND batch_id = $2
      ORDER BY scheduled_at DESC
      LIMIT $3`,
    [tenantId, batchId, limit]
  );
  return r.rows;
}

/**
 * Identity values (names, emails) of everyone in the batch EXCEPT the requester.
 * This is what buildDoubtPrompt asserts the outbound text does not contain.
 * Resolving the forbidden set server-side is the difference between a rule and a
 * hope: the student cannot influence it from the body.
 *
 * Marks and fee balances are deliberately NOT in this list — they are bare
 * numbers ("40"), and forbidding them would reject a legitimate physics question
 * about 40 newtons. Their absence from the prompt is instead guaranteed by the
 * shape of buildDoubtPrompt, which has no parameter that could carry one.
 */
async function loadForbiddenStudentValues(tenantId, batchId, exceptUserId) {
  const r = await pool.query(
    `SELECT u.name, u.email
       FROM batch_students bs
       JOIN users u ON u.id = bs.student_id
      WHERE bs.tenant_id = $1 AND bs.batch_id = $2 AND bs.student_id <> $3
      LIMIT 200`,
    [tenantId, batchId, exceptUserId]
  );
  const values = [];
  for (const row of r.rows) {
    if (row.name) values.push(row.name);
    if (row.email) values.push(row.email);
  }
  return values;
}

// ── 1. QUESTION GENERATION (guardrails 1, 2, 3, 6, 7, 8) ─────────────────────

/**
 * Authoring role gate, enforced in the SERVICE and not only on the route.
 *
 * canAccessBatch() is true for a student who is enrolled in the batch — it
 * answers "may this user see this batch", never "may this user write to it".
 * Without this check a route that forgot `authorize()`, or a future caller from
 * a background job, would let a student draft questions. The allowed set mirrors
 * routes/assessments.js authoring exactly: teacher, admin, sub_admin.
 */
function assertAuthoringRole(user) {
  const role = String(user && user.role ? user.role : '').toLowerCase();
  const effective = role === 'sub_admin' ? 'admin' : role;
  if (user && user.is_demo) {
    throw new AiError(403, 'AI_ROLE_DENIED', 'Demo accounts cannot generate questions');
  }
  if (!['teacher', 'admin'].includes(effective)) {
    throw new AiError(403, 'AI_ROLE_DENIED', 'Only teachers and administrators can draft questions with AI', { role });
  }
}

/**
 * Draft questions for one chapter of one batch. Teacher/admin only, and the
 * batch is authorised with canAccessBatch BEFORE any context is read.
 *
 * `body` is taken from an HTTP request but only these keys are honoured:
 * batch_id, course_id, subject, chapter, difficulty, bloom_level, count,
 * assessment_id, marks, negative_marks. Anything else in the body — including a
 * client-supplied `questions`, `context`, `student_ids` or `question_ids` list —
 * is not read by this function, which is the structural half of guardrail 1.
 */
async function generateQuestions({ user, body = {} }) {
  const tenantId = tenantIdOf(user);
  // Role first, before a single query: the cheapest possible refusal.
  assertAuthoringRole(user);
  const batchId = int(body.batch_id, 0);
  if (!batchId) throw new AiError(400, 'AI_BAD_REQUEST', 'batch_id is required');

  const chapter = truncate(String(body.chapter || '').trim(), 160);
  if (chapter.length < 2) throw new AiError(400, 'AI_BAD_REQUEST', 'chapter is required (it anchors the questions to the syllabus)');

  const budget = await getBudget(tenantId);
  const count = clamp(int(body.count, 5), 1, Math.min(25, int(budget.max_questions_per_call, 25)));
  const cfg = provider.resolveConfig(tenantId);
  const model = String(body.model && budgetAllowedModel(budget, body.model) ? body.model : cfg.model || '').slice(0, 120);
  if (!model) throw new AiError(503, 'AI_NOT_CONFIGURED', 'No AI model configured (AI_MODEL / AI_PROVIDER)');
  assertPriced(model);

  // ── authorise the batch BEFORE assembling anything ────────────────────────
  if (!(await canAccessBatch(user, batchId))) {
    await logGuardrailEvent({ tenantId, event: 'out_of_scope', code: 'OUT_OF_SCOPE', userId: user.id, detail: { kind: 'question_set', batch_id: batchId } });
    throw new AiError(403, 'OUT_OF_SCOPE', 'You are not assigned to this batch', { batch_id: batchId });
  }
  const batch = await loadBatchContext(tenantId, batchId, body.course_id);

  // ── optional target paper: draft/scheduled only, never a live one ─────────
  let assessmentId = null;
  let paperMarks = null;
  let paperNegative = null;
  if (body.assessment_id) {
    const a = await pool.query(
      `SELECT id, status, batch_id, tenant_id, marks_per_correct, negative_marks
         FROM assessments WHERE id = $1 AND tenant_id = $2`,
      [int(body.assessment_id, 0), tenantId]
    );
    const paper = a.rows[0];
    if (!paper) throw new AiError(404, 'AI_ASSESSMENT_NOT_FOUND', 'Assessment not found in your institute');
    if (Number(paper.batch_id) !== Number(batchId)) throw new AiError(400, 'AI_CONTEXT_MISMATCH', 'assessment_id belongs to another batch');
    // §5.3: "Never auto-publish into a live batch." Attaching generated items to
    // an already-active paper would put them in front of students mid-exam,
    // whatever their individual status column says.
    if (!['draft', 'scheduled'].includes(paper.status)) {
      await logGuardrailEvent({ tenantId, event: 'out_of_scope', code: 'AI_LIVE_PAPER_REFUSED', userId: user.id,
        detail: { assessment_id: paper.id, status: paper.status } });
      throw new AiError(409, 'AI_LIVE_PAPER_REFUSED',
        `Questions cannot be generated into a ${paper.status} paper. Create a draft paper, let the AI fill it, then publish it yourself.`);
    }
    assessmentId = paper.id;
    paperMarks = Number(paper.marks_per_correct) || null;
    paperNegative = Number(paper.negative_marks);
  }

  // ── budget: checked before the provider call, not after ──────────────────
  const projected = guard.estimateCostPaise({ model, promptTokens: 1200, completionTokens: int(cfg.maxOutputTokens, 2000) });
  const gate = await assertBudget({ tenantId, user, kind: 'question_set', projectedCostPaise: projected });

  // ── server-assembled context ─────────────────────────────────────────────
  const [existingQuestions, materials] = await Promise.all([
    loadExistingQuestions(tenantId, batchId, chapter),
    loadMaterialTitles(tenantId, batchId, batch.course_id),
  ]);

  // Marks default to the target paper's own policy when there is one, so a
  // generated item cannot arrive with marks that contradict the paper it joins.
  const marks = Number(body.marks) > 0 ? Number(body.marks) : (paperMarks || 4);
  const negativeMarks = Number.isFinite(Number(body.negative_marks)) && Number(body.negative_marks) >= 0
    ? Number(body.negative_marks)
    : (Number.isFinite(paperNegative) ? paperNegative : Math.min(1, marks));
  const temperature = Number.isFinite(cfg.temperature) ? cfg.temperature : 0.2;
  // A prompt the scrubber cannot make safe is a REFUSAL with a code, not a 500:
  // AI_PII_UNSAFE / AI_PROMPT_TOO_LARGE / AI_CROSS_STUDENT_DATA all surface here.
  let prompt;
  try {
    prompt = guard.buildQuestionPrompt({
      courseTitle: batch.course_title,
      subject: truncate(String(body.subject || '').trim(), 120) || null,
      chapter,
      difficulty: ['easy', 'medium', 'hard'].includes(body.difficulty) ? body.difficulty : 'medium',
      bloom_level: ['remember', 'understand', 'apply', 'analyze', 'evaluate', 'create'].includes(body.bloom_level) ? body.bloom_level : 'apply',
      stream: batch.course_level,
      count,
      marks,
      negative_marks: negativeMarks,
      existingQuestions,
      materialTitles: materials.map((m) => m.title),
      max_options_per_question: int(budget.max_options_per_question, 8),
    });
  } catch (err) {
    const mapped = toAiError(err);
    await logGuardrailEvent({ tenantId, event: mapped.code === 'AI_CROSS_STUDENT_DATA' ? 'refused' : 'pii_scrubbed',
      code: mapped.code, userId: user.id, detail: { kind: 'question_set', ...(mapped.detail || {}) } });
    throw mapped;
  }

  if (prompt.redactions && (prompt.redactions.emails || prompt.redactions.phones)) {
    await logGuardrailEvent({ tenantId, event: 'pii_scrubbed', code: 'AI_PII_SCRUBBED', userId: user.id,
      detail: { kind: 'question_set', ...prompt.redactions } });
  }

  const source = {
    course_id: Number(batch.course_id), batch_id: Number(batchId), chapter,
    subject: String(body.subject || '').trim() || null,
    difficulty: body.difficulty || 'medium', bloom_level: body.bloom_level || 'apply',
    count, assessment_id: assessmentId, material_titles_used: materials.length,
    existing_questions_considered: existingQuestions.length,
  };
  const generation = await createGeneration({ tenantId, kind: 'question_set', model,
    temperature, source, userId: user.id });

  // ── the call ─────────────────────────────────────────────────────────────
  const startedAt = Date.now();
  let completion;
  try {
    completion = await provider.complete({
      system: prompt.system, user: prompt.user, json: true,
      temperature, model, tenantId,
    });
  } catch (err) {
    const mapped = toAiError(err);
    await finishGeneration(generation.id, { status: 'failed', rejected: [{ index: null, errors: [mapped.code, mapped.message] }], errorCode: mapped.code, latencyMs: Date.now() - startedAt });
    // The attempt is ledgered at zero tokens so a misconfigured or abusive
    // client shows up in the tenant's request count instead of nowhere.
    await recordUsage({ tenantId, model, promptTokens: 0, completionTokens: 0 });
    mapped.generationId = generation.id;
    throw mapped;
  }
  const latencyMs = Date.now() - startedAt;
  const usageCost = guard.estimateCostPaise({ model,
    promptTokens: completion.usage.prompt_tokens, completionTokens: completion.usage.completion_tokens });

  // ── validate BEFORE persisting ───────────────────────────────────────────
  const parsed = guard.extractJson(completion.text);
  if (parsed.error) {
    await finishGeneration(generation.id, { status: 'rejected', rejected: [{ index: null, errors: [parsed.error] }],
      usage: { prompt_tokens: completion.usage.prompt_tokens, completion_tokens: completion.usage.completion_tokens, cost_paise: usageCost },
      errorCode: 'AI_SCHEMA_INVALID', latencyMs });
    await recordUsage({ tenantId, model, promptTokens: completion.usage.prompt_tokens, completionTokens: completion.usage.completion_tokens });
    const err = new AiError(422, 'AI_SCHEMA_INVALID', 'The model did not return parseable JSON, so nothing was saved', { reason: parsed.error });
    err.generationId = generation.id;
    throw err;
  }

  const rawItems = Array.isArray(parsed.value) ? parsed.value
    : (Array.isArray(parsed.value && parsed.value.questions) ? parsed.value.questions : null);
  if (!rawItems) {
    await finishGeneration(generation.id, { status: 'rejected', rejected: [{ index: null, errors: ['response JSON is neither an array nor {questions:[...]}'] }],
      usage: { prompt_tokens: completion.usage.prompt_tokens, completion_tokens: completion.usage.completion_tokens, cost_paise: usageCost },
      errorCode: 'AI_SCHEMA_INVALID', latencyMs });
    await recordUsage({ tenantId, model, promptTokens: completion.usage.prompt_tokens, completionTokens: completion.usage.completion_tokens });
    const err = new AiError(422, 'AI_SCHEMA_INVALID', 'Unexpected JSON shape from the model');
    err.generationId = generation.id;
    throw err;
  }

  const accepted = [];
  const rejected = [];
  rawItems.slice(0, Math.max(count, 1)).forEach((raw, i) => {
    const v = guard.validateGeneratedQuestion(raw, {
      chapter, subject: body.subject || null,
      difficulty: body.difficulty, bloom_level: body.bloom_level,
      marks, negative_marks: negativeMarks,
      max_options_per_question: int(budget.max_options_per_question, 8),
    });
    if (v.ok) accepted.push({ index: i, value: v.value, warnings: v.warnings });
    else rejected.push({ index: i, errors: v.errors, warnings: v.warnings, question_text: truncate(raw && (raw.question_text || raw.question), 160) });
  });

  if (!accepted.length) {
    await finishGeneration(generation.id, { status: 'rejected', rejected,
      usage: { prompt_tokens: completion.usage.prompt_tokens, completion_tokens: completion.usage.completion_tokens, cost_paise: usageCost },
      errorCode: 'AI_SCHEMA_INVALID', latencyMs });
    await logGuardrailEvent({ tenantId, event: 'schema_rejected', code: 'AI_SCHEMA_REJECTED', userId: user.id,
      detail: { kind: 'question_set', generation_id: Number(generation.id), rejected: rejected.length } });
    await recordUsage({ tenantId, model, promptTokens: completion.usage.prompt_tokens, completionTokens: completion.usage.completion_tokens });
    const err = new AiError(422, 'AI_SCHEMA_REJECTED',
      `All ${rejected.length} generated item(s) failed structural validation and nothing was saved`, { rejected });
    err.generationId = generation.id;
    throw err;
  }

  // ── persist, as drafts, in one transaction ───────────────────────────────
  const client = await pool.connect();
  const stored = [];
  try {
    await client.query('BEGIN');
    for (const item of accepted) {
      // Guardrail 2, the write itself: status is a literal 'draft', and the only
      // other columns come from the validated value. There is no `body.status`,
      // no model-controlled status, and no UPDATE after the insert.
      const ins = await client.query(
        `INSERT INTO assessment_questions
           (assessment_id, batch_id, course_id, subject, chapter, difficulty, bloom_level,
            question_text, options, correct_options, answer_type, explanation_text,
            marks, negative_marks, time_seconds, status, created_by, tenant_id,
            generation_id, ai_model, ai_prompt_version, ai_temperature, is_ai_generated)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb,$11,$12,$13,$14,$15,'draft',$16,$17,$18,$19,$20,$21,true)
         RETURNING id, status, assessment_id, batch_id, chapter, difficulty, bloom_level,
                   question_text, options, correct_options, answer_type, explanation_text,
                   marks, negative_marks, time_seconds, subject, tenant_id, created_by,
                   generation_id, ai_model, ai_prompt_version, ai_temperature, is_ai_generated`,
        [assessmentId, Number(batchId), Number(batch.course_id), item.value.subject, item.value.chapter,
          item.value.difficulty, item.value.bloom_level, item.value.question_text,
          JSON.stringify(item.value.options), JSON.stringify(item.value.correct_options),
          item.value.answer_type, item.value.explanation_text, item.value.marks, item.value.negative_marks,
          item.value.time_seconds, Number(user.id) || null, tenantId, generation.id,
          model, guard.PROMPT_VERSION, temperature.toFixed(3)]
      );
      stored.push(ins.rows[0]);
    }
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* nothing to unwind */ }
    await finishGeneration(generation.id, { status: 'failed', rejected, errorCode: 'AI_PERSIST_FAILED',
      usage: { prompt_tokens: completion.usage.prompt_tokens, completion_tokens: completion.usage.completion_tokens, cost_paise: usageCost }, latencyMs });
    await recordUsage({ tenantId, model, promptTokens: completion.usage.prompt_tokens, completionTokens: completion.usage.completion_tokens });
    console.error(`[AI] question persist failed (generation ${generation.id}): ${err.message}`);
    throw new AiError(500, 'AI_PERSIST_FAILED', 'Generated questions could not be saved', { reason: String(err.message).slice(0, 200) });
  } finally {
    client.release();
  }

  await finishGeneration(generation.id, {
    status: rejected.length ? 'partial' : 'completed',
    rejected, acceptedCount: stored.length,
    usage: { prompt_tokens: completion.usage.prompt_tokens, completion_tokens: completion.usage.completion_tokens, cost_paise: usageCost },
    latencyMs,
  });
  const usage = await recordUsage({ tenantId, model,
    promptTokens: completion.usage.prompt_tokens, completionTokens: completion.usage.completion_tokens });

  return {
    generation_id: Number(generation.id),
    model,
    prompt_version: guard.PROMPT_VERSION,
    temperature,
    status: rejected.length ? 'partial' : 'completed',
    // Guardrail 2, the read side: everything below is author-view. Only a
    // teacher/admin can be here at all (canAccessBatch above), and students get
    // these questions only after PUT /api/assessments/questions/:id.
    questions: stored,
    rejected,
    notice: 'Saved as DRAFT questions. They are invisible to students until a teacher publishes them through the assessment endpoints.',
    usage: {
      prompt_tokens: completion.usage.prompt_tokens,
      completion_tokens: completion.usage.completion_tokens,
      cost_paise: usage.cost_paise,
      cost_inr: usage.cost_inr,
    },
    budget: {
      monthly_limit_paise: Number(gate.cfg.monthly_limit_paise),
      month_spent_paise: gate.spend.cost_paise + usage.cost_paise,
    },
  };
}

function budgetAllowedModel(budget, model) {
  const list = Array.isArray(budget.allowed_models) ? budget.allowed_models : [];
  // Empty allowlist = "whatever AI_MODEL is" (see migration 013); a request for a
  // different model is ignored rather than honoured, so an allowlist can never be
  // widened by a body parameter.
  if (!list.length) return false;
  return list.map(String).includes(String(model));
}

// ── 2. DOUBT TUTOR (guardrails 4, 5, 6, 7) ──────────────────────────────────

/**
 * Answer one student's own doubt using only that batch's material titles.
 * `body.doubt_id` is resolved server-side and ownership-checked; `body.text` is
 * the only free text that may reach a prompt, and only after scrubbing.
 */
async function answerDoubt({ user, body = {} }) {
  const tenantId = tenantIdOf(user);
  const budget = await getBudget(tenantId);
  if (!boolSetting(budget.doubt_tutor_enabled, true)) {
    await logGuardrailEvent({ tenantId, event: 'kill_switch', code: 'AI_TUTOR_DISABLED', userId: user.id, detail: { kind: 'doubt_answer' } });
    throw new AiError(403, 'AI_TUTOR_DISABLED', 'The AI study tutor is switched off for your institute.');
  }

  let batchId = null;
  let doubtText = '';
  let subject = null;
  let chapter = null;
  let doubtId = null;

  if (body.doubt_id) {
    const d = await pool.query(
      `SELECT id, batch_id, student_id, title, description, subject, chapter, tenant_id
         FROM batch_doubts WHERE id = $1 AND tenant_id = $2`,
      [int(body.doubt_id, 0), tenantId]
    );
    const doubt = d.rows[0];
    if (!doubt) throw new AiError(404, 'AI_DOUBT_NOT_FOUND', 'Doubt not found in your institute');

    // Guardrail 5, ownership first: a student may only run the tutor over their
    // OWN doubt. A classmate's doubt is visible in the batch thread, but copying
    // it into a third-party prompt is exactly the cross-student path §5.2 forbids.
    const isAsker = String(doubt.student_id) === String(user.id);
    const isStudentRole = user.role === 'student' || !!user.is_demo;
    if (isStudentRole && !isAsker) {
      await logGuardrailEvent({ tenantId, event: 'out_of_scope', code: 'AI_DOUBT_NOT_YOURS', userId: user.id,
        detail: { kind: 'doubt_answer', doubt_id: doubt.id } });
      throw new AiError(403, 'AI_DOUBT_NOT_YOURS', 'The tutor only answers your own doubts. Ask yours in the batch doubt thread.', { doubt_id: doubt.id });
    }
    if (!isAsker && !(await canAccessBatch(user, doubt.batch_id))) {
      await logGuardrailEvent({ tenantId, event: 'out_of_scope', code: 'OUT_OF_SCOPE', userId: user.id, detail: { kind: 'doubt_answer', doubt_id: doubt.id } });
      throw new AiError(403, 'OUT_OF_SCOPE', 'This doubt is not yours to ask about', { doubt_id: doubt.id });
    }
    batchId = doubt.batch_id;
    doubtId = doubt.id;
    doubtText = `${doubt.title}\n${doubt.description}`;
    subject = doubt.subject;
    chapter = doubt.chapter;
  } else {
    if (user.role !== 'student' && !user.is_demo) {
      // Staff must go through a doubt_id: an ad-hoc staff prompt is a different
      // feature (question drafting), and this keeps the tutor's surface small.
      throw new AiError(400, 'AI_BAD_REQUEST', 'doubt_id is required for staff; students may send batch_id and text');
    }
    batchId = int(body.batch_id, 0);
    doubtText = String(body.text || '').trim();
    subject = truncate(String(body.subject || '').trim(), 100) || null;
    chapter = truncate(String(body.chapter || '').trim(), 150) || null;
  }

  if (!batchId) throw new AiError(400, 'AI_BAD_REQUEST', 'batch_id is required');
  if (doubtText.length < 5) throw new AiError(400, 'AI_BAD_REQUEST', 'The doubt is too short to help with');
  if (doubtText.length > 1200) throw new AiError(413, 'AI_DOUBT_TOO_LONG', 'Keep the doubt under 1200 characters');

  // Guardrail 5, before any spend: refuse off-syllabus/unsafe requests locally.
  const refusal = guard.classifyRefusal(doubtText);
  if (refusal.refused) {
    await logGuardrailEvent({ tenantId, event: 'refused', code: refusal.code, userId: user.id,
      detail: { kind: 'doubt_answer', batch_id: batchId, length: doubtText.length } });
    return {
      refused: true, code: refusal.code, reason: refusal.reason,
      answer: refusal.reason, ai_generated: true, verified_by_teacher: false,
      sources: [], doubt_id: doubtId,
    };
  }

  if (!(await canAccessBatch(user, batchId))) {
    await logGuardrailEvent({ tenantId, event: 'out_of_scope', code: 'OUT_OF_SCOPE', userId: user.id, detail: { kind: 'doubt_answer', batch_id: batchId } });
    throw new AiError(403, 'OUT_OF_SCOPE', 'You are not enrolled in this batch', { batch_id: batchId });
  }
  const batch = await loadBatchContext(tenantId, batchId, body.course_id);

  const cfg = provider.resolveConfig(tenantId);
  const model = cfg.model;
  assertPriced(model);

  const projected = guard.estimateCostPaise({ model: model || 'gpt-4o-mini', promptTokens: 700, completionTokens: 500 });
  await assertBudget({ tenantId, user, kind: 'doubt_answer', projectedCostPaise: projected, budget });

  // Context: this batch's material titles + lecture titles + (when a transcript
  // exists for this batch's own class) a short excerpt. Never another student.
  const [materials, lectures, forbidden] = await Promise.all([
    loadMaterialTitles(tenantId, batchId, batch.course_id, 8),
    loadLectureTitles(tenantId, batchId, 5),
    loadForbiddenStudentValues(tenantId, batchId, user.id),
  ]);
  const transcriptExcerpt = await loadTranscriptExcerptForBatch(tenantId, batchId, body.class_id);

  let prompt;
  try {
    prompt = guard.buildDoubtPrompt({
      doubtText, subject, chapter, batchId,
      materialTitles: materials.map((m) => m.title),
      lectureTitles: lectures.map((l) => l.title),
      transcriptExcerpt,
      forbiddenValues: forbidden,
      temperature: 0.3,
    });
  } catch (err) {
    const mapped = toAiError(err);
    await logGuardrailEvent({ tenantId, event: mapped.code === 'AI_CROSS_STUDENT_DATA' ? 'refused' : 'pii_scrubbed',
      code: mapped.code, userId: user.id, detail: { kind: 'doubt_answer', ...(mapped.detail || {}) } });
    throw mapped;
  }
  if (prompt.refused) {
    await logGuardrailEvent({ tenantId, event: 'refused', code: prompt.refused.code, userId: user.id,
      detail: { kind: 'doubt_answer', batch_id: batchId } });
    return { refused: true, code: prompt.refused.code, reason: prompt.refused.reason,
      answer: prompt.refused.reason, ai_generated: true, verified_by_teacher: false, sources: [], doubt_id: doubtId };
  }
  if (prompt.redactions.emails || prompt.redactions.phones) {
    await logGuardrailEvent({ tenantId, event: 'pii_scrubbed', code: 'AI_PII_SCRUBBED', userId: user.id,
      detail: { kind: 'doubt_answer', ...prompt.redactions } });
  }

  const generation = await createGeneration({ tenantId, kind: 'doubt_answer', model, temperature: 0.3,
    source: { batch_id: Number(batchId), doubt_id: doubtId, subject, chapter, material_titles: materials.length,
      asking_student_id: Number(user.id) }, userId: user.id });

  const startedAt = Date.now();
  let completion;
  try {
    completion = await provider.complete({ system: prompt.system, user: prompt.user, json: true, temperature: 0.3, model, tenantId });
  } catch (err) {
    const mapped = toAiError(err);
    await finishGeneration(generation.id, { status: 'failed', rejected: [{ errors: [mapped.code, mapped.message] }], errorCode: mapped.code, latencyMs: Date.now() - startedAt });
    await recordUsage({ tenantId, model });
    mapped.generationId = generation.id;
    throw mapped;
  }

  const parsed = guard.extractJson(completion.text);
  const usageCost = guard.estimateCostPaise({ model,
    promptTokens: completion.usage.prompt_tokens, completionTokens: completion.usage.completion_tokens });

  if (parsed.error) {
    await finishGeneration(generation.id, { status: 'rejected', rejected: [{ errors: [parsed.error] }],
      usage: { prompt_tokens: completion.usage.prompt_tokens, completion_tokens: completion.usage.completion_tokens, cost_paise: usageCost },
      errorCode: 'AI_SCHEMA_INVALID', latencyMs: Date.now() - startedAt });
    await recordUsage({ tenantId, model, promptTokens: completion.usage.prompt_tokens, completionTokens: completion.usage.completion_tokens });
    const err = new AiError(502, 'AI_SCHEMA_INVALID', 'The tutor could not produce a usable answer', { reason: parsed.error });
    err.generationId = generation.id;
    throw err;
  }

  // Guardrail 5's sources: only rows we loaded, only for this tenant. The model
  // can only point at an index; it cannot supply a URL or a title of its own.
  const sourceRows = materials.concat(lectures).filter((s) => Number(s.tenant_id || tenantId) === Number(tenantId));
  let built;
  try {
    built = guard.buildDoubtReply(parsed.value, {
      sources: sourceRows, tenantId, forbiddenValues: forbidden, model,
    });
  } catch (err) {
    // The REPLY contained a classmate's data or a contact detail: refuse to show
    // it, log the event, and still ledger the spend (the tokens were used).
    const mapped = toAiError(err);
    await finishGeneration(generation.id, { status: 'rejected', rejected: [{ errors: [mapped.code] }],
      errorCode: mapped.code, latencyMs: Date.now() - startedAt,
      usage: { prompt_tokens: completion.usage.prompt_tokens, completion_tokens: completion.usage.completion_tokens, cost_paise: usageCost } });
    await logGuardrailEvent({ tenantId, event: mapped.code === 'AI_CROSS_STUDENT_DATA' ? 'refused' : 'pii_scrubbed',
      code: mapped.code, userId: user.id, detail: { kind: 'doubt_answer', generation_id: Number(generation.id) } });
    await recordUsage({ tenantId, model, promptTokens: completion.usage.prompt_tokens, completionTokens: completion.usage.completion_tokens });
    mapped.generationId = generation.id;
    throw mapped;
  }
  if (built.error) {
    await finishGeneration(generation.id, { status: 'rejected', rejected: [{ errors: [built.error] }],
      usage: { prompt_tokens: completion.usage.prompt_tokens, completion_tokens: completion.usage.completion_tokens, cost_paise: usageCost },
      errorCode: 'AI_SCHEMA_INVALID', latencyMs: Date.now() - startedAt });
    await recordUsage({ tenantId, model, promptTokens: completion.usage.prompt_tokens, completionTokens: completion.usage.completion_tokens });
    throw new AiError(502, 'AI_SCHEMA_INVALID', `The tutor could not produce a usable answer: ${built.error}`, { generation_id: Number(generation.id) });
  }

  const reply = built.reply;
  await finishGeneration(generation.id, { status: 'completed', output: reply, acceptedCount: 1,
    usage: { prompt_tokens: completion.usage.prompt_tokens, completion_tokens: completion.usage.completion_tokens, cost_paise: usageCost },
    latencyMs: Date.now() - startedAt });
  const usage = await recordUsage({ tenantId, model,
    promptTokens: completion.usage.prompt_tokens, completionTokens: completion.usage.completion_tokens });

  return {
    ...reply,
    doubt_id: doubtId,
    batch_id: Number(batchId),
    generation_id: Number(generation.id),
    usage: { prompt_tokens: completion.usage.prompt_tokens, completion_tokens: completion.usage.completion_tokens,
      cost_paise: usage.cost_paise, cost_inr: usage.cost_inr },
  };
}

async function loadTranscriptExcerptForBatch(tenantId, batchId, classIdRaw) {
  // An excerpt is only ever taken from a transcript of THIS tenant and THIS
  // batch, and only when the caller named a class in that batch.
  if (!classIdRaw) return '';
  const classId = int(classIdRaw, 0);
  if (!classId) return '';
  const owns = await pool.query('SELECT 1 AS ok FROM live_classes WHERE id = $1 AND batch_id = $2 AND tenant_id = $3', [classId, batchId, tenantId]);
  if (!owns.rows.length) return '';
  const r = await pool.query(
    `SELECT text FROM recording_transcripts
      WHERE class_id = $1 AND tenant_id = $2 AND status = 'completed'
      ORDER BY completed_at DESC NULLS LAST LIMIT 1`,
    [classId, tenantId]
  );
  return r.rows.length ? String(r.rows[0].text || '') : '';
}

// ── 3. TRANSCRIPTION (guardrail 9) ───────────────────────────────────────────

function recordingAccess(user) {
  // Queueing work costs money, so only staff may ask for it; students consume an
  // existing transcript through the scoped read below.
  return isPrivileged(user) || user.role === 'teacher';
}

async function loadRecordingForTenant(tenantId, recordingId) {
  const r = await pool.query(
    `SELECT cr.id, cr.class_id, cr.tenant_id, cr.status AS recording_status, cr.file_path, cr.file_name,
            cr.duration, lc.batch_id, lc.title AS class_title, lc.tenant_id AS class_tenant_id
       FROM class_recordings cr
       JOIN live_classes lc ON lc.id = cr.class_id
      WHERE cr.id = $1 AND cr.tenant_id = $2`,
    [recordingId, tenantId]
  );
  return r.rows[0] || null;
}

/**
 * Reused verbatim from recordingController: whatever the LMS already says about
 * "may this user watch this recording" is exactly the rule for "may this user
 * read what was said in it". A transcript is a more quotable copy of the class
 * than the video is, so this gate is not optional.
 */
async function canReadRecording(user, classId) {
  try {
    const rc = require('../controllers/recordingController');
    if (typeof rc.canReadClassRecordings !== 'function') throw new Error('canReadClassRecordings is not exported');
    return await rc.canReadClassRecordings(user, classId);
  } catch (err) {
    console.error(`[AI] transcript scope check unavailable, denying access: ${err.message}`);
    // Fail closed: if the shared gate cannot be consulted, no transcript leaves.
    return { ok: false, status: 503, error: 'Recording access check failed' };
  }
}

/**
 * Queue a recording for transcription. Idempotent by the
 * (recording_id, language) unique key, so a double-click or a cron that runs
 * while a row is already queued cannot create a second billable job.
 */
/**
 * The transcript languages the schema accepts.
 *
 * `recording_transcripts.language` carries a CHECK constraint over this list,
 * so an unsupported language must be refused HERE. It was not: the service
 * only truncated the string to 16 characters, so a client asking for, say,
 * "xx" (or a 500-character value) hit the constraint and the request failed
 * with a raw 500 and the SQL in the log — instead of a clean 400 saying which
 * languages are supported.
 */
const TRANSCRIPT_LANGUAGES = [
  'en', 'hi', 'mr', 'bn', 'ta', 'te', 'kn', 'ml',
  'gu', 'ur', 'pa', 'as', 'or', 'ne', 'mai', 'sa',
];

/**
 * Normalise and validate a transcript language.
 * @returns {string} the canonical code
 * @throws {AiError} 400 when the language is not supported
 */
function normaliseTranscriptLanguage(language) {
  const raw = String(language == null || language === '' ? 'en' : language).trim().toLowerCase();
  const code = raw.split(/[-_]/)[0].slice(0, 16);
  if (!TRANSCRIPT_LANGUAGES.includes(code)) {
    throw new AiError(
      400,
      'AI_BAD_REQUEST',
      `Unsupported transcription language '${raw}'. Supported: ${TRANSCRIPT_LANGUAGES.join(', ')}`
    );
  }
  return code;
}

async function transcribeRecording({ user, recordingId, language = 'en' }) {
  const tenantId = tenantIdOf(user);
  if (!recordingId) throw new AiError(400, 'AI_BAD_REQUEST', 'recording_id is required');
  if (!recordingAccess(user)) {
    throw new AiError(403, 'AI_ROLE_DENIED', 'Only teachers or administrators can queue a recording for transcription');
  }
  const budget = await getBudget(tenantId);
  if (!boolSetting(budget.transcription_enabled, true)) {
    await logGuardrailEvent({ tenantId, event: 'kill_switch', code: 'AI_TRANSCRIPTION_DISABLED', userId: user.id, detail: { recording_id: recordingId } });
    throw new AiError(403, 'AI_TRANSCRIPTION_DISABLED', 'Transcription is switched off for your institute');
  }

  const row = await loadRecordingForTenant(tenantId, recordingId);
  if (!row) throw new AiError(404, 'AI_RECORDING_NOT_FOUND', 'Recording not found in your institute');

  const access = await canReadRecording(user, row.class_id);
  if (!access.ok) throw new AiError(access.status || 403, access.code || 'OUT_OF_SCOPE', access.error || 'You cannot view this recording');

  const lang = normaliseTranscriptLanguage(language);
  const inserted = await pool.query(
    `INSERT INTO recording_transcripts (tenant_id, recording_id, class_id, batch_id, language, status, requested_by, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, 'pending', $6, NOW(), NOW())
     ON CONFLICT (recording_id, language) DO NOTHING
     RETURNING *`,
    [tenantId, row.id, row.class_id, row.batch_id, lang, user.id]
  );
  if (inserted.rows.length) {
    return { queued: true, already_queued: false, transcript: inserted.rows[0] };
  }
  const existing = await pool.query('SELECT * FROM recording_transcripts WHERE recording_id = $1 AND language = $2', [row.id, lang]);
  return { queued: existing.rows[0]?.status !== 'completed', already_queued: true, transcript: existing.rows[0] };
}

/**
 * Do the queued work. Called by a cron tick (server.js owns the schedule, not
 * this file) and safe to call at any rate:
 *   - no rows  -> returns {processed:0}, logs nothing
 *   - no keys  -> every row goes back to 'pending' with a 30-minute gate and one
 *                 log line per tick; nothing is thrown, nothing is charged
 *   - a crash  -> the 'running' row's lease expires and it is re-claimed
 * Rows are claimed with FOR UPDATE SKIP LOCKED plus a lease, the same two-guards
 * shape emailOutboxWorker.js uses.
 */
async function runTranscriptionQueue({ limit = 2, now = new Date(), maxAttempts = MAX_ATTEMPTS_DEFAULT, leaseMinutes = LEASE_MINUTES_DEFAULT, tenantId = null } = {}) {
  const cap = clamp(int(limit, 2), 1, 10);
  const claimParams = [now, cap, leaseMinutes];
  const claimSql = `
    WITH picked AS (
      SELECT id
        FROM recording_transcripts
       WHERE status IN ('pending','running')
         AND (next_attempt_at IS NULL OR next_attempt_at <= $1::timestamp)
         ${tenantId ? `AND tenant_id = $${claimParams.push(tenantId)}` : ''}
       ORDER BY created_at ASC
       FOR UPDATE SKIP LOCKED
       LIMIT $2
    )
    UPDATE recording_transcripts t
       SET status = 'running', attempts = t.attempts + 1, updated_at = $1::timestamp,
           next_attempt_at = $1::timestamp + make_interval(mins => $3::int)
      FROM picked p
     WHERE t.id = p.id
     RETURNING t.*`;

  let rows;
  try {
    rows = (await pool.query(claimSql, claimParams)).rows;
  } catch (err) {
    // A missing table (migration not applied yet) must not look like a provider
    // failure to whoever reads the log.
    console.error(`[AI] transcription queue could not claim rows: ${err.message}`);
    return { processed: 0, completed: 0, failed: 0, skipped: true, reason: 'claim_failed' };
  }
  if (!rows.length) return { processed: 0, completed: 0, failed: 0, skipped: true, reason: 'idle' };

  const out = { processed: rows.length, completed: 0, failed: 0, deferred: 0, results: [] };
  for (const row of rows) {
    const budget = await getBudget(row.tenant_id);
    const enabled = await isAiEnabled(row.tenant_id);
    if (!enabled || !boolSetting(budget.transcription_enabled, true)) {
      await deferTranscript(row.id, 'transcription disabled for this tenant', now, NO_KEY_BACKOFF_MINUTES, { decrementAttempts: true });
      await logGuardrailEvent({ tenantId: row.tenant_id, event: 'kill_switch', code: enabled ? 'AI_TRANSCRIPTION_DISABLED' : 'AI_DISABLED',
        detail: { recording_id: row.recording_id } });
      out.deferred += 1;
      continue;
    }
    if (!provider.isConfigured(row.tenant_id)) {
      // Idle-safe and fail-closed: no file is read, nothing is charged, and the
      // row stays resumable instead of being marked failed.
      await deferTranscript(row.id, 'AI provider is not configured (AI_API_KEY missing)', now, NO_KEY_BACKOFF_MINUTES, { decrementAttempts: true });
      out.deferred += 1;
      continue;
    }

    const rec = await loadRecordingForTenant(row.tenant_id, row.recording_id);
    if (!rec) {
      await failTranscript(row.id, 'recording row no longer exists', { permanent: true });
      out.failed += 1;
      continue;
    }
    let filePath = null;
    try {
      const rc = require('../controllers/recordingController');
      filePath = typeof rc.resolveRecordingFile === 'function' ? rc.resolveRecordingFile(rec.file_path, rec.file_name) : null;
    } catch (err) {
      console.error(`[AI] recording path resolver unavailable: ${err.message}`);
    }
    if (!filePath) {
      // A missing file usually means the retention purge got there first (see
      // recordingController#purgeExpiredRecordings). Retry a few times in case it
      // is still landing on disk, then stop and say so in last_error.
      const error = `recording file not found on disk (${truncate(rec.file_path, 120)})`;
      if (row.attempts >= maxAttempts) {
        await failTranscript(row.id, error, { permanent: true });
        await logGuardrailEvent({ tenantId: row.tenant_id, event: 'transcript_failed', code: 'AI_TRANSCRIPT_SOURCE_MISSING',
          detail: { transcript_id: Number(row.id), recording_id: Number(row.recording_id), attempts: row.attempts } });
        out.failed += 1;
      } else {
        await deferTranscript(row.id, error, now, 30);
        out.deferred += 1;
      }
      continue;
    }

    const startedAt = Date.now();
    try {
      const result = await provider.transcribe({ filePath, language: row.language, fileName: rec.file_name, tenantId: row.tenant_id });
      const text = String(result.text || '');
      const segments = Array.isArray(result.segments) ? result.segments.slice(0, 20000) : null;
      const minutes = Number(result.usage?.audio_minutes) || (Number(result.duration_seconds || rec.duration) || 0) / 60;
      const model = result.model || 'whisper-1';
      const r = await pool.query(
        `UPDATE recording_transcripts
            SET status = 'completed', text = $2, segments = $3::jsonb, duration_seconds = $4,
                word_count = $5, model = $6, prompt_version = $7, last_error = NULL,
                next_attempt_at = NULL, completed_at = NOW(), updated_at = NOW()
          WHERE id = $1
          RETURNING id`,
        [row.id, text, segments ? JSON.stringify(segments) : null,
          Number(result.duration_seconds || rec.duration) || null,
          text ? text.split(/\s+/).filter(Boolean).length : 0,
          String(model).slice(0, 120), guard.PROMPT_VERSION]
      );
      const usage = await recordUsage({ tenantId: row.tenant_id, model, audioMinutes: minutes.toFixed(2) });
      const generation = await createGeneration({ tenantId: row.tenant_id, kind: 'transcript', model,
        temperature: null, source: { recording_id: Number(row.recording_id), class_id: Number(row.class_id),
          batch_id: row.batch_id ? Number(row.batch_id) : null, language: row.language, audio_minutes: minutes.toFixed(2) },
        userId: row.requested_by });
      await finishGeneration(generation.id, { status: r.rows.length ? 'completed' : 'failed',
        output: { recording_transcript_id: Number(row.id), language: row.language, words: text.split(/\s+/).filter(Boolean).length },
        acceptedCount: 1,
        usage: { prompt_tokens: 0, completion_tokens: 0, cost_paise: usage.cost_paise },
        latencyMs: Date.now() - startedAt });
      out.completed += 1;
      out.results.push({ id: Number(row.id), status: 'completed', characters: text.length, cost_paise: usage.cost_paise });
    } catch (err) {
      const mapped = toAiError(err);
      const permanent = mapped.code === AI_ERROR_CODES.UNSUPPORTED || row.attempts >= maxAttempts;
      if (permanent) {
        await failTranscript(row.id, `${mapped.code}: ${truncate(mapped.message, 300)}`, { permanent: true });
        await logGuardrailEvent({ tenantId: row.tenant_id, event: 'transcript_failed', code: mapped.code,
          detail: { transcript_id: Number(row.id), recording_id: Number(row.recording_id), attempts: row.attempts } });
        out.failed += 1;
      } else {
        await deferTranscript(row.id, `${mapped.code}: ${truncate(mapped.message, 300)}`, now, 5 * row.attempts);
        out.deferred += 1;
      }
      out.results.push({ id: Number(row.id), status: permanent ? 'failed' : 'retry', code: mapped.code });
    }
  }
  return out;
}

async function deferTranscript(id, error, now, minutes, { decrementAttempts = false } = {}) {
  await pool.query(
    `UPDATE recording_transcripts
        SET status = 'pending',
            ${decrementAttempts ? 'attempts = GREATEST(0, attempts - 1),' : ''}
            last_error = $2, updated_at = $3::timestamp,
            next_attempt_at = $3::timestamp + make_interval(mins => $4::int)
      WHERE id = $1`,
    [id, truncate(error, 400), now, clamp(int(minutes, 5), 1, 720)]
  );
}

async function failTranscript(id, error, { permanent = false } = {}) {
  await pool.query(
    `UPDATE recording_transcripts
        SET status = $2, last_error = $3, next_attempt_at = NULL, updated_at = NOW()
      WHERE id = $1`,
    [id, permanent ? 'failed' : 'pending', truncate(error, 400)]
  );
}

/**
 * Read a transcript. Every read path goes through canReadClassRecordings, so a
 * student who cannot watch the video cannot read its transcript, and another
 * tenant's id is a 404 rather than a 403.
 */
async function getTranscript({ user, recordingId, language = 'en' }) {
  const tenantId = tenantIdOf(user);
  const rec = await loadRecordingForTenant(tenantId, int(recordingId, 0));
  if (!rec) throw new AiError(404, 'AI_RECORDING_NOT_FOUND', 'Recording not found in your institute');
  const access = await canReadRecording(user, rec.class_id);
  if (!access.ok) throw new AiError(access.status || 403, access.code || 'OUT_OF_SCOPE', access.error || 'You cannot view this recording');

  const r = await pool.query(
    `SELECT id, tenant_id, recording_id, class_id, batch_id, language, status, text, segments,
            duration_seconds, word_count, model, prompt_version, attempts, last_error,
            created_at, updated_at, completed_at
       FROM recording_transcripts
      WHERE recording_id = $1 AND language = $2 AND tenant_id = $3`,
    [rec.id, normaliseTranscriptLanguage(language), tenantId]
  );
  if (!r.rows.length) throw new AiError(404, 'AI_TRANSCRIPT_NOT_FOUND', 'This recording has not been transcribed yet');
  const row = r.rows[0];
  // last_error is an operator diagnostic, not student-facing content.
  if (!isPrivileged(user) && user.role !== 'teacher') row.last_error = null;
  return row;
}

async function listTranscripts({ user, batchId, limit = 50 }) {
  const tenantId = tenantIdOf(user);
  if (!recordingAccess(user)) throw new AiError(403, 'AI_ROLE_DENIED', 'Not allowed to list transcripts');
  if (!(await canAccessBatch(user, batchId))) throw new AiError(403, 'OUT_OF_SCOPE', 'You are not assigned to this batch');
  const r = await pool.query(
    `SELECT id, recording_id, class_id, language, status, word_count, duration_seconds, model,
            prompt_version, attempts, created_at, completed_at
       FROM recording_transcripts
      WHERE tenant_id = $1 AND batch_id = $2
      ORDER BY created_at DESC LIMIT $3`,
    [tenantId, batchId, clamp(int(limit, 50), 1, 200)]
  );
  return r.rows;
}

// ── 4. Reads for authoring / admin (guardrails 2, 6, 7) ─────────────────────

async function listGenerations({ user, kind = null, limit = 25 }) {
  const tenantId = tenantIdOf(user);
  if (!isPrivileged(user) && user.role !== 'teacher') throw new AiError(403, 'AI_ROLE_DENIED', 'Not allowed to list AI generations');
  const params = [tenantId];
  let where = 'tenant_id = $1';
  if (kind && ['question_set', 'doubt_answer', 'transcript'].includes(kind)) {
    params.push(kind);
    where += ` AND kind = $${params.length}`;
  }
  params.push(clamp(int(limit, 25), 1, 100));
  const r = await pool.query(
    `SELECT id, kind, status, model, prompt_version, temperature, accepted_count, error_code,
            prompt_tokens, completion_tokens, cost_paise, latency_ms, created_at, finished_at, created_by, source
       FROM ai_generations WHERE ${where}
      ORDER BY created_at DESC LIMIT $${params.length}`,
    params
  );
  return r.rows;
}

/**
 * One generation, with its questions and its rejected items. The answer key is
 * included because the only caller who can pass the role gate is a teacher or
 * admin reviewing what the model produced — students are refused outright
 * (guardrail 2's read side).
 */
async function getGeneration({ user, id }) {
  const tenantId = tenantIdOf(user);
  if (!isPrivileged(user) && user.role !== 'teacher') throw new AiError(403, 'AI_ROLE_DENIED', 'Not allowed to read AI generations');
  const r = await pool.query(
    `SELECT g.*, (SELECT COALESCE(SUM(cost_paise),0)::bigint FROM ai_usage u WHERE u.tenant_id = g.tenant_id) AS tenant_total_paise
       FROM ai_generations g WHERE g.id = $1 AND g.tenant_id = $2`,
    [int(id, 0), tenantId]
  );
  const generation = r.rows[0];
  if (!generation) throw new AiError(404, 'AI_GENERATION_NOT_FOUND', 'Generation not found in your institute');

  let questions = [];
  if (generation.kind === 'question_set') {
    const q = await pool.query(
      `SELECT id, assessment_id, batch_id, course_id, subject, chapter, difficulty, bloom_level,
              question_text, options, correct_options, answer_type, explanation_text, marks,
              negative_marks, time_seconds, status, created_at
         FROM assessment_questions WHERE generation_id = $1 AND tenant_id = $2 ORDER BY id ASC`,
      [generation.id, tenantId]
    );
    questions = q.rows;
  }
  return { ...generation, questions };
}

/** Admin ledger view: today + this month, per model, plus recent refusals. */
async function usageSummary({ user, now = new Date() }) {
  const tenantId = tenantIdOf(user);
  if (!isPrivileged(user)) throw new AiError(403, 'AI_ROLE_DENIED', 'Only the institute owner or a sub-admin can read the AI ledger');
  const [month, budget, events, perModel] = await Promise.all([
    monthlySpendPaise(tenantId, now),
    getBudget(tenantId),
    pool.query(
      `SELECT event, code, COUNT(*)::int AS count, MAX(created_at) AS last_seen
         FROM ai_guardrail_events
        WHERE tenant_id = $1 AND created_at >= date_trunc('month', $2::date)
        GROUP BY event, code ORDER BY count DESC`,
      [tenantId, ymd(now)]
    ),
    pool.query(
      `SELECT model, SUM(requests)::int AS requests, SUM(prompt_tokens)::bigint AS prompt_tokens,
              SUM(completion_tokens)::bigint AS completion_tokens, SUM(audio_minutes)::numeric AS audio_minutes,
              SUM(cost_paise)::bigint AS cost_paise
         FROM ai_usage WHERE tenant_id = $1 AND usage_date >= date_trunc('month', $2::date)::date
        GROUP BY model ORDER BY SUM(cost_paise) DESC`,
      [tenantId, ymd(now)]
    ),
  ]);
  const limitPaise = Number(budget.monthly_limit_paise);
  return {
    month: ymd(now).slice(0, 7),
    monthly_limit_paise: limitPaise,
    monthly_limit_inr: paiseToFixed(limitPaise),
    month_spent_paise: month.cost_paise,
    month_spent_inr: paiseToFixed(month.cost_paise),
    month_requests: month.requests,
    utilisation_percent: limitPaise > 0 ? Math.round((month.cost_paise / limitPaise) * 1000) / 10 : null,
    per_student_daily_requests: Number(budget.per_student_daily_requests),
    per_staff_daily_requests: Number(budget.per_staff_daily_requests),
    kill_switch_on: await isAiEnabled(tenantId),
    models: perModel.rows,
    guardrail_events: events.rows,
    prices_as_of: guard.PRICE_TABLE_DATE,
    price_warning: 'Costs are estimated from a hand-maintained price table (see aiGuardrails.js). They are NOT a provider invoice.',
  };
}

/** Budget write. Owner-only, mirrored to ai_budget_audit like the money tables. */
async function updateBudget({ user, tenantId: targetTenantId, body = {} }) {
  if (!isPrivileged(user)) throw new AiError(403, 'AI_ROLE_DENIED', 'Only an administrator can change the AI budget');
  if (user.role !== 'admin' && Number(targetTenantId) !== tenantIdOf(user)) {
    throw new AiError(403, 'OUT_OF_SCOPE', 'Only the platform owner may change another institute’s budget');
  }
  const tenantId = Number(targetTenantId) || tenantIdOf(user);

  const existing = await pool.query('SELECT * FROM ai_budget WHERE tenant_id = $1', [tenantId]);
  const before = existing.rows[0] || null;

  // Column is paise; the API speaks rupees. paise/100 keeps the existing ceiling
  // when a caller changes only one knob.
  const monthlyInr = body.monthly_limit_inr !== undefined
    ? Number(body.monthly_limit_inr)
    : (before ? Number(before.monthly_limit_paise) / 100 : 5000);
  if (!Number.isFinite(monthlyInr) || monthlyInr < 0 || monthlyInr > 1000000) {
    throw new AiError(400, 'AI_BAD_REQUEST', 'monthly_limit_inr must be a number between 0 and 1000000');
  }
  const studentCap = clamp(int(body.per_student_daily_requests ?? (before ? before.per_student_daily_requests : 20), 20), 1, 200);
  const staffCap = clamp(int(body.per_staff_daily_requests ?? (before ? before.per_staff_daily_requests : 200), 200), 1, 5000);
  const maxQ = clamp(int(body.max_questions_per_call ?? (before ? before.max_questions_per_call : 25), 25), 1, 50);
  const maxOpts = clamp(int(body.max_options_per_question ?? (before ? before.max_options_per_question : 8), 8), 4, 8);
  const allowed = Array.isArray(body.allowed_models) ? body.allowed_models.map(String).slice(0, 20) : (before ? before.allowed_models || [] : []);
  // Every model named in an allowlist must be priced, or the ledger for it would
  // be zero and the ceiling decorative.
  const unknown = allowed.filter((m) => !guard.isPriced(m));
  if (unknown.length) {
    throw new AiError(400, 'AI_PRICE_UNKNOWN', `Unknown model prices in allowed_models: ${unknown.join(', ')}. Add them to PRICE_TABLE first.`);
  }

  const r = await pool.query(
    `INSERT INTO ai_budget (tenant_id, monthly_limit_paise, per_student_daily_requests, per_staff_daily_requests,
                            max_questions_per_call, max_options_per_question, allowed_models,
                            doubt_tutor_enabled, transcription_enabled, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,NOW())
     ON CONFLICT (tenant_id) DO UPDATE
       SET monthly_limit_paise = EXCLUDED.monthly_limit_paise,
           per_student_daily_requests = EXCLUDED.per_student_daily_requests,
           per_staff_daily_requests = EXCLUDED.per_staff_daily_requests,
           max_questions_per_call = EXCLUDED.max_questions_per_call,
           max_options_per_question = EXCLUDED.max_options_per_question,
           allowed_models = EXCLUDED.allowed_models,
           doubt_tutor_enabled = EXCLUDED.doubt_tutor_enabled,
           transcription_enabled = EXCLUDED.transcription_enabled,
           updated_at = NOW()
     RETURNING *`,
    [tenantId, Math.round(toPaise(monthlyInr.toFixed(2))), studentCap, staffCap, maxQ, maxOpts,
      JSON.stringify(allowed),
      body.doubt_tutor_enabled === undefined ? (before ? before.doubt_tutor_enabled : true) : !!body.doubt_tutor_enabled,
      body.transcription_enabled === undefined ? (before ? before.transcription_enabled : true) : !!body.transcription_enabled]
  );

  await pool.query(
    `INSERT INTO ai_budget_audit (tenant_id, changed_by, old_values, new_values)
     VALUES ($1, $2, $3::jsonb, $4::jsonb)`,
    [tenantId, user.id, before ? JSON.stringify(before) : null, JSON.stringify(r.rows[0])]
  );
  return r.rows[0];
}

/** GET /api/ai/status — what the admin screen needs before it offers a button. */
async function capabilityStatus({ user, now = new Date() }) {
  const tenantId = tenantIdOf(user);
  const cfg = provider.resolveConfig(tenantId);
  const problem = provider.configProblem(cfg);
  const budget = await getBudget(tenantId);
  const enabled = await isAiEnabled(tenantId);
  const spend = await monthlySpendPaise(tenantId, now);
  return {
    provider: cfg.provider,
    model: cfg.model,
    configured: !problem,
    // The reason a call would fail, in the operator's words. Never the key.
    not_configured_reason: problem || null,
    kill_switch_on: enabled,
    doubt_tutor_enabled: boolSetting(budget.doubt_tutor_enabled, true),
    transcription_enabled: boolSetting(budget.transcription_enabled, true),
    prompt_version: guard.PROMPT_VERSION,
    prices_as_of: guard.PRICE_TABLE_DATE,
    monthly_limit_paise: Number(budget.monthly_limit_paise),
    month_spent_paise: spend.cost_paise,
    fake_provider_installed: provider.hasFakeProvider(),
  };
}

/**
 * A student asking "what did the AI say about my doubt" may only read their own
 * generation, and only the doubt_answer kind. Ownership goes through
 * canViewStudent so the rule is the same one the rest of the LMS uses.
 */
async function ownDoubtAnswers({ user, limit = 10 }) {
  const tenantId = tenantIdOf(user);
  if (!(await canViewStudent(user, user.id))) throw new AiError(403, 'OUT_OF_SCOPE', 'Account not found');
  const r = await pool.query(
    `SELECT id, status, model, prompt_version, output, created_at
       FROM ai_generations
      WHERE tenant_id = $1 AND created_by = $2 AND kind = 'doubt_answer' AND status = 'completed'
      ORDER BY created_at DESC LIMIT $3`,
    [tenantId, user.id, clamp(int(limit, 10), 1, 50)]
  );
  return r.rows.map((row) => ({
    id: row.id, created_at: row.created_at, model: row.model, prompt_version: row.prompt_version,
    ...(row.output || {}),
  }));
}

/**
 * DPDP retention sweep: drop the *content* of AI payloads older than
 * AI_RETENTION_DAYS (default 30, per INTEGRATIONS doc §5.2) while keeping the
 * ai_generations row. The row is what makes "how many bad answers did prompt v3
 * produce?" answerable; the payload is what a leak would leak, and the ledger
 * does not need either.
 *
 * Transcripts are deliberately NOT swept: they are the product the institute paid
 * to make, and their exposure is governed by replay_retention_days on the
 * recording itself (recordingController owns that). Purging a transcript would
 * silently break the class replay a student can still watch.
 *
 * NOT SCHEDULED FROM HERE — server.js owns cron and is not mine to edit. Call it
 * from a daily tick: `require('./services/aiService').purgeExpiredPayloads()`.
 */
async function purgeExpiredPayloads({ now = new Date(), days = null } = {}) {
  const retentionDays = clamp(int(days !== null ? days : env('AI_RETENTION_DAYS', '30'), 30), 1, 365);
  const cutoff = new Date(now.getTime() - retentionDays * 86400000);
  const gens = await pool.query(
    `UPDATE ai_generations
        SET output = NULL, rejected = '[]'::jsonb
      WHERE created_at < $1::timestamp
        AND (output IS NOT NULL OR rejected <> '[]'::jsonb)`,
    [cutoff]
  );
  const prompts = await pool.query(
    `DELETE FROM ai_guardrail_events WHERE created_at < $1::timestamp`,
    [cutoff]
  );
  return {
    retention_days: retentionDays,
    generations_scrubbed: Number(gens.rowCount || 0),
    events_deleted: Number(prompts.rowCount || 0),
    cutoff,
  };
}

module.exports = {
  AiError,
  generateQuestions,
  answerDoubt,
  transcribeRecording,
  runTranscriptionQueue,
  getTranscript,
  listTranscripts,
  listGenerations,
  getGeneration,
  usageSummary,
  updateBudget,
  getBudget,
  capabilityStatus,
  ownDoubtAnswers,
  monthlySpendPaise,
  dailyRequestsByUser,
  recordUsage,
  isAiEnabled,
  logGuardrailEvent,
  purgeExpiredPayloads,
  // Exposed for tests and for the cron wiring; not part of the HTTP surface.
  _internals: { toAiError, loadBatchContext, loadForbiddenStudentValues, budgetAllowedModel,
    createGeneration, finishGeneration, assertPriced, recordingAccess, assertAuthoringRole, ymd },
};
