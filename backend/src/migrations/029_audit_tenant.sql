-- 029_audit_tenant.sql
-- Audit rows were written without tenant_id, so every institute's payment and
-- user-deletion audit entries defaulted to tenant 1. An audit log that points at
-- the wrong institute is worse than no log: it looks authoritative.
--
-- Recreate the existing trigger functions, adding the tenant column. The
-- triggers themselves stay attached to the same tables.

BEGIN;

CREATE OR REPLACE FUNCTION log_payment_changes()
RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    INSERT INTO payment_audit_log (
      tenant_id, payment_id, user_id, batch_id, action,
      old_status, new_status, old_amount, new_amount,
      performed_by, notes
    ) VALUES (
      COALESCE(NEW.tenant_id, OLD.tenant_id, 1),
      NEW.id, NEW.user_id, NEW.batch_id, 'UPDATE',
      OLD.payment_status, NEW.payment_status,
      OLD.amount, NEW.amount,
      NULL, 'Payment updated via trigger'
    );
  ELSIF TG_OP = 'DELETE' THEN
    INSERT INTO payment_audit_log (
      tenant_id, payment_id, user_id, batch_id, action,
      old_status, old_amount, performed_by, notes
    ) VALUES (
      COALESCE(OLD.tenant_id, 1),
      OLD.id, OLD.user_id, OLD.batch_id, 'DELETE',
      OLD.payment_status, OLD.amount,
      NULL, 'Payment deleted'
    );
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE OR REPLACE FUNCTION log_user_deletion()
RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO audit_logs (tenant_id, user_id, action, entity_type, entity_id, old_values, new_values)
  VALUES (
    COALESCE(OLD.tenant_id, 1),
    NULL,
    'USER_DELETED',
    'users',
    OLD.id,
    jsonb_build_object(
      'email', OLD.email,
      'name', OLD.name,
      'role', OLD.role,
      'is_demo', OLD.is_demo,
      'created_at', OLD.created_at
    ),
    NULL
  );
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;

COMMIT;
