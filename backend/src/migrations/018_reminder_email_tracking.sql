-- ============================================================================
-- 018_reminder_email_tracking.sql
-- Separate the email reminder's dedup marker from the WhatsApp one.
--
-- The fee-reminder cron gated everything on `reminder_sent_at`, which is only
-- stamped when a WhatsApp message actually goes out. Consequences: a student
-- with no phone number was excluded by the query and never reminded at all, and
-- an institute without WhatsApp credentials (the common case — the keys are
-- optional and billed at cost) re-sent the same reminder every single run.
-- Email needs its own "already told them" column.
-- ============================================================================

ALTER TABLE fee_installments
  ADD COLUMN IF NOT EXISTS email_reminder_sent_at TIMESTAMPTZ;

-- Only pending installments are ever candidates, so the index stays small.
CREATE INDEX IF NOT EXISTS idx_fee_installments_email_reminder
    ON fee_installments(tenant_id, due_date)
 WHERE status = 'pending' AND email_reminder_sent_at IS NULL;
