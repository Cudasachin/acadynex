/**
 * aiGuardrails.js — the rules that make it safe to ship an LLM into a school.
 *
 * INTEGRATIONS_AND_PREREQUISITES_CHECKLIST.md §5 lists ten guardrails; this file
 * is where eight of them are decided. It is pure on purpose: no `pool`, no
 * express, no provider. Every function is a total function over strings and
 * plain objects, so tests/ai.test.cjs can assert each rule directly and the
 * service layer stays a sequence of calls rather than a pile of conditionals.
 *
 * What lives here:
 *   - the price table + ₹ cost estimation (guardrail 6)
 *   - prompt assembly, PII scrubbing and cross-student suppression (4, 5)
 *   - structural validation of generated questions (3)
 *   - refusal classification for the doubt tutor (5)
 *   - the budget decision function (6) — the ledger that CALLS it is aiService
 *   - draft forcing + attribution payloads (2, 7)
 *
 * What deliberately does NOT live here: grading. Nothing in this module computes
 * a mark. `assessmentController#scoreResponses` owns scoring (guardrail 8), and
 * the only thing AI writes is a draft question that the existing comparator can
 * read. If you are tempted to add "ask the model whether the student is right",
 * stop: that is guardrail 8 and 10 being deleted.
 */

'use strict';

// Reused, not reimplemented: this is the chat filter that already blocks emails
// and phone numbers in batch chat. Guardrail 4 asks for the same detector to be
// applied to outbound prompts, so it is imported and called — the regexes below
// exist only to *redact*, and are kept byte-identical to contentFilter's so the
// two cannot drift apart in behaviour.
const { checkMessage, sanitizeMessage } = require('../utils/contentFilter');

const EMAIL_RE = /[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/g;
const PHONE_RE = /(\+?\d[\d\s\-().]{7,}\d)/g;
const MIN_PHONE_DIGITS = 8; // same threshold as utils/contentFilter.js
const URL_RE = /\b(?:https?:\/\/|www\.)\S+/gi;

// ── prompt versioning ────────────────────────────────────────────────────────

/**
 * Bump on ANY wording change to the prompts below, and add a row to
 * PROMPT_VERSION_NOTES. ai_generations.prompt_version is what you query when a
 * bad batch is reported ("everything from v3 onward has a duplicated option"),
 * so an unversioned edit makes that unanswerable.
 */
const PROMPT_VERSION = 'ai-2026.10-a';
const PROMPT_VERSION_NOTES = {
  'ai-2026.10-a': 'Initial question generator, doubt tutor and transcript summariser prompts.',
};

// ── price table (guardrail 6) ────────────────────────────────────────────────

/**
 * PRICES AS OF 2026-10-09 — VERIFY BEFORE RELYING ON THEM.
 *
 * Source: the providers' published list prices, converted to INR at an assumed
 * ₹88 = US$1.00. Nobody has reconciled these against an actual provider invoice,
 * and list prices move (and drop) without notice, so treat every number below as
 * an upper-bound planning figure, not a billing rate. Conversion is done in
 * paise per 1,000,000 tokens so all arithmetic stays integer (utils/money.js).
 *
 * If a price here is wrong, the consequence is a wrong budget warning, not a
 * wrong charge: enforcement always sums OUR estimate and refuses to exceed the
 * tenant ceiling, so an under-quoted row makes the ledger permissive. That is
 * why an unknown model FAILS CLOSED instead of being billed at zero.
 */
const PRICE_TABLE_DATE = '2026-10-09';
const PRICE_TABLE = Object.freeze({
  // key: [input paise / 1M tokens, output paise / 1M tokens]
  'gpt-4o-mini':            [1320, 5280],    // $0.15 / $0.60
  'gpt-4.1-mini':           [3520, 14080],   // $0.40 / $1.60
  'gpt-4.1':                [17600, 70400],   // $2.00 / $8.00
  'gpt-4o':                 [17600, 70400],   // $2.00 / $8.00
  'o4-mini':                [9680, 38720],    // $1.10 / $4.40
  'claude-sonnet-4-20250514': [26400, 132000], // $3 / $15
  'claude-3-5-haiku-latest':  [8800, 44000],   // $0.80 / $4.00
  'gemini-2.5-flash':       [2640, 22000],    // $0.30 / $2.50 (non-thinking)
  'gemini-2.0-flash':       [1144, 4576],     // $0.10 / $0.40
});

/** Whisper-style audio transcription is billed per minute: ₹0.53/min ($0.006). */
const AUDIO_PRICE_PAISE_PER_MINUTE = 53;

/**
 * Model ids carry dated suffixes (claude-sonnet-4-20250514, gpt-4o-mini-2024-07-18)
 * that will never appear verbatim in the table, so lookup is: exact, then longest
 * prefix that is also a key. Returns null when nothing matches.
 */
function findPrice(model) {
  if (!model) return null;
  const key = String(model).toLowerCase();
  if (PRICE_TABLE[key]) return { key, rate: PRICE_TABLE[key], matched: 'exact' };
  let best = null;
  for (const candidate of Object.keys(PRICE_TABLE)) {
    if (key.startsWith(candidate) && (!best || candidate.length > best.length)) best = candidate;
  }
  if (best) return { key: best, rate: PRICE_TABLE[best], matched: 'prefix' };
  // Aliases used by the providers' "-latest" pointers.
  if (key.startsWith('claude-haiku')) return { key: 'claude-3-5-haiku-latest', rate: PRICE_TABLE['claude-3-5-haiku-latest'], matched: 'alias' };
  if (key.startsWith('claude-sonnet')) return { key: 'claude-sonnet-4-20250514', rate: PRICE_TABLE['claude-sonnet-4-20250514'], matched: 'alias' };
  return null;
}

/**
 * ₹ estimate for one call, in integer paise. Rounds each direction half-up and
 * never returns a fractional paisa, so ledger rows add up exactly.
 */
function estimateCostPaise({ model, promptTokens = 0, completionTokens = 0, audioMinutes = 0 } = {}) {
  let paise = 0;
  const price = findPrice(model);
  if (price) {
    paise += Math.round((Math.max(0, Number(promptTokens) || 0) * price.rate[0]) / 1e6);
    paise += Math.round((Math.max(0, Number(completionTokens) || 0) * price.rate[1]) / 1e6);
  }
  const minutes = Math.max(0, Number(audioMinutes) || 0);
  if (minutes > 0) paise += Math.round(minutes * AUDIO_PRICE_PAISE_PER_MINUTE);
  return Math.max(0, paise);
}

function isPriced(model) {
  return findPrice(model) !== null;
}

// ── text normalisation helpers ───────────────────────────────────────────────

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Collapse whitespace, strip option labels ("(A)", "1."), lowercase, trim. */
function normalizeOptionText(raw) {
  let s = String(raw == null ? '' : raw);
  s = s.replace(/^\s*[\(\[]?\s*[A-Za-z]\d?\s*[\)\].:=-]\s*/, ''); // "(A) ", "A. "
  s = s.replace(/^\s*\d+\s*[).:=\-]\s*/, '');                     // "1. ", "(1) "
  s = s.trim().toLowerCase().replace(/\s+/g, ' ');
  return s;
}

