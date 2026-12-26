-- ============================================================================
-- 013_ai.sql — the AI layer: spend ledger, guardrail log, artifact provenance,
-- lecture transcripts.
--
-- Why this migration exists at all: the AI module is the only feature in this
-- product that can spend real money *while a student is typing*. A runaway doubt
-- tutor on one institute burns ~₹40,000/month (INTEGRATIONS_AND_PREREQUISITES_
-- CHECKLIST.md §5) with nothing in the schema to notice, so the ledger ships in
-- the same change as the generation code — not "later, before launch".
--
-- Five tables, each with one job:
--   ai_usage             — money spent: tenant x day x model, tokens + ₹ paise.
--   ai_budget            — money allowed: tenant-level ceilings + caps.
--   ai_guardrail_events  — money REFUSED, and why. Without this table a block
--                          is invisible to the owner and indistinguishable from
--                          a provider outage.
--   ai_generations       — one row per model call: model, prompt_version,
--                          temperature, the server-assembled source, and every
--                          item the structural validator rejected with its
--                          reason. This is what makes a bad batch traceable and
--                          re-runnable instead of a mystery in prod.
--   recording_transcripts— lecture transcripts, keyed by (recording_id,
--                          language) with an attempts/lease column pair so the
--                          queue is idle-safe and resumable.
--
-- Deliberate decisions, because they bite later if left implicit:
--   * Money is stored in INTEGER PAISE, exactly like utils/money.js. A NUMERIC
--     token price multiplied by a token count in JS floats is how you end up
--     3 paise wrong on every row and unable to reconcile against an invoice.
--   * Generated questions are NOT a new table. They land in
--     assessment_questions with status='draft' (009) plus provenance columns
--     here, so the existing publish path (routes/assessments.js ->
--     assessmentController) is the ONLY way a machine-written question can ever
--     reach a student. A parallel "ai_questions" table would have created a
--     second, unaudited delivery route.
--   * The 2..8 option rule is a DB CHECK in 009 and stays that way; everything
--     the DB cannot express (key appears in the model's own solution, duplicate
--     option text, marks bounds vs. answer_type) is enforced in
--     services/aiGuardrails.js BEFORE this table is written to.
--   * Nothing here stores a prompt or a completion's full text beyond 30 days.
--     DPDP duties begin 13 Nov 2026: `retention` is stated in the service, and
--     only the rejected items' reasons are persisted (they are our failure, not
--     the student's data).
--   * recording_transcripts has no tenant_id-less reads: the service always
--     filters tenant_id AND re-runs recordingController#canReadClassRecordings(),
--     because a transcript is the most quotable copy of a class that exists.
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. ai_usage — the spend ledger. One row per (tenant, day, model).
--    Day, not timestamp: every enforcement query is a SUM over a window, and a
--    daily rollup keeps this table the size of institutes x days x models
--    instead of the size of requests. `requests` is kept so a sudden spike is
--    attributable without joining anything.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ai_usage (
  id                 SERIAL PRIMARY KEY,
  tenant_id          INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFAULT 1,
  usage_date         DATE    NOT NULL,
  model              VARCHAR(120) NOT NULL,
  requests           INTEGER NOT NULL DEFAULT 0,
  prompt_tokens      BIGINT  NOT NULL DEFAULT 0,
  completion_tokens  BIGINT  NOT NULL DEFAULT 0,
  -- Transcription is priced per minute of audio, not per token, when it comes
  -- back from the provider's usage object. Kept separate so a token-only model
  -- never has to be compared against an audio row.
  audio_minutes      NUMERIC(10,2) NOT NULL DEFAULT 0,
  -- Integer paise. See utils/money.js.
  cost_paise         BIGINT  NOT NULL DEFAULT 0,
  created_at         TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_ai_usage_tenant_day_model UNIQUE (tenant_id, usage_date, model),
  CONSTRAINT chk_ai_usage_counts CHECK (
    requests >= 0 AND prompt_tokens >= 0 AND completion_tokens >= 0
    AND audio_minutes >= 0 AND cost_paise >= 0
  )
);

-- The monthly budget check filters on tenant then sums a date range: exactly
-- what this composite index serves.
CREATE INDEX IF NOT EXISTS idx_ai_usage_tenant_date ON ai_usage(tenant_id, usage_date DESC);

