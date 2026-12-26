-- ============================================================================
-- 033_payment_breakdown_columns.sql
--
-- The charged amount is NOT the course-fee credit:
--
--   base_amount     the course-fee portion (this is the student credit and
--                   the only part applied to the batch price / class units)
--   convenience_fee base × PAYMENT_CHARGE_RATE%  (default 2%)
--   gst_on_fee      fee × PAYMENT_GST_PERCENT%   (default 18%)
--   total_amount    base + fee + GST — exactly what the gateway captured
--
-- 032_payment_charges.sql introduced these on fresh installs. This migration
-- is the idempotent backstop: it adds any column a database missed, makes the
-- four columns NULLABLE (historical rows may genuinely have no recorded
-- breakdown), keeps DEFAULT 0 so older INSERT statements that omit them keep
-- working, and backfills legacy rows where the ledger amount was the only
-- amount collected (no gateway charges existed before itemisation).
--
-- `amount` remains the student-credit amount for backward compatibility: the
-- financial recompute sums `amount`, so a platform fee can never unlock
-- classes.
-- ============================================================================

ALTER TABLE payments ADD COLUMN IF NOT EXISTS base_amount     NUMERIC(10,2);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS convenience_fee NUMERIC(10,2);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS gst_on_fee      NUMERIC(10,2);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS total_amount    NUMERIC(10,2);

-- Nullable per the payment API contract. Existing writers always supply all
-- four values; historical rows are backfilled below.
ALTER TABLE payments ALTER COLUMN base_amount     DROP NOT NULL;
ALTER TABLE payments ALTER COLUMN convenience_fee DROP NOT NULL;
ALTER TABLE payments ALTER COLUMN gst_on_fee      DROP NOT NULL;
ALTER TABLE payments ALTER COLUMN total_amount    DROP NOT NULL;

-- Defaults keep every pre-existing INSERT that names only `amount` valid.
ALTER TABLE payments ALTER COLUMN base_amount     SET DEFAULT 0;
ALTER TABLE payments ALTER COLUMN convenience_fee SET DEFAULT 0;
ALTER TABLE payments ALTER COLUMN gst_on_fee      SET DEFAULT 0;
ALTER TABLE payments ALTER COLUMN total_amount    SET DEFAULT 0;

-- Backfill once: a legacy row collected exactly its ledger amount, and no
-- gateway charge was itemised. Predicates make this safe to re-run.
UPDATE payments
   SET base_amount  = amount,
       total_amount = amount
 WHERE COALESCE(total_amount, 0) = 0
   AND COALESCE(base_amount, 0) = 0
   AND amount IS NOT NULL
   AND amount <> 0;

UPDATE payments
   SET convenience_fee = COALESCE(convenience_fee, 0),
       gst_on_fee      = COALESCE(gst_on_fee, 0)
 WHERE convenience_fee IS NULL
    OR gst_on_fee IS NULL;

CREATE INDEX IF NOT EXISTS idx_payments_total_amount
  ON payments(tenant_id, total_amount);
