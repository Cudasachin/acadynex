-- ============================================================================
-- 009_assessments.sql
-- Question bank / test series / online CBT / auto-grading / rank & percentile /
-- mark-sheet inputs.
--
-- This is the module Indian coaching institutes ask about in the first ten
-- minutes of a demo, and nothing like it existed here before.
--
-- Design rules encoded below:
--   * the answer key lives only server-side — students never receive
--     correct_options (see the payload split in assessmentController.js)
--   * an attempt is timed by the server, not by the browser clock
--   * a question belongs either to the reusable bank (assessment_id IS NULL)
--     or to exactly one paper
--   * results are invisible until the teacher publishes them
-- ============================================================================

BEGIN;

-- 1. The test (created first: questions reference it)
CREATE TABLE IF NOT EXISTS assessments (
  id SERIAL PRIMARY KEY,
  title VARCHAR(200) NOT NULL,
  description TEXT,
  batch_id INTEGER REFERENCES batches(id) ON DELETE CASCADE,
  course_id INTEGER REFERENCES courses(id) ON DELETE SET NULL,
  subject VARCHAR(120),
  -- window inside which a student may START
  starts_at TIMESTAMPTZ NOT NULL,
  ends_at TIMESTAMPTZ NOT NULL,
  duration_minutes INTEGER NOT NULL DEFAULT 60 CHECK (duration_minutes BETWEEN 1 AND 480),
  -- paper-wide grading policy; an individual question may override it
  marks_per_correct NUMERIC(6,2) NOT NULL DEFAULT 1.00,
  negative_marks NUMERIC(6,2) NOT NULL DEFAULT 0.25,
  partial_credit_for_multiple BOOLEAN NOT NULL DEFAULT false,
  passing_percent NUMERIC(5,2) NOT NULL DEFAULT 33.00,
  -- delivery
  shuffle_questions BOOLEAN NOT NULL DEFAULT true,
  shuffle_options BOOLEAN NOT NULL DEFAULT false,
  -- when set, each student gets this many questions randomised from the bank
  question_count INTEGER,
  max_attempts_per_student INTEGER NOT NULL DEFAULT 1 CHECK (max_attempts_per_student BETWEEN 1 AND 10),
  -- results stay hidden until this is set by the teacher
  results_published_at TIMESTAMPTZ,
  show_solutions BOOLEAN NOT NULL DEFAULT false,
  status VARCHAR(12) NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft','scheduled','active','closed','archived')),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  CHECK (ends_at > starts_at),
  CHECK (negative_marks >= 0 AND marks_per_correct >= 0)
);

CREATE INDEX IF NOT EXISTS idx_assess_batch_window ON assessments(batch_id, starts_at, status);
CREATE INDEX IF NOT EXISTS idx_assess_status ON assessments(status, results_published_at);

-- 2. Questions: bank items (assessment_id NULL) and paper-bound items
CREATE TABLE IF NOT EXISTS assessment_questions (
  id SERIAL PRIMARY KEY,
  assessment_id INTEGER REFERENCES assessments(id) ON DELETE CASCADE,
  batch_id INTEGER REFERENCES batches(id) ON DELETE SET NULL,
  course_id INTEGER REFERENCES courses(id) ON DELETE SET NULL,
  subject VARCHAR(120),
  chapter VARCHAR(160),
  difficulty VARCHAR(10) DEFAULT 'medium' CHECK (difficulty IN ('easy','medium','hard')),
  bloom_level VARCHAR(20) DEFAULT 'apply'
    CHECK (bloom_level IN ('remember','understand','apply','analyze','evaluate','create')),
  question_text TEXT NOT NULL,
  -- [{ "text": "…", "image": "/uploads/…" }, …]
  options JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- zero-based indexes into options that are correct: [0] or [0,2]
  correct_options JSONB NOT NULL DEFAULT '[]'::jsonb,
  answer_type VARCHAR(20) NOT NULL DEFAULT 'single' CHECK (answer_type IN ('single','multiple')),
  explanation_text TEXT,
  explanation_media_url TEXT,
  marks NUMERIC(6,2) NOT NULL DEFAULT 1.00,
  negative_marks NUMERIC(6,2) NOT NULL DEFAULT 0.00,
  time_seconds INTEGER NOT NULL DEFAULT 60,
  status VARCHAR(12) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','published','archived')),
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  CHECK (marks >= 0 AND negative_marks >= 0),
  CHECK (jsonb_array_length(options) BETWEEN 2 AND 8)
);