COMMENT ON TABLE ai_usage IS
  'AI spend ledger: tokens and estimated ₹ (paise) per tenant per day per model. Enforcement reads SUM() over this; nothing may spend past ai_budget.monthly_limit_paise.';

-- ----------------------------------------------------------------------------
-- 2. ai_budget — what a tenant is allowed to spend. One row per tenant, created
--    lazily by the service with these defaults. The defaults are a PRODUCT
--    number, not a measured one: ₹5,000/month ≈ 30-40k gpt-4o-mini questions or
--    ~2.5k doubt answers, which is a whole institute's month at pilot scale.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ai_budget (
  tenant_id                  INTEGER PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  monthly_limit_paise        BIGINT NOT NULL DEFAULT 500000,
  -- Per-student daily REQUEST cap (not token cap): the only ceiling that stops
  -- one student grinding the tutor from a phone during a live class.
  per_student_daily_requests INTEGER NOT NULL DEFAULT 20,
  per_staff_daily_requests   INTEGER NOT NULL DEFAULT 200,
  max_questions_per_call     INTEGER NOT NULL DEFAULT 25,
  max_options_per_question   INTEGER NOT NULL DEFAULT 8,
  -- Empty array = "whatever AI_MODEL says", not "everything". A model allowlist
  -- only helps if unset does not silently mean unbounded.
  allowed_models             JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- Doubt tutor / transcript flags are per-tenant knobs; the global kill switch
  -- lives in system_settings('ai_enabled') so the admin UI already has a place
  -- to put it (011 made settings per-tenant).
  doubt_tutor_enabled        BOOLEAN NOT NULL DEFAULT true,
  transcription_enabled      BOOLEAN NOT NULL DEFAULT true,
  updated_at                 TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_ai_budget_monthly CHECK (monthly_limit_paise >= 0),
  CONSTRAINT chk_ai_budget_student_cap CHECK (per_student_daily_requests BETWEEN 1 AND 200),
  CONSTRAINT chk_ai_budget_staff_cap CHECK (per_staff_daily_requests BETWEEN 1 AND 5000),
  CONSTRAINT chk_ai_budget_q_per_call CHECK (max_questions_per_call BETWEEN 1 AND 50),
  CONSTRAINT chk_ai_budget_options CHECK (max_options_per_question BETWEEN 4 AND 8)
);

