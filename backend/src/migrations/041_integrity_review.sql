-- ============================================================================
-- 041_integrity_review.sql
-- The human half of exam integrity.
--
-- Signals are captured by 028; a score ranks attempts so a teacher can review
-- the few that deserve it. Neither is a verdict. These columns record what the
-- teacher decided after looking, so the product can answer "was this reviewed,
-- and by whom" instead of leaving a scary number with no follow-through.
--
-- Additive and idempotent.
-- ============================================================================

BEGIN;

ALTER TABLE assessment_attempts
  ADD COLUMN IF NOT EXISTS integrity_review_status VARCHAR(16) NOT NULL DEFAULT 'pending';

ALTER TABLE assessment_attempts
  ADD COLUMN IF NOT EXISTS integrity_reviewed_by INTEGER REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE assessment_attempts
  ADD COLUMN IF NOT EXISTS integrity_reviewed_at TIMESTAMPTZ;

ALTER TABLE assessment_attempts
  ADD COLUMN IF NOT EXISTS integrity_review_note TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'assessment_attempts_integrity_review_status_check'
  ) THEN
    ALTER TABLE assessment_attempts
      ADD CONSTRAINT assessment_attempts_integrity_review_status_check
      CHECK (integrity_review_status IN ('pending', 'cleared', 'flagged'));
  END IF;
END $$;

COMMENT ON COLUMN assessment_attempts.integrity_review_status IS
  'Teacher decision after reading the signals: pending (not looked at), cleared (no action), flagged (follow-up needed). A score is never a verdict on its own.';

COMMIT;
