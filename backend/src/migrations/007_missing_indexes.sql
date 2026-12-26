-- ============================================================================
-- 007_missing_indexes.sql
-- Indexes for hot paths the schema left uncovered, plus the one column the
-- per-installment fee-reminder dedup needs.
--
-- Plain CREATE INDEX (not CONCURRENTLY): migrations/runner.js:94-101 wraps every
-- migration file in BEGIN/COMMIT, and CONCURRENTLY cannot run inside a transaction.
-- ============================================================================

-- 1. MISSING INDEXES
-- Recordings are looked up by class on every replay/attendance path.
CREATE INDEX IF NOT EXISTS idx_class_recordings_class ON class_recordings(class_id);

-- Materials and chat are listed per batch; both filtered the batch_id with no index.
CREATE INDEX IF NOT EXISTS idx_study_materials_batch ON study_materials(batch_id);
CREATE INDEX IF NOT EXISTS idx_batch_chat_messages_batch ON batch_chat_messages(batch_id);

-- Transfer history is ordered by date across all branches.
CREATE INDEX IF NOT EXISTS idx_branch_transfers_transferred_at ON branch_transfers(transferred_at);

-- WhatsApp log listing / reporting by recency.
CREATE INDEX IF NOT EXISTS idx_whatsapp_logs_sent_at ON whatsapp_logs(sent_at);

-- Absence-alert dedup: equality on (student_id, trigger_type) then a range on sent_at,
-- which is exactly the column order automatedTriggerCron.checkAndDispatchAbsenceAlerts uses.
CREATE INDEX IF NOT EXISTS idx_whatsapp_logs_dedupe ON whatsapp_logs(student_id, trigger_type, sent_at);

-- Installments are aggregated per batch (fee schedule, revenue joins).
CREATE INDEX IF NOT EXISTS idx_fee_installments_batch ON fee_installments(batch_id);

-- Teacher workload reports filter live_classes by instructor.
CREATE INDEX IF NOT EXISTS idx_live_classes_instructor ON live_classes(instructor_id);

-- 2. PER-INSTALLMENT FEE REMINDER DEDUP
-- whatsapp_logs has no installment reference, so a per-student/day dedup both re-alerted
-- a second installment and lost a reminder entirely if the 09:00 cron did not run that day.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'fee_installments' AND column_name = 'reminder_sent_at') THEN
    ALTER TABLE fee_installments ADD COLUMN reminder_sent_at TIMESTAMP;
  END IF;
END $$;
