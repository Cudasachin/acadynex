-- 028_assessment_integrity.sql
-- Evidence, not punishment. A browser can report tab visibility, focus,
-- fullscreen and copy/paste events; it cannot prove intent. These rows are for
-- a teacher to review alongside the attempt, never for an automatic penalty.
--
-- Default OFF per paper: a school that does not want this telemetry keeps the
-- exact previous behaviour.

BEGIN;

ALTER TABLE assessments
  ADD COLUMN IF NOT EXISTS integrity_enabled BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS assessment_integrity_events (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  assessment_id INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  attempt_id INTEGER NOT NULL REFERENCES assessment_attempts(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event_type VARCHAR(24) NOT NULL CHECK (event_type IN (
    'tab_hidden', 'tab_visible', 'window_blur', 'window_focus',
    'fullscreen_enter', 'fullscreen_exit', 'copy', 'paste', 'offline', 'online'
  )),
  detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_integrity_assessment
  ON assessment_integrity_events (tenant_id, assessment_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS idx_integrity_attempt
  ON assessment_integrity_events (attempt_id, occurred_at);

COMMIT;