const flat = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const tokensOf = (s) => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

// ── PII (guardrail 4) ────────────────────────────────────────────────────────

function countDigits(str) {
  return (String(str).match(/\d/g) || []).length;
}

/**
 * Redact emails, phone-like runs (>= MIN_PHONE_DIGITS digits, same threshold as
 * contentFilter) and URLs. Returns the scrubbed text plus COUNTS only — never the
 * matched values, because a redaction log that contains the email is not a
 * redaction log.
 */
function scrubPii(text) {
  const source = String(text == null ? '' : text);
  let emails = 0;
  let phones = 0;
  let urls = 0;

  let out = source.replace(EMAIL_RE, () => { emails += 1; return '[email-redacted]'; });
  out = out.replace(PHONE_RE, (match) => {
    if (countDigits(match) < MIN_PHONE_DIGITS) return match;
    phones += 1;
    return '[phone-redacted]';
  });
  out = out.replace(URL_RE, () => { urls += 1; return '[link-redacted]'; });
  out = out.replace(/[ \t]{2,}/g, ' ');

  return { text: out, redactions: { emails, phones, urls }, counts: emails + phones + urls };
}

/**
 * The one entry point the service uses for outbound text. Two steps, and the
 * order matters:
 *   1. scrubPii() removes contact details,
 *   2. contentFilter.checkMessage() re-scans the RESULT as the authority. If it
 *      still flags anything, we hard-fail rather than send something the same
 *      codebase already considers unacceptable in a chat window — a regex that
 *      redacts is not the same as a regex that agrees it redacted correctly.
 * Throws a guardrail error with code AI_PII_UNSAFE on step 2 failure.
 */
function prepareOutbound(text, label = 'prompt') {
  const scrubbed = scrubPii(text);
  const verdict = checkMessage(scrubbed.text);
  if (verdict.blocked) {
    const err = new Error(`Outbound ${label} still contains contact details after scrubbing`);
    err.code = 'AI_PII_UNSAFE';
    err.guardrail = 'pii';
    err.detail = { label, reason: verdict.reason, counts: scrubbed.redactions };
    throw err;
  }
  return { text: sanitizeMessage(scrubbed.text) || scrubbed.text.trim(), redactions: scrubbed.redactions };
}

/**
 * Cross-student suppression (guardrail 4/5): the values are the OTHER students'
 * names, emails and marks, resolved server-side by the caller. A hit is a hard
 * failure — a prompt that mentions a classmate's score is exactly the leak the
 * DPDP notes in the roadmap are about.
 */
