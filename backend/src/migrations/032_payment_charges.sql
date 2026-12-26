-- ============================================================================
-- 032_payment_charges.sql
--
-- Itemise what a student was charged by the gateway:
--
--   base_amount     the course-fee portion (this is the amount credited
--                   against the batch price and the only part that unlocks
--                   classes)
--   convenience_fee the platform/gateway convenience fee (PAYMENT_CHARGE_RATE)
--   gst_on_fee      GST on that fee (PAYMENT_GST_PERCENT)
--   total_amount    what the student actually paid (base + fee + GST)
--
-- `amount` remains the student-credit amount for backward compatibility: the
-- financial recompute sums `amount`, so a fee can never unlock class credits.
-- Existing rows are backfilled with no charges, which is what they actually
-- collected before this migration.
-- ============================================================================

ALTER TABLE payments ADD COLUMN IF NOT EXISTS base_amount   DECIMAL(10,2) NOT NULL DEFAULT 0;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS convenience_fee DECIMAL(10,2) NOT NULL DEFAULT 0;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS gst_on_fee    DECIMAL(10,2) NOT NULL DEFAULT 0;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS total_amount  DECIMAL(10,2) NOT NULL DEFAULT 0;

-- Backfill once: historical payments were charged exactly their ledger amount.
-- New rows always write all four columns explicitly. The predicates make the
-- statement safe to re-run even if the migration log is ever rebuilt.
UPDATE payments
   SET base_amount  = amount,
       total_amount = amount
 WHERE total_amount = 0
   AND base_amount = 0
   AND amount <> 0;

COMMENT ON COLUMN payments.base_amount IS
  'Course-fee portion of the charge; this is the student credit and the only part applied to the batch price.';
COMMENT ON COLUMN payments.convenience_fee IS
  'Convenience/platform fee charged on top of the course fee.';
COMMENT ON COLUMN payments.gst_on_fee IS
  'GST on the convenience fee.';
COMMENT ON COLUMN payments.total_amount IS
  'Total captured from the student: base_amount + convenience_fee + gst_on_fee.';

CREATE INDEX IF NOT EXISTS idx_payments_total_amount
  ON payments(tenant_id, total_amount);
