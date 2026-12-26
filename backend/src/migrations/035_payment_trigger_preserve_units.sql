-- ============================================================================
-- 035_payment_trigger_preserve_units.sql
--
-- `trg_sync_batch_students_after_payment` fired on every payment INSERT and
-- re-derived granted_units from the payments ledger alone. It ran BEFORE the
-- application sync, so even a sync that preserved a ledger-less grant read the
-- already-wiped value and could not restore it. A demo/admin grant therefore
-- vanished the moment the student made a part payment.
--
-- The service `financialSyncService.syncStudentFinancials()` is the single
-- owner of credit state: it applies the ledger DELTA to the stored balance
-- (see 034_batch_students_ledger_granted.sql), floors at used_units and
-- derives access without overriding an administrator deactivation. Every
-- payment writer in the application calls it in the same transaction.
--
-- This trigger is kept as a money-only safety net for writes that bypass the
-- app: it refreshes the financial totals from the ledger but no longer touches
-- granted_units, used_units, remaining_units, access_status or status.
-- ============================================================================

CREATE OR REPLACE FUNCTION sync_batch_students_after_payment()
RETURNS TRIGGER AS $$
DECLARE
  v_recomputed RECORD;
BEGIN
  IF NEW.payment_status NOT IN ('completed', 'partial') THEN
    RETURN NEW;
  END IF;

  SELECT * INTO v_recomputed
  FROM recompute_student_financials(NEW.batch_id, NEW.user_id);

  UPDATE batch_students bs SET
    payment_status = v_recomputed.payment_status,
    payment_type = CASE WHEN v_recomputed.payment_status = 'completed' THEN 'full' ELSE 'partial' END,
    total_course_price = v_recomputed.total_course_price,
    paid_amount = v_recomputed.paid_amount,
    pending_amount = v_recomputed.due_amount,
    due_amount = v_recomputed.due_amount,
    updated_at = CURRENT_TIMESTAMP
  WHERE bs.batch_id = NEW.batch_id
    AND bs.student_id = NEW.user_id;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

COMMENT ON FUNCTION sync_batch_students_after_payment() IS
'Refreshes batch_students money totals after a payment INSERT. Credit units and access are owned by financialSyncService.syncStudentFinancials(), which preserves ledger-less grants and administrator holds; this trigger must not re-derive them.';
