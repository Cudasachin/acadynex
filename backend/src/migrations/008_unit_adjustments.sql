-- ============================================================================
-- 008_unit_adjustments.sql
--   1. unit_adjustments: a real ledger for administrator credit adjustments.
--   2. Backfill + purge the fake rows that were written into `payments`
--      (amount = 0, payment_method = 'system', payment_status = 'completed').
--   3. sub_admin accounts whose permissions column is NULL are given the
--      explicit { "all": true } claim before requirePermission() starts
--      reading NULL as "no modules".
-- ============================================================================

-- 1. UNIT ADJUSTMENT LEDGER
CREATE TABLE IF NOT EXISTS unit_adjustments (
  id SERIAL PRIMARY KEY,
  batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  delta_units DECIMAL(10,2) NOT NULL CHECK (delta_units <> 0),
  reason TEXT NOT NULL,
  adjusted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Summed per enrollment on every financial recompute.
CREATE INDEX IF NOT EXISTS idx_unit_adjustments_enrollment
  ON unit_adjustments(batch_id, student_id);
-- Audit trail: "who changed whose credits, when".
CREATE INDEX IF NOT EXISTS idx_unit_adjustments_adjusted_by
  ON unit_adjustments(adjusted_by, created_at DESC);

COMMENT ON TABLE unit_adjustments IS
  'Manual class-credit corrections by staff. Not money: never write these into payments.';

-- 2. MIGRATE THE FAKE LEDGER ROWS OUT OF `payments`
-- These rows carried no money, but they were counted as completed payments by
-- getFinancialSummary() and their classes_unlocked value was the only place the
-- adjustment existed. runner.js records this filename in migrations_log, so the
-- backfill runs at most once.
INSERT INTO unit_adjustments (batch_id, student_id, delta_units, reason, adjusted_by, created_at)
SELECT
  p.batch_id,
  p.user_id,
  p.classes_unlocked,
  COALESCE(NULLIF(p.notes, ''), 'Historical manual unit adjustment'),
  p.verified_by,
  COALESCE(p.verified_at, p.payment_date, CURRENT_TIMESTAMP)
FROM payments p
WHERE p.amount = 0
  AND p.payment_method = 'system'
  AND p.payment_status = 'completed'
  AND COALESCE(p.classes_unlocked, 0) <> 0
  AND p.batch_id IS NOT NULL
  AND p.user_id IS NOT NULL;

DELETE FROM payments
WHERE amount = 0
  AND payment_method = 'system'
  AND payment_status = 'completed';

-- 3. NULL PERMISSIONS -> EXPLICIT FULL ACCESS CLAIM
-- requirePermission() now fails closed on NULL, so accounts that previously had
-- de-facto admin-level access keep it until an owner narrows it in the UI.
UPDATE users
   SET permissions = jsonb_build_object('all', true)
 WHERE role = 'sub_admin'
   AND permissions IS NULL;