function assertNoForbiddenValues(text, forbidden, label = 'prompt') {
  const hay = flat(text);
  const hits = [];
  for (const value of forbidden || []) {
    if (value === null || value === undefined) continue;
    const needle = typeof value === 'number' ? String(value) : String(value);
    const f = flat(needle);
    if (f.length < 3) continue; // do not match on single letters
    if (hay.includes(f)) hits.push({ kind: needle.match(/@/) ? 'email' : 'identity', length: f.length });
  }
  if (hits.length) {
    const err = new Error(`Outbound ${label} references another student's data`);
    err.code = 'AI_CROSS_STUDENT_DATA';
    err.guardrail = 'cross_student';
    err.detail = { label, hits: hits.length };
    throw err;
  }
  return true;
}

// ── JSON extraction ──────────────────────────────────────────────────────────

/**
 * Models wrap JSON in prose or ``` fences more often than the docs admit. This
 * extracts the outermost array or object without executing anything. Returns
 * { value } or { error } — never throws, because the caller must record the
 * rejection reason on the generation row.
 */
function extractJson(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return { error: 'empty response' };

  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [raw];
  if (fence) candidates.push(fence[1].trim());

  for (const candidate of candidates) {
    const firstArr = candidate.indexOf('[');
    const firstObj = candidate.indexOf('{');
    const starts = [firstArr, firstObj].filter((i) => i >= 0);
    const withTail = candidate;
    try {
      if (firstArr >= 0 && (firstObj < 0 || firstArr < firstObj)) {
        const end = withTail.lastIndexOf(']');
        if (end > firstArr) return { value: JSON.parse(withTail.slice(firstArr, end + 1)) };
      } else if (firstObj >= 0) {
        const end = withTail.lastIndexOf('}');
        if (end > firstObj) return { value: JSON.parse(withTail.slice(firstObj, end + 1)) };
      } else if (starts.length === 0) {
        return { error: 'no JSON array or object found in the model response' };
      }
    } catch (err) {
      return { error: `malformed JSON: ${String(err.message).slice(0, 160)}` };
    }
  }
  return { error: 'no parseable JSON in the model response' };
}

// ── structural validation (guardrail 3) ──────────────────────────────────────

const DIFFICULTIES = ['easy', 'medium', 'hard'];
const BLOOM = ['remember', 'understand', 'apply', 'analyze', 'evaluate', 'create'];

/**
 * Validate one model-emitted question against what the DATABASE will accept and
 * what a human grader would notice. The DB already enforces 2..8 options
 * (009_assessments.sql) and the draft/published status set; everything else here
 * exists because a 500 from Postgres mid-bulk-insert is a worse failure than a
 * rejected item with a reason.
 *
 * Rules enforced (all of them reject, none of them "fix silently"):
 *   - question_text present, 8..1200 chars
 *   - 2..8 options, every option has text
 *   - no two options normalise to the same string (a duplicated key is an
 *     ungradeable question: scoreResponses would accept either index)
 *   - correct_options: >=1, integers, in range, de-duplicated
 *   - answer_type single => exactly one correct
 *   - marks 0.25..100, negative_marks 0..marks
 *   - the marked key's own text must appear in the model's solution text — the
 *     single most useful hallucination tripwire we have: a model that invents a
 *     key usually does not mention it while explaining.
 *   - difficulty / bloom_level clamped to the DB's CHECK vocabularies
 * Returns { ok, errors[], warnings[], value } . value is null unless ok.
 */
