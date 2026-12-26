-- ============================================================================
-- 076_batch_monthly_snapshot_and_emi_constraints.sql
-- 1. Batch-level monthly payment amount + auto_record toggle
-- 2. Student enrollment locked pricing snapshot (locked_payment_months, locked_monthly_amount)
-- 3. Partial installment settlement tracking (fee_installments.paid_amount)
-- 4. Classroom abandonment tracking (live_classes.teacher_left_at, auto_record)
-- 5. Cron/outbox dedup & performance indexes
-- Idempotent & forward-only.
-- ============================================================================

BEGIN;

ALTER TABLE batches
  ADD COLUMN IF NOT EXISTS monthly_amount NUMERIC(10, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS auto_record BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE live_classes
  ADD COLUMN IF NOT EXISTS auto_record BOOLEAN,
  ADD COLUMN IF NOT EXISTS teacher_left_at TIMESTAMPTZ;

ALTER TABLE batch_students
  ADD COLUMN IF NOT EXISTS locked_payment_months INTEGER,
  ADD COLUMN IF NOT EXISTS locked_monthly_amount NUMERIC(10, 2);

ALTER TABLE fee_installments
  ADD COLUMN IF NOT EXISTS paid_amount NUMERIC(10, 2) NOT NULL DEFAULT 0;

-- Backfill paid_amount for already-settled installments
UPDATE fee_installments
   SET paid_amount = amount
 WHERE status = 'paid'
   AND COALESCE(paid_amount, 0) = 0;

-- Backfill batches.monthly_amount when payment_months >= 2 was already set
UPDATE batches
   SET monthly_amount = CEIL(price / payment_months)
 WHERE COALESCE(payment_months, 0) >= 2
   AND COALESCE(price, 0) > 0
   AND COALESCE(monthly_amount, 0) = 0;

-- Ensure emi_installments has a deduplication timestamp if table exists
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'emi_installments') THEN
    ALTER TABLE emi_installments
      ADD COLUMN IF NOT EXISTS reminder_sent_at TIMESTAMPTZ;
  END IF;
END $$;

-- Ensure notification_outbox has lease_until if table exists
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'notification_outbox') THEN
    ALTER TABLE notification_outbox
      ADD COLUMN IF NOT EXISTS lease_until TIMESTAMPTZ;
  END IF;
END $$;

-- High-impact indexes for robustness & query speed
CREATE INDEX IF NOT EXISTS idx_users_lower_email
  ON users (LOWER(email));

CREATE INDEX IF NOT EXISTS idx_fee_installments_tenant_status_due
  ON fee_installments (tenant_id, status, due_date);

CREATE INDEX IF NOT EXISTS idx_fee_installments_tenant_batch_student
  ON fee_installments (tenant_id, batch_id, student_id);

CREATE INDEX IF NOT EXISTS idx_live_classes_tenant_batch_status
  ON live_classes (tenant_id, batch_id, status);

CREATE INDEX IF NOT EXISTS idx_user_sessions_lookup
  ON user_sessions (user_id, token_hash, is_active, expires_at);

CREATE INDEX IF NOT EXISTS idx_unit_adjustments_tenant_batch_student
  ON unit_adjustments (tenant_id, batch_id, student_id);

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'email_outbox') THEN
    CREATE INDEX IF NOT EXISTS idx_email_outbox_due_pending
      ON email_outbox (next_attempt_at, created_at)
      WHERE status = 'pending';
  END IF;
END $$;

-- Scope branches.code uniqueness per tenant instead of globally (drop pre-tenancy constraint if present)
ALTER TABLE branches DROP CONSTRAINT IF EXISTS branches_code_key;

-- Prevent duplicate NULL-course rows in corporate_enrollments
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'corporate_enrollments') THEN
    CREATE UNIQUE INDEX IF NOT EXISTS uq_corp_enroll_null_course_076
      ON corporate_enrollments (corporate_client_id, employee_id)
      WHERE course_id IS NULL;
  END IF;
END $$;

COMMIT;
