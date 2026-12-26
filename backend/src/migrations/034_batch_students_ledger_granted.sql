-- ============================================================================
-- 034_batch_students_ledger_granted.sql
--
-- Anchor for the payment/credit sync.
--
-- batch_students.granted_units is not derived from the payments ledger alone:
-- demo provisioning and older administrator credits wrote it directly. Without
-- remembering the last ledger-derived value, every sync had to choose between
-- re-deriving (which revoked those grants) and never updating (which ignored
-- new payments and admin adjustments).
--
-- `ledger_granted_units` records the ledger TOTAL (payments.classes_unlocked
-- plus unit_adjustments.delta_units) observed by the last sync. The next sync
-- applies only the DELTA to the stored balance:
--
--     granted_units = granted_units + (ledger_total - ledger_granted_units)
--
-- so an unaccounted grant survives, a new payment adds units, an admin
-- adjustment adds/reduces units, and a refund reverses units. NULL means "no
-- sync has run since this migration"; the service then preserves the existing
-- balance on its first pass and starts anchoring.
-- ============================================================================

ALTER TABLE batch_students
  ADD COLUMN IF NOT EXISTS ledger_granted_units DECIMAL(10,2);

COMMENT ON COLUMN batch_students.ledger_granted_units IS
  'Ledger-derived granted units (payments.classes_unlocked + unit_adjustments) at the last financial sync. The delta is applied to granted_units so direct administrator/demo grants are preserved.';