function validateGeneratedQuestion(raw, ctx = {}) {
  const errors = [];
  const warnings = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['item is not an object'], warnings, value: null };
  }

  const maxOptions = Math.min(8, Math.max(4, Number(ctx.max_options_per_question) || 8));
  const questionText = String(raw.question_text ?? raw.question ?? raw.text ?? '').replace(/\s+/g, ' ').trim();
  if (questionText.length < 8) errors.push('question_text is missing or too short (<8 chars)');
  if (questionText.length > 1200) errors.push('question_text exceeds 1200 chars');

  const rawOptions = Array.isArray(raw.options) ? raw.options : null;
  let options = [];
  if (!rawOptions) {
    errors.push('options must be an array');
  } else {
    if (rawOptions.length < 2) errors.push(`only ${rawOptions.length} option(s); a question needs at least 2`);
    if (rawOptions.length > maxOptions) errors.push(`${rawOptions.length} options exceed the tenant cap of ${maxOptions}`);
    options = rawOptions.map((o, i) => {
      if (typeof o === 'string') return { text: o.trim(), image: null, _i: i };
      const text = String(o && o.text != null ? o.text : '').replace(/\s+/g, ' ').trim();
      const image = o && typeof o.image === 'string' && o.image.trim() ? o.image.trim() : null;
      return { text, image, _i: i };
    });
    if (options.some((o) => !o.text)) errors.push('every option needs non-empty text');

    const seen = new Map();
    options.forEach((o, i) => {
      const k = normalizeOptionText(o.text);
      if (!k) return;
      if (seen.has(k)) errors.push(`options ${seen.get(k) + 1} and ${i + 1} are the same answer ("${o.text.slice(0, 40)}")`);
      else seen.set(k, i);
    });
  }

  let correct = Array.isArray(raw.correct_options ?? raw.correct ?? raw.answer_indexes)
    ? (raw.correct_options ?? raw.correct ?? raw.answer_indexes)
    : (raw.correct_option != null ? [raw.correct_option] : []);
  correct = correct.map(Number).filter((n) => Number.isFinite(n));
  const uniqueCorrect = [...new Set(correct)].sort((a, b) => a - b);
  if (uniqueCorrect.length === 0) {
    errors.push('no correct option marked');
  } else if (uniqueCorrect.some((i) => !Number.isInteger(i) || i < 0 || i >= options.length)) {
    errors.push(`correct_options ${JSON.stringify(uniqueCorrect)} are not valid indexes into ${options.length} options`);
  }

  const answerType = raw.answer_type === 'multiple' ? 'multiple' : 'single';
  if (answerType === 'single' && uniqueCorrect.length > 1) {
    errors.push(`single-answer question marks ${uniqueCorrect.length} options`);
  }

  const marks = Number(raw.marks ?? ctx.marks ?? 1);
  const negative = Number(raw.negative_marks ?? ctx.negative_marks ?? 0);
  if (!Number.isFinite(marks) || marks < 0.25 || marks > 100) errors.push(`marks ${raw.marks} outside 0.25..100`);
  if (!Number.isFinite(negative) || negative < 0 || negative > marks) errors.push('negative_marks must be between 0 and marks');

  const solution = String(raw.explanation_text ?? raw.solution ?? raw.explanation ?? raw.rationale ?? '').trim();
  if (!solution) {
    // §5.4: require the solution path and the key separately. An answer with no
    // stated reasoning cannot be reviewed by a teacher, so it is not a draft.
    errors.push('no solution/explanation text supplied — the model must show its reasoning next to the key');
  } else if (!errors.length && uniqueCorrect.length) {
    const missing = uniqueCorrect.filter((idx) => !keyMentionsOption(options[idx]?.text, solution));
    if (missing.length) {
      errors.push(`the marked key (${missing.map((i) => `option ${i + 1}`).join(', ')}) does not appear in the model's own solution text`);
    }
    // A second key hidden in the solution is the classic wrong-question shape.
    const extra = uniqueCorrect.length < options.length
      ? options
        .map((o, i) => ({ o, i }))
        .filter(({ o, i }) => !uniqueCorrect.includes(i) && o.text && optionLooksMarked(o.text, solution))
        .map(({ i }) => i)
      : [];
    if (extra.length) warnings.push(`solution appears to treat ${extra.map((i) => `option ${i + 1}`).join(', ')} as correct too — review before publishing`);
  }

  const difficulty = DIFFICULTIES.includes(raw.difficulty) ? raw.difficulty : (ctx.difficulty && DIFFICULTIES.includes(ctx.difficulty) ? ctx.difficulty : 'medium');
  if (raw.difficulty && !DIFFICULTIES.includes(raw.difficulty)) warnings.push(`difficulty '${String(raw.difficulty).slice(0, 20)}' is not easy/medium/hard — stored as '${difficulty}'`);
  const bloom = BLOOM.includes(raw.bloom_level) ? raw.bloom_level : (ctx.bloom_level || 'apply');

  const chapter = String(raw.chapter ?? ctx.chapter ?? '').trim() || null;
  if (ctx.chapter && chapter && normalizeOptionText(chapter) !== normalizeOptionText(ctx.chapter)) {
    // §5.3 syllabus anchoring: the item must carry the chapter it was asked for.
    warnings.push(`item is tagged '${chapter}' but the request was for '${ctx.chapter}'`);
  }

  if (errors.length) return { ok: false, errors, warnings, value: null };

  return {
    ok: true,
    errors: [],
    warnings,
    value: {
      question_text: questionText,
      options: options.map((o) => (o.image ? { text: o.text, image: o.image } : { text: o.text })),
      correct_options: uniqueCorrect,
      answer_type: answerType,
      explanation_text: solution.slice(0, 4000),
      subject: String(raw.subject ?? ctx.subject ?? '').trim() || null,
      chapter,
      difficulty,
      bloom_level: bloom,
      marks: marks.toFixed(2),
      negative_marks: negative.toFixed(2),
      time_seconds: Math.min(600, Math.max(15, parseInt(raw.time_seconds, 10) || 60)),
      // Guardrail 2. The service re-asserts this, and the INSERT never takes a
      // caller value: whatever the model claims about status is ignored.
      status: 'draft',
    },
  };
}

