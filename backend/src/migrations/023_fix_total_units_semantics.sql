-- ============================================================================
-- 023_fix_total_units_semantics.sql
-- Fixes the two-writers disagreement on `batch_students.total_units`.
--
-- THE BUG
-- ---------------------------------------------------------------------------
-- Two code paths write the same column with two different meanings:
--
--   * the DB trigger `sync_batch_students_after_payment()`
--       -> total_units = granted_units        (the units actually granted)
--
--   * the application service `financialSyncService.syncStudentFinancials()`
--       -> total_units = batches.total_classes (the batch's whole syllabus)
--
-- Whichever ran last won, so the value depended on the write order. The
-- consumer in classUnitController computes:
--
--     consumed_units         = total_units - remaining_units
--     consumption_percentage = consumed_units / total_units
--
-- With `total_units` = the batch's total classes, a student who had paid for
-- 50% of a 30-class batch showed 50% CONSUMED while having attended nothing —
-- the roster and the class-credit history disagreed with each other.
--
-- THE FIX
-- ---------------------------------------------------------------------------
-- `total_units` means GRANTED units, everywhere. The trigger already wrote it
-- that way; the application service is changed to match (see
-- services/financialSyncService.js), and the existing rows are normalised here
-- so a tenant's current data is consistent immediately.
--
-- The batch's whole syllabus stays where it belongs: `batches.total_classes`.
--
-- The trigger function is NOT replaced — it already had the right semantics,
-- and `CREATE OR REPLACE FUNCTION` cannot change a function's return type.
-- A COMMENT records the invariant next to it instead.
-- ============================================================================

-- ── 1. Normalise the existing rows ─────────────────────────────────────────
-- `total_units` becomes the granted units, which is what the trigger writes
-- and what every consumer expects.
UPDATE batch_students bs
   SET total_units = COALESCE(bs.granted_units, 0)
 WHERE COALESCE(bs.total_units, 0) IS DISTINCT FROM COALESCE(bs.granted_units, 0);

-- ── 2. Record the invariant next to the trigger ───────────────────────────
COMMENT ON FUNCTION recompute_student_financials(INTEGER, INTEGER) IS
'recomputes a student''s financial state from the payments ledger. total_units is the GRANTED unit count (not the batch''s total_classes), so that consumed = total_units - remaining_units is correct. The application service financialSyncService.syncStudentFinancials() writes the same value; migration 023 enforces the two with a CHECK constraint.';

-- ── 3. Guard the invariant for the future ─────────────────────────────────
-- A CHECK constraint is the cheapest possible statement of "total_units is the
-- granted balance", and it makes the two writers impossible to diverge again
-- silently. It is added NOT VALID so it applies to new and updated rows
-- immediately without failing on a legacy row that has not been re-synced yet;
-- the statement above has already normalised the existing data.
ALTER TABLE batch_students
  DROP CONSTRAINT IF EXISTS chk_batch_students_total_units_matches_granted;

ALTER TABLE batch_students
  ADD CONSTRAINT chk_batch_students_total_units_matches_granted
  CHECK (COALESCE(total_units, 0) = COALESCE(granted_units, 0)) NOT VALID;
