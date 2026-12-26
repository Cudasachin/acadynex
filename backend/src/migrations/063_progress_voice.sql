-- ============================================================================
-- 063_progress_voice.sql — PROGRESS-PATH + PRONUNCIATION + TEACHER-TRAINING.
--
-- Forward-only, guarded (IF NOT EXISTS + BEGIN/COMMIT), order-independent:
-- plain INT refs with NO foreign keys, so this applies cleanly regardless of
-- which parallel roadmap slice has run. Tenancy is enforced by the routes /
-- progressService (middleware/scope.js tenantIdOf); child tables
-- (level_milestones, milestone_completions, training_completions) scope
-- through their parent row or explicit tenant_id.
--
-- NOTE: course_levels already exists (000: language_id/level shape). It is
-- EXTENDED here with course_id/cefr/sort rather than recreated; course_id
-- stays nullable so pre-existing rows survive (spec asked NOT NULL).
-- milestone_completions is EXTRA vs the 5-table spec: POST
-- /api/progress/milestones/:id/complete needs a persistence target.
-- training_modules.h5p_content_id is TEXT holding h5p_contents.id (link, not
-- a duplicate of H5P training content).
--
-- Flags (tenant_feature_flags via services/featureFlags.js, missing = ON):
--   learn.gamify  (/api/progress path)
--   learn.voice   (/api/pronunciation)
-- ============================================================================

BEGIN;

-- Per-course CEFR levels (extends the 000 language-level table).
ALTER TABLE course_levels ADD COLUMN IF NOT EXISTS course_id INTEGER;
ALTER TABLE course_levels ADD COLUMN IF NOT EXISTS cefr TEXT;
ALTER TABLE course_levels ADD COLUMN IF NOT EXISTS sort INTEGER DEFAULT 0;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uq_course_levels_course_cefr') THEN
    ALTER TABLE course_levels ADD CONSTRAINT uq_course_levels_course_cefr UNIQUE (course_id, cefr);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_course_levels_course ON course_levels(course_id, sort, id);

CREATE TABLE IF NOT EXISTS level_milestones (
  id SERIAL PRIMARY KEY,
  level_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  ref_id INTEGER,
  sort INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_level_milestones_level ON level_milestones(level_id, sort, id);

CREATE TABLE IF NOT EXISTS milestone_completions (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  milestone_id INTEGER NOT NULL,
  student_id INTEGER NOT NULL,
  at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(milestone_id, student_id)
);
CREATE INDEX IF NOT EXISTS idx_milestone_completions_student ON milestone_completions(student_id, milestone_id);

CREATE TABLE IF NOT EXISTS pronunciation_attempts (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  student_id INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  audio_path TEXT,
  score NUMERIC(5,2),
  detail JSONB,
  provider TEXT DEFAULT 'stub',
  at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pron_attempts_student ON pronunciation_attempts(student_id, at DESC);

CREATE TABLE IF NOT EXISTS training_modules (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  title TEXT NOT NULL,
  body TEXT,
  h5p_content_id TEXT,
  sort INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS training_completions (
  id SERIAL PRIMARY KEY,
  module_id INTEGER NOT NULL,
  teacher_id INTEGER NOT NULL,
  score NUMERIC(5,2),
  at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(module_id, teacher_id)
);
CREATE INDEX IF NOT EXISTS idx_training_completions_teacher ON training_completions(teacher_id, module_id);

COMMIT;