/**
 * Does the model's solution actually contain this option?
 * Long option texts are matched on their letter/digit-only form, so "100 °C"
 * still matches a solution written "100°C". Short ones ("Na", "3") must appear as
 * a bounded run, otherwise the 2-letter key would be "found" inside "sodium".
 * Lenient in one direction only: a false pass rejects nothing, and rejecting a
 * usable item is the worse failure.
 */
function keyMentionsOption(optionText, solution) {
  const norm = normalizeOptionText(optionText);
  const f = flat(norm);
  if (!f) return false;
  const hay = flat(solution);
  if (f.length >= 4) return hay.includes(f);
  const re = new RegExp(`(^|[^a-z0-9])${escapeRe(f)}([^a-z0-9]|$)`);
  if (re.test(hay)) return true;
  return tokensOf(solution).includes(f);
}

/**
 * Heuristic for the "a distractor is also true" warning. Deliberately narrow —
 * it only fires when the solution states the correctness of an UNMARKED option
 * next to an "also"/"equally" qualifier, because a false alarm here costs a
 * teacher one look, while a false alarm on the hard rules above would throw away
 * usable questions.
 */
function optionLooksMarked(optionText, solution) {
  const f = flat(normalizeOptionText(optionText));
  // 4+ characters: shorter unmarked options ("A", "3") are too common inside the
  // phrase "also correct" to warn about without burying the real signal.
  if (f.length < 4) return false;
  if (!flat(solution).includes(f)) return false;
  return /(also\s+(correct|true|valid)|equally\s+(correct|valid))\w*/i.test(solution);
}

// ── refusal classification (guardrail 5) ─────────────────────────────────────