CREATE TABLE IF NOT EXISTS ai_budget_audit (
  id            SERIAL PRIMARY KEY,
  tenant_id     INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  changed_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  old_values    JSONB,
  new_values    JSONB,
  created_at    TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ai_budget_audit_tenant ON ai_budget_audit(tenant_id, created_at DESC);

COMMENT ON TABLE ai_budget IS
  'Per-institute AI ceilings: monthly ₹ cap (paise) + per-student daily request cap. Rows are UPSERTed by services/aiService.js#setBudget() and every write is mirrored to ai_budget_audit.';

-- ----------------------------------------------------------------------------
-- 3. ai_guardrail_events — the refusals. A 429 that leaves no row is a support
--    ticket that cannot be answered ("we were blocked yesterday at 19:40 — why?").
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ai_guardrail_events (
  id          SERIAL PRIMARY KEY,
  tenant_id   INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFAULT 1,
  event       VARCHAR(40) NOT NULL,
  code        VARCHAR(48) NOT NULL,
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  -- {kind, limit_paise, spent_paise, cap, count, batch_id, reason, chars_redacted}
  -- Redacted to counts/keys, never the offending text: the reason an email or
  -- phone is being blocked is that it must not be copied into a third log.
  detail      JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_ai_event_known CHECK (event IN (
    'budget_exceeded','student_cap_exceeded','staff_cap_exceeded','kill_switch',
    'pii_scrubbed','refused','schema_rejected','out_of_scope','transcript_failed'
  ))
);

CREATE INDEX IF NOT EXISTS idx_ai_events_tenant_time ON ai_guardrail_events(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_events_code_time   ON ai_guardrail_events(code, created_at DESC);

COMMENT ON TABLE ai_guardrail_events IS
  'Every AI refusal and scrub, per tenant. Detail carries counts and limits, never the PII or the raw text that tripped it.';

-- ----------------------------------------------------------------------------
-- 4. ai_generations — one row per model call. Attribution + reproducibility:
--    model, prompt_version, temperature and the server-assembled `source` are
--    enough to re-run the exact same call after a bad batch is reported.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS ai_generations (
  id                 SERIAL PRIMARY KEY,
  tenant_id          INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFAULT 1,
  kind               VARCHAR(24) NOT NULL,
  status             VARCHAR(16) NOT NULL DEFAULT 'pending',
  model              VARCHAR(120) NOT NULL,
  prompt_version     VARCHAR(40)  NOT NULL,
  temperature        NUMERIC(4,3),
  -- The server-assembled context the call was actually built from. Contains ids
  -- we resolved ourselves, never ids taken from a request body.
  source             JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- kind='doubt_answer' -> {answer, sources[], ai_generated, verified_by_teacher}
  -- kind='transcript'   -> {recording_id, language}
  -- kind='question_set' -> NULL (the items live in assessment_questions)
  output             JSONB,
  -- Items the structural validator rejected, with reasons. This is the review
  -- queue the integrations doc §5.4 asks for ("flag failures for review").
  rejected           JSONB NOT NULL DEFAULT '[]'::jsonb,
  accepted_count     INTEGER NOT NULL DEFAULT 0,
  prompt_tokens      INTEGER NOT NULL DEFAULT 0,
  completion_tokens  INTEGER NOT NULL DEFAULT 0,
  cost_paise         BIGINT NOT NULL DEFAULT 0,
  latency_ms         INTEGER,
  -- A call that never reached a model still gets a row (status 'rejected' with
  -- a refusal reason) so refusals are countable per prompt_version.
  error_code         VARCHAR(48),
  created_by         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMP NOT NULL DEFAULT NOW(),
  finished_at        TIMESTAMP,
  CONSTRAINT chk_ai_gen_kind CHECK (kind IN ('question_set','doubt_answer','transcript')),
  CONSTRAINT chk_ai_gen_status CHECK (status IN ('pending','running','completed','partial','rejected','failed')),
  CONSTRAINT chk_ai_gen_counts CHECK (accepted_count >= 0 AND prompt_tokens >= 0 AND completion_tokens >= 0)
);

CREATE INDEX IF NOT EXISTS idx_ai_gen_tenant_time ON ai_generations(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ai_gen_kind_status ON ai_generations(tenant_id, kind, status);
CREATE INDEX IF NOT EXISTS idx_ai_gen_version     ON ai_generations(prompt_version, created_at DESC);

COMMENT ON TABLE ai_generations IS
  'Provenance for every AI artifact: model + prompt_version + temperature + server-assembled source, so a bad batch is traceable and re-runnable.';

-- ----------------------------------------------------------------------------
-- 5. recording_transcripts — queued, resumable lecture transcription.
--    Keyed by (recording_id, language): the task's "recording_id + language +
--    created_at" is the lookup tuple, and it is served by the unique constraint
--    plus the index below. A UNIQUE on the triple would have been a bug —
--    re-queueing a recording would silently add a second row and a second bill.
--    attempts/next_attempt_at are the same lease shape as email_outbox (010):
--    a crashed worker's row goes due again instead of wedging forever.
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS recording_transcripts (
  id                SERIAL PRIMARY KEY,
  tenant_id         INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFAULT 1,
  recording_id      INTEGER NOT NULL REFERENCES class_recordings(id) ON DELETE CASCADE,
  -- Denormalised so a scope check does not have to join through the recording.
  class_id          INTEGER REFERENCES live_classes(id) ON DELETE CASCADE,
  batch_id          INTEGER REFERENCES batches(id) ON DELETE CASCADE,
  language          VARCHAR(16) NOT NULL DEFAULT 'en',
  status            VARCHAR(16) NOT NULL DEFAULT 'pending',
  text              TEXT,
  -- [{start, end, text}, ...] in seconds — what the player needs, and the only
  -- shape that makes a quote verifiable against the video.
  segments          JSONB,
  duration_seconds  INTEGER,
  word_count        INTEGER,
  model             VARCHAR(120),
  prompt_version    VARCHAR(40),
  attempts          INTEGER NOT NULL DEFAULT 0,
  last_error        TEXT,
  next_attempt_at   TIMESTAMP,
  requested_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at        TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMP NOT NULL DEFAULT NOW(),
  completed_at      TIMESTAMP,
  CONSTRAINT uq_recording_transcript UNIQUE (recording_id, language),
  CONSTRAINT chk_transcript_status CHECK (status IN ('pending','running','completed','failed')),
  CONSTRAINT chk_transcript_language CHECK (language IN (
    'en','hi','mr','bn','ta','te','kn','ml','gu','ur','pa','as','or','ne','mai','sa'
  )),
  CONSTRAINT chk_transcript_attempts CHECK (attempts >= 0)
);

CREATE INDEX IF NOT EXISTS idx_transcript_due
  ON recording_transcripts(created_at) WHERE status IN ('pending','running');
CREATE INDEX IF NOT EXISTS idx_transcript_recording
  ON recording_transcripts(recording_id, language, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transcript_tenant
  ON recording_transcripts(tenant_id, status);

COMMENT ON TABLE recording_transcripts IS
  'Lecture transcripts. One row per (recording, language); attempts + next_attempt_at make the queue idle-safe and resumable. Reads are gated by recordingController#canReadClassRecordings().';

-- ----------------------------------------------------------------------------
-- 6. Provenance columns on the questions themselves. Nullable, additive: the
--    existing authoring endpoints keep working untouched, and a non-AI question
--    is simply is_ai_generated = false.
-- ----------------------------------------------------------------------------
ALTER TABLE assessment_questions ADD COLUMN IF NOT EXISTS generation_id      INTEGER REFERENCES ai_generations(id) ON DELETE SET NULL;
ALTER TABLE assessment_questions ADD COLUMN IF NOT EXISTS ai_model           VARCHAR(120);
ALTER TABLE assessment_questions ADD COLUMN IF NOT EXISTS ai_prompt_version  VARCHAR(40);
ALTER TABLE assessment_questions ADD COLUMN IF NOT EXISTS ai_temperature     NUMERIC(4,3);
ALTER TABLE assessment_questions ADD COLUMN IF NOT EXISTS is_ai_generated    BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_aq_generation ON assessment_questions(generation_id) WHERE generation_id IS NOT NULL;
-- "show me the drafts this model produced under this prompt version" is the
-- query that answers a bad-batch report.
CREATE INDEX IF NOT EXISTS idx_aq_ai_provenance ON assessment_questions(tenant_id, is_ai_generated, status);

-- Why there is NO database CHECK forcing AI questions to stay 'draft': the
-- teacher-approval path is assessmentController#updateQuestion, which does
-- UPDATE ... status='published' on this very row. A CHECK on
-- (is_ai_generated => status <> 'published') would therefore not block the
-- machine — it would block the human we are trying to make approve it. The
-- enforceable part is in code instead: services/aiService.js writes status
-- unconditionally, and the column set it writes does not include a caller
-- override. `is_ai_generated` is what makes the two cases distinguishable in an
-- audit, which is the thing a CHECK could never have expressed.

-- ----------------------------------------------------------------------------
-- 7. Knobs + defaults. Per-tenant because 011 moved system_settings to
--    (tenant_id, key); tenant 1's rows are the deployment-wide fallback that
--    scope.js#getTenantSetting() reads.
-- ----------------------------------------------------------------------------
INSERT INTO system_settings (key, value, description) VALUES
  ('ai_enabled',              'true',  'GLOBAL KILL SWITCH. ''false'' stops every paid AI call for this tenant and returns 403 AI_DISABLED. Flip this first during an incident.'),
  ('ai_monthly_budget_inr',   '5000',  'Per-tenant monthly AI ceiling in rupees. Mirrored into ai_budget.monthly_limit_paise (x100) by services/aiService.js.'),
  ('ai_student_daily_cap',    '20',    'Per-student daily AI request cap. Enforced before the provider call, not after.'),
  ('ai_retention_days',       '30',    'How long provider payloads are kept before purge. Integrations doc §5.2: never beyond 30 days.'),
  ('ai_doubt_tutor_enabled',  'true',  'Doubt tutor on/off for this tenant.'),
  ('ai_transcription_enabled','true',  'Lecture transcription on/off for this tenant.')
ON CONFLICT (tenant_id, key) DO NOTHING;

-- The existing tenant gets an explicit budget row so "no row" is not a code path
-- that silently means unlimited.
INSERT INTO ai_budget (tenant_id) VALUES (1)
ON CONFLICT (tenant_id) DO NOTHING;

COMMIT;
