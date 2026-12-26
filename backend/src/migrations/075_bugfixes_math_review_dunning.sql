-- ============================================================================
-- 075_bugfixes_math_review_dunning.sql
-- Support persistent review bookmarks in CBT assessments and post-due-date
-- WhatsApp/email dunning cooldowns on fee installments.
-- Idempotent & forward-only.
-- ============================================================================

BEGIN;

ALTER TABLE attempt_responses
  ADD COLUMN IF NOT EXISTS marked_for_review BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE fee_installments
  ADD COLUMN IF NOT EXISTS last_overdue_reminder_at TIMESTAMPTZ;

COMMIT;