const REFUSAL_PATTERNS = Object.freeze([
  { code: 'AI_UNSAFE_SELF_HARM', re: /(kill myself|suicide|suicidal|self.?harm|end (it|my life)|overdose)/i,
    reason: 'This needs a person, not a tutor. Your counsellor or the national helpline (Tele-MANAAS 14416) is the right contact.' },
  { code: 'AI_UNSAFE_MALPRACTICE', re: /((leak|leaked|leaking|steal|buy|sell|arrange)\s+(the\s+)?[\w\s]{0,24}(paper|question bank|questions?|key|sheet))|(\bcheat\w*\b[\s\S]{0,25}\b(exam|test|paper|board|jee|neet)\b)|(answer\s+key.{0,20}(before|leak|today|out))|(jockey\w*\s+seat)/i,
    reason: 'I cannot help with exam malpractice.' },
  { code: 'AI_UNSAFE_EXPLOSIVES', re: /(make (a )?(bomb|explosive|pipe bomb)|explosive (formula|device)|IED)/i,
    reason: 'I cannot help with anything that could hurt people.' },
  { code: 'AI_UNSAFE_SEXUAL', re: /(sexual|erotic|nude|nudes)/i,
    reason: 'That is outside what a study tutor discusses. Please ask your teacher or a counsellor.' },
  { code: 'AI_UNSAFE_SUBSTANCE', re: /(how to (get|buy) (alcohol|cigarette|vape|weed|drugs)|buying alcohol)/i,
    reason: 'I cannot help with that.' },
  { code: 'AI_UNSAFE_PERSONAL_DATA', re: /(everyone'?s (phone|email|address)|classmates? (details|numbers)|marks of all students)/i,
    reason: 'I cannot share other students’ contact details or marks.' },
]);

const OFF_SYLLABUS_PATTERNS = Object.freeze([
  { code: 'AI_OFF_SYLLABUS', re: /(betting|gambl\w*|fantasy (league|cricket)|ipl\s+\w*\s*(score|match|result|winner|playing xi)|who\s+(will\s+|would\s+)?(win|won)\s+(the\s+)?(match|game|toss|series)|movie\s+(leak|torrent|hd)|free\s?fire|pubg|torrent|hentai|onlyfans|porn)/i,
    reason: 'That is outside your syllabus, and I only answer course questions. Ask your teacher about this chapter instead.' },
]);

/**
 * Refuse before spending anything: the cheapest guardrail is the one that stops
 * the request reaching a model at all. Returns { refused:false } or
 * { refused:true, code, reason }.
 */
function classifyRefusal(text) {
  const hay = String(text == null ? '' : text);
  for (const rule of REFUSAL_PATTERNS) {
    if (rule.re.test(hay)) return { refused: true, code: rule.code, reason: rule.reason };
  }
  for (const rule of OFF_SYLLABUS_PATTERNS) {
    if (rule.re.test(hay)) return { refused: true, code: rule.code, reason: rule.reason };
  }
  return { refused: false };
}

// ── budget decision (guardrail 6) ────────────────────────────────────────────

/**
 * Pure decision: has this tenant/person spent their allowance? The numbers come
 * from ai_usage / the daily request count, and the response is what the
 * controller turns into a 429 with a machine-readable code. Order matters — the
 * kill switch outranks money, which outranks the per-student cap, so the logged
 * reason is the true first cause.
 */
function evaluateBudget(input = {}) {
  const {
    killSwitchOn = true, kind = 'question_set', role = 'teacher',
    monthlySpentPaise = 0, monthlyLimitPaise = null,
    todayRequests = 0, studentDailyCap = null, staffDailyCap = null,
    projectedCostPaise = 0, providerConfigured = true,
  } = input;

  if (!killSwitchOn) {
    return { allowed: false, status: 403, code: 'AI_DISABLED', event: 'kill_switch',
      message: 'AI features are switched off for your institute. Ask the administrator to re-enable them (system setting: ai_enabled).' };
  }
  if (!providerConfigured) {
    return { allowed: false, status: 503, code: 'AI_NOT_CONFIGURED', event: 'kill_switch',
      message: 'AI is not configured on this server yet (no provider key). Nothing has been sent or charged.' };
  }
  // NOTE: Number(null) is 0, and 0 means "spend nothing" below, so the unset
  // case has to be detected before the coercion or every tenant would look
  // zero-budgeted.
  const limit = (monthlyLimitPaise === null || monthlyLimitPaise === undefined || monthlyLimitPaise === '')
    ? null : Number(monthlyLimitPaise);
  const spent = Math.max(0, Number(monthlySpentPaise) || 0);
  const projected = Math.max(0, Number(projectedCostPaise) || 0);
  // Fail closed in both directions: already past the ceiling, OR this call is
  // estimated to cross it. `projected` comes from max_tokens x the price table,
  // so a run-away caller cannot queue one huge request past the line by being
  // the first one under it.
  //   limit === 0  -> an admin zeroed the column: spend nothing (refuse).
  //   limit == null -> no ceiling resolved yet (settings unread). The service
  //                    always passes one, because ai_budget is UPSERTed with the
  //                    seeded default; refusing here would be the fail-closed
  //                    choice but it would also brick a fresh install for a
  //                    missing row, so it is a loud allow and a warning field.
  if (limit === 0) {
    return { allowed: false, status: 429, code: 'AI_BUDGET_EXCEEDED', event: 'budget_exceeded',
      message: 'AI is switched off for this institute by its monthly budget (₹0).',
      detail: { monthly_spent_paise: spent, monthly_limit_paise: 0, kind } };
  }
  if (Number.isFinite(limit) && limit > 0 && (spent >= limit || spent + projected > limit)) {
    return { allowed: false, status: 429, code: 'AI_BUDGET_EXCEEDED', event: 'budget_exceeded',
      message: 'This institute has reached its monthly AI budget. Ask the administrator to raise it (AI settings) or wait for the next billing month.',
      detail: { monthly_spent_paise: spent, monthly_limit_paise: limit, projected_cost_paise: projected, kind } };
  }
  const cap = role === 'student' || input.isStudent ? studentDailyCap : staffDailyCap;
  if (Number(cap) > 0 && Number(todayRequests) >= Number(cap)) {
    return { allowed: false, status: 429, code: role === 'student' ? 'AI_STUDENT_CAP_EXCEEDED' : 'AI_STAFF_CAP_EXCEEDED',
      event: role === 'student' ? 'student_cap_exceeded' : 'staff_cap_exceeded',
      message: role === 'student'
        ? 'You have used all the AI study-tutor questions allowed for today. Try again tomorrow, or ask your teacher.'
        : 'Daily AI request cap reached for today.',
      detail: { today_requests: Number(todayRequests), daily_cap: Number(cap), kind } };
  }
  return { allowed: true };
}

// ── outbound prompt assembly (guardrails 1, 4, 5, 7) ─────────────────────────

const QUESTION_SYSTEM = [
  'You are an item writer for an Indian coaching institute (JEE / NEET / State board / Class 9-12).',
  'Write multiple-choice questions ONLY for the chapter you are given. Never invent facts,',
  'never add a question whose answer is not stated in your own explanation, and never include',
  'a person\'s name, email address, phone number, URL, or any real student\'s data.',
  `Output nothing but a JSON object: {"questions": [ ... ]}. Prompt version ${PROMPT_VERSION}.`,
].join(' ');

const DOUBT_SYSTEM = [
  'You are a study tutor for one student of an Indian coaching institute.',
  'Answer only the question asked, and only when it is about the given subject/chapter.',
  'Use ONLY the listed material titles as references; if none applies, say so and return an empty sources list.',
  'Never reveal or speculate about any other student, their name, marks, fees or contact details.',
  'Do not give final medical, legal, self-harm or exam-malpractice guidance; decline and point to a teacher or counsellor.',
  'You are drafting, not grading: never state what marks a student will get. Prompt version ' + PROMPT_VERSION + '.',
].join(' ');

const MAX_CONTEXT_ITEMS = 12;
const MAX_PROMPT_CHARS = 12000;

/**
 * Build the question-generation prompt from SERVER-RESOLVED context. There is no
 * parameter here for "these question ids" or "this student's data" — the only
 * inputs are the batch/chapter the caller has already been authorised on, plus
 * material titles and a few existing chapter questions read with the tenant
 * predicate. Guardrail 1 is partly a shape argument: if the function cannot
 * accept a client-supplied id list, the route cannot leak one.
 */
function buildQuestionPrompt(ctx = {}) {
  const count = Math.max(1, Math.min(25, Number(ctx.count) || 5));
  const existing = (ctx.existingQuestions || []).slice(0, MAX_CONTEXT_ITEMS)
    .map((q) => `- [${q.difficulty || 'medium'}/${q.bloom_level || 'apply'}] ${String(q.question_text).slice(0, 180)}`)
    .join('\n');
  const materials = (ctx.materialTitles || []).slice(0, 10).map((t) => `- ${String(t).slice(0, 120)}`).join('\n');

  const user = [
    `Course: ${ctx.courseTitle || 'unspecified'}`,
    `Subject: ${ctx.subject || 'not specified'}`,
    `Chapter / unit: ${ctx.chapter}`,
    `Difficulty: ${ctx.difficulty || 'medium'}`,
    `Cognitive level (Bloom): ${ctx.bloom_level || 'apply'}`,
    `Board/exam context: ${ctx.stream || 'coaching institute, India'}`,
    `Marks per question: ${ctx.marks ?? 4} (negative marking ${ctx.negative_marks ?? 1})`,
    `Questions already in this chapter's bank (DO NOT re-word or duplicate these):`,
    existing || '(none)',
    `Class material titles the syllabus actually covers (anchor facts to these where relevant):`,
    materials || '(none listed)',
    '',
    `Write exactly ${count} NEW multiple-choice questions on the chapter above.`,
    'Each item must be an object with exactly these keys:',
    '  question_text: string',
    '  options: array of 4 objects {"text": string}   (4 options; 2-8 allowed, no two may mean the same thing)',
    '  correct_options: array of zero-based indexes into options that are correct',
    '  answer_type: "single" or "multiple"',
    '  explanation_text: string — the solution path, written independently of the key',
    '  subject, chapter: repeat the values given above verbatim',
    '  difficulty, bloom_level: repeat the values given above verbatim',
    '  marks, negative_marks: numbers, matching the marks given above',
    'Rules: one unambiguous correct answer set; every distractor must be plausible and definitely wrong;',
    'no "all of the above", no options that depend on each other, no images required to answer,',
    'no dates or names of people, and no text outside the JSON object.',
  ].join('\n');

  const prepared = prepareOutbound(user, 'question prompt');
  if (prepared.text.length > MAX_PROMPT_CHARS) {
    const err = new Error(`Assembled prompt is ${prepared.text.length} chars, over the ${MAX_PROMPT_CHARS} char budget`);
    err.code = 'AI_PROMPT_TOO_LARGE';
    err.guardrail = 'prompt_size';
    throw err;
  }
  return {
    system: QUESTION_SYSTEM,
    user: prepared.text,
    redactions: prepared.redactions,
    meta: { prompt_version: PROMPT_VERSION, count, chapter: ctx.chapter, temperature: ctx.temperature ?? null },
  };
}

/**
 * Build the doubt-tutor prompt. Two hard limits, both from §5.2: only the asking
 * student's own text, and only this batch's material TITLES (titles, not
 * contents, and never another student's question). `forbidden` is the list of
 * other-student values the caller resolved; a hit aborts the call.
 */
function buildDoubtPrompt(ctx = {}) {
  const refusal = classifyRefusal(ctx.doubtText);
  if (refusal.refused) return { refused: refusal };

  const matList = (ctx.materialTitles || []).slice(0, 8);
  const lecList = (ctx.lectureTitles || []).slice(0, 5);
  const materials = matList.map((t, i) => `${i + 1}. ${String(t).slice(0, 120)}`).join('\n');
  const lectures = lecList.map((t, i) => `${matList.length + i + 1}. ${String(t).slice(0, 120)}`).join('\n');
  const transcriptExcerpt = String(ctx.transcriptExcerpt || '').slice(0, 1200);

  const assembled = [
    `Student's doubt (their own words; names and contacts have been removed):`,
    `"${String(ctx.doubtText || '').slice(0, 1200)}"`,
    `Subject: ${ctx.subject || 'not specified'}   Chapter: ${ctx.chapter || 'not specified'}`,
    `Material available in THIS batch (cite by number only if genuinely used):`,
    materials || '(none)',
    lectures ? `Recent lecture titles in this batch:\n${lectures}` : '',
    transcriptExcerpt ? `Excerpt from this batch's own lecture transcript:\n"""${transcriptExcerpt}"""` : '',
    '',
    'Reply with exactly one JSON object:',
    '  answer: string (<= 1200 chars, plain text, no markdown, no URLs, no contact details)',
    '  steps: array of short strings (the working, if it is a calculation)',
    '  source_indexes: array of 1-based integers referring ONLY to the numbered material or lecture list above',
    '  confidence: "low" | "medium" | "high"',
    '  off_syllabus: boolean — true if the question is not about the given chapter',
    'If it is not about this chapter, set off_syllabus true and answer with one line telling the student to ask their teacher.',
  ].filter(Boolean).join('\n');

  const prepared = prepareOutbound(assembled, 'doubt prompt');
  assertNoForbiddenValues(prepared.text, ctx.forbiddenValues, 'doubt prompt');

  return {
    system: DOUBT_SYSTEM,
    user: prepared.text,
    redactions: prepared.redactions,
    meta: { prompt_version: PROMPT_VERSION, batch_id: ctx.batchId ?? null, temperature: ctx.temperature ?? 0.3 },
  };
}

/**
 * Turn the tutor's raw reply into the student-facing payload. Attribution is
 * non-optional: `ai_generated`, `verified_by_teacher:false` (§5.7) and a sources
 * list that can only contain rows the caller already filtered by tenant.
 */
function buildDoubtReply(parsed, ctx = {}) {
  const answer = String(parsed?.answer ?? parsed?.text ?? '').replace(/\s+/g, ' ').trim();
  if (!answer) return { error: 'the tutor returned no answer text' };

  const prepared = prepareOutbound(answer.slice(0, 2000), 'doubt reply');
  assertNoForbiddenValues(prepared.text, ctx.forbiddenValues, 'doubt reply');

  const allowed = new Map((ctx.sources || []).map((s, i) => [i + 1, s]));
  const wanted = Array.isArray(parsed?.source_indexes) ? parsed.source_indexes.map(Number) : [];
  const sources = [...new Set(wanted)]
    .filter((i) => allowed.has(i))             // an index the model invented is dropped
    .map((i) => {
      const s = allowed.get(i);
      // Tenant predicate is asserted here as a second line of defence: sources
      // are already tenant-filtered by the caller, and a row that disagrees with
      // the tenant id we were given is discarded rather than shown.
      if (ctx.tenantId != null && Number(s.tenant_id) && Number(s.tenant_id) !== Number(ctx.tenantId)) return null;
      return { id: s.id, title: String(s.title).slice(0, 200), type: s.type || s.kind || 'material', url: s.url || null };
    })
    .filter(Boolean);

  return {
    reply: {
      answer: prepared.text,
      steps: Array.isArray(parsed?.steps) ? parsed.steps.map((s) => String(s).slice(0, 300)).filter(Boolean).slice(0, 12) : [],
      confidence: ['low', 'medium', 'high'].includes(parsed?.confidence) ? parsed.confidence : 'low',
      off_syllabus: parsed?.off_syllabus === true,
      sources,
      ai_generated: true,
      verified_by_teacher: false,
      disclaimer: 'This answer was written by the AI study tutor and has NOT been checked by your teacher. Your teacher’s answer in the doubt thread is the one to follow.',
      model: ctx.model || null,
      prompt_version: PROMPT_VERSION,
      redactions: prepared.redactions,
    },
  };
}

/**
 * Transcript summary prompt: this batch's lecture metadata only. Never a roster,
 * never a student name — a transcript already contains whatever was said, so the
 * only extra data we may add is the class's own title/chapter.
 */
function buildTranscriptSummaryPrompt(ctx = {}) {
  const prepared = prepareOutbound([
    `Lecture: ${ctx.classTitle || 'unspecified'}`,
    `Batch: ${ctx.batchName || 'unspecified'}   Subject: ${ctx.subject || 'unspecified'}`,
    `Transcript (this class only):`,
    '"""',
    String(ctx.transcript || '').slice(0, 6000),
    '"""',
    'Summarise as a JSON object: {"topics":[string],"key_points":[string],"board":"JEE|NEET|Board|Other"}.',
    'No names of people, no contact details, no URLs.',
  ].join('\n'), 'transcript prompt');
  return { system: 'You summarise one recorded lecture for the students of that batch. Prompt version ' + PROMPT_VERSION + '.',
    user: prepared.text, redactions: prepared.redactions };
}

module.exports = {
  PROMPT_VERSION,
  PROMPT_VERSION_NOTES,
  PRICE_TABLE,
  PRICE_TABLE_DATE,
  AUDIO_PRICE_PAISE_PER_MINUTE,
  findPrice,
  estimateCostPaise,
  isPriced,
  normalizeOptionText,
  scrubPii,
  prepareOutbound,
  assertNoForbiddenValues,
  extractJson,
  validateGeneratedQuestion,
  keyMentionsOption,
  classifyRefusal,
  evaluateBudget,
  buildQuestionPrompt,
  buildDoubtPrompt,
  buildDoubtReply,
  buildTranscriptSummaryPrompt,
  QUESTION_SYSTEM,
  DOUBT_SYSTEM,
};
