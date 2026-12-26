-- ============================================================================
-- 003 — Remove the publicly-known default admin credential
-- ============================================================================
--
-- 000_complete_schema.sql used to seed two admin accounts with the bcrypt hash of
-- "password". That hash is printed in this repository, so every deployment that
-- ran the migration shipped an admin account anyone could sign in to.
--
-- The seed has been removed from 000 for fresh installs. This migration closes
-- the hole on databases that already applied it.
--
-- Safety: only accounts whose password hash is *exactly* that known hash are
-- touched. An operator who changed the password keeps full access. Affected
-- accounts are DEACTIVATED rather than deleted, so their ownership of batches,
-- payments and audit rows is preserved.
--
-- To recover an affected account:
--   1. ADMIN_EMAIL=<that email> server-scripts/create-admin-user.sh
--      (sets a fresh random password and re-activates the account)
-- ============================================================================

DO $$
DECLARE
  known_hash CONSTANT TEXT := '$2a$10$92IXUNpkjO0rOQ5byMi.Ye4oKoEa3Ro9llC/.og/at2.uheWG/igi';
  affected   INTEGER;
BEGIN
  UPDATE users
     SET is_active = false,
         -- Reuse the suspension columns so the login path surfaces a clear reason
         -- instead of a generic "account deactivated".
         is_suspended = true,
         suspension_reason = 'Default password removed — reset required (migration 003)',
         updated_at = NOW()
   WHERE password = known_hash
     AND is_active = true;

  GET DIAGNOSTICS affected = ROW_COUNT;

  IF affected > 0 THEN
    RAISE WARNING 'Migration 003: deactivated % account(s) still using the published default password. Run server-scripts/create-admin-user.sh with ADMIN_EMAIL=<email> to restore access with a fresh password.', affected;
  END IF;
END;
$$;