CREATE INDEX IF NOT EXISTS idx_aq_assessment ON assessment_questions(assessment_id, id);
CREATE INDEX IF NOT EXISTS idx_aq_batch ON assessment_questions(batch_id, status);
CREATE INDEX IF NOT EXISTS idx_aq_library ON assessment_questions(course_id, subject, chapter, difficulty);
CREATE INDEX IF NOT EXISTS idx_aq_created_by ON assessment_questions(created_by);

-- 3. A student's attempt. Question order is frozen per attempt so a refresh,
--    a back button or a shared link cannot reshuffle the paper.
CREATE TABLE IF NOT EXISTS assessment_attempts (
  id SERIAL PRIMARY KEY,
  assessment_id INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  attempt_number INTEGER NOT NULL DEFAULT 1,
  question_order JSONB NOT NULL DEFAULT '[]'::jsonb,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- server-computed deadline; the client is only ever told how long is left
  deadline_at TIMESTAMPTZ NOT NULL,
  submitted_at TIMESTAMPTZ,
  auto_submitted_at TIMESTAMPTZ,
  status VARCHAR(16) NOT NULL DEFAULT 'in_progress'
    CHECK (status IN ('in_progress','submitted','auto_submitted','expired','voided')),
  raw_score NUMERIC(8,2) NOT NULL DEFAULT 0,
  max_score NUMERIC(8,2) NOT NULL DEFAULT 0,
  correct_count INTEGER NOT NULL DEFAULT 0,
  wrong_count INTEGER NOT NULL DEFAULT 0,
  unanswered_count INTEGER NOT NULL DEFAULT 0,
  time_spent_seconds INTEGER NOT NULL DEFAULT 0,
  -- true for the student's best attempt on this paper (leaderboard basis)
  is_best BOOLEAN NOT NULL DEFAULT false,
  device_id VARCHAR(120),
  ip_address INET,
  UNIQUE (assessment_id, student_id, attempt_number)
);

CREATE INDEX IF NOT EXISTS idx_attempt_student ON assessment_attempts(student_id, assessment_id);
CREATE INDEX IF NOT EXISTS idx_attempt_assessment_status ON assessment_attempts(assessment_id, status);
CREATE INDEX IF NOT EXISTS idx_attempt_score ON assessment_attempts(assessment_id, raw_score DESC);

-- 4. Per-question responses
CREATE TABLE IF NOT EXISTS attempt_responses (
  id SERIAL PRIMARY KEY,
  attempt_id INTEGER NOT NULL REFERENCES assessment_attempts(id) ON DELETE CASCADE,
  question_id INTEGER NOT NULL REFERENCES assessment_questions(id) ON DELETE CASCADE,
  selected_options JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_correct BOOLEAN,
  marks_awarded NUMERIC(6,2) NOT NULL DEFAULT 0,
  time_spent_seconds INTEGER NOT NULL DEFAULT 0,
  answered_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (attempt_id, question_id)
);

CREATE INDEX IF NOT EXISTS idx_response_attempt ON attempt_responses(attempt_id);
CREATE INDEX IF NOT EXISTS idx_response_question ON attempt_responses(question_id);

-- 5. Published result snapshot. Rank and percentile are computed once when the
--    teacher publishes, so the leaderboard is stable and cheap to read.
CREATE TABLE IF NOT EXISTS assessment_results (
  id SERIAL PRIMARY KEY,
  assessment_id INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  attempt_id INTEGER REFERENCES assessment_attempts(id) ON DELETE SET NULL,
  score NUMERIC(8,2) NOT NULL,
  max_score NUMERIC(8,2) NOT NULL,
  percentage NUMERIC(5,2) NOT NULL,
  rank INTEGER,
  percentile NUMERIC(5,2),
  outcome VARCHAR(10) NOT NULL CHECK (outcome IN ('pass','fail')),
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (assessment_id, student_id)
);

CREATE INDEX IF NOT EXISTS idx_result_leaderboard ON assessment_results(assessment_id, rank);

-- 6. Report-card composition rules. system_settings is still one global row per
--    deployment until tenancy lands, so these are keys, not a per-tenant table.
INSERT INTO system_settings (key, value, description) VALUES
  ('report_weights',
   '{"attendance":25,"homework":25,"assessments":50}',
   'Report card weighting, as a percentage of the composite score'),
  ('report_grading_scale',
   '{"A1":91,"A2":81,"B1":71,"B2":61,"C1":51,"C2":41,"D":0}',
   'Percentage -> grade lower bounds used by mark sheets'),
  ('assessment_late_grace_seconds',
   '120',
   'Grace after the server deadline before an attempt is marked expired')
ON CONFLICT (key) DO NOTHING;

COMMIT;
