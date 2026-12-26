-- ============================================================================
-- 045_student_devices.sql
-- Replace "one browser-generated string per account" with a small, named,
-- user-managed set of enrolled devices.
--
-- WHY THIS EXISTS
-- The old control stored `users.locked_device_id` = whatever the browser put in
-- localStorage, and refused login on any mismatch. localStorage is scoped per
-- browser profile, so Chrome -> Edge, a private window, clearing site data, an
-- OS storage flush or the Android app all produced a "different device" and a
-- hard 403 with no self-service way out. The same string was readable and
-- copyable from devtools, so it did not stop the credential sharing it existed
-- to stop. It was simultaneously too strict for honest students and too weak
-- against actual sharers.
--
-- WHAT THIS REPLACES IT WITH
--   * A device is a SERVER-ISSUED opaque token, not a client invention. The
--     client cannot forge or copy one it was not given.
--   * Up to three active per student, each labelled, each self-retirable.
--   * An unknown device triggers a step-up code, never a block.
--   * Concurrency (who is signed in right now) stays a separate concern and is
--     still enforced by `user_sessions`, which is the control that actually
--     prevents sharing.
--
-- WHAT IS DELIBERATELY ABSENT
-- No canvas/WebGL/audio fingerprinting and no behavioural profiling. The
-- students here are largely minors, and the DPDP Act 2023 prohibits
-- profiling and behavioural monitoring of children without verifiable parental
-- consent; web-only fingerprints are also documented to drift within days, so
-- they are a poor gate. `platform_hint` / `browser_hint` are coarse labels
-- derived from the User-Agent purely so a student can tell "Chrome on Windows"
-- from "Redmi Note 12" when choosing what to retire.
--
-- IP is recorded per device and per session. It is a SIGNAL for the admin
-- (one account live from two distant IPs at once is the real sharing case),
-- not a gate: a student moving between mobile data and home Wi-Fi is ordinary,
-- and blocking on IP change would recreate the exact lockout this migration
-- exists to remove.
--
-- `users.locked_device_id` / `device_name` are LEFT IN PLACE and unused by the
-- new path. Dropping them would break the admin reset endpoint mid-deploy, and
-- they are the only record of who was legacy-locked.
--
-- Additive and idempotent.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS student_devices (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- SHA-256 of the opaque token the server issued. The plaintext token is never
  -- stored, so a database read cannot hand out someone's device credentials.
  token_hash CHAR(64) NOT NULL,
  label VARCHAR(120) NOT NULL DEFAULT 'Unknown device',
  platform_hint VARCHAR(40) NOT NULL DEFAULT 'unknown',
  browser_hint VARCHAR(40) NOT NULL DEFAULT 'unknown',
  -- 'otp'  = self-served after a step-up code (the normal path)
  -- 'auto' = first enrolment, no challenge needed (account had no devices)
  -- 'admin'= enrolled by staff
  enrolment_source VARCHAR(20) NOT NULL DEFAULT 'auto',
  enrolment_ip VARCHAR(45),
  last_ip VARCHAR(45),
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  seen_count INTEGER NOT NULL DEFAULT 1,
  revoked_at TIMESTAMPTZ,
  revoked_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  -- One token belongs to exactly one student account, globally.
  CONSTRAINT student_devices_token_hash_key UNIQUE (token_hash),
  CONSTRAINT student_devices_source_check CHECK (
    enrolment_source IN ('otp', 'auto', 'admin')
  )
);

COMMENT ON COLUMN student_devices.token_hash IS
  'SHA-256 of the server-issued device token. Never store the plaintext.';
COMMENT ON COLUMN student_devices.revoked_at IS
  'NULL means active. Retired devices are kept for the audit trail, not deleted.';
COMMENT ON COLUMN student_devices.last_ip IS
  'Risk signal for the admin. Not an access control - mobile data and Wi-Fi both happen.';

-- "which devices does this student still have", and the cap check that reads it.
CREATE INDEX IF NOT EXISTS idx_student_devices_user_active
  ON student_devices (user_id)
  WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_student_devices_tenant_user
  ON student_devices (tenant_id, user_id);
-- The reseller signal: one token seen against many accounts.
CREATE INDEX IF NOT EXISTS idx_student_devices_token_lookup
  ON student_devices (token_hash);

-- Pending step-up codes for an unrecognised device. Mirrors the shape of
-- `password_resets`, which is already reviewed and working in this codebase.
CREATE TABLE IF NOT EXISTS device_enrolment_challenges (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- The new device the student is standing at. Bound into the code so a
  -- challenge issued for laptop A cannot be redeemed from phone B.
  pending_token_hash CHAR(64) NOT NULL,
  -- Stored as `salt:hmac-sha256-hex`, so 97 characters. A CHAR(64) here looked
  -- tidy and rejected every challenge on insert.
  code_hash VARCHAR(128) NOT NULL,
  channel VARCHAR(20) NOT NULL DEFAULT 'email',
  request_ip VARCHAR(45),
  attempts INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ NOT NULL,
  fulfilled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT device_enrolment_challenges_channel_check CHECK (
    channel IN ('email', 'whatsapp')
  )
);

COMMENT ON COLUMN device_enrolment_challenges.pending_token_hash IS
  'Hash of the device token being enrolled. The code only works from this device.';
COMMENT ON COLUMN device_enrolment_challenges.attempts IS
  'Wrong-code counter. Capped so the code cannot be brute forced.';

-- Idempotent widening for any environment where this table was already created
-- with the original CHAR(64), which could not hold `salt:hmac`.
ALTER TABLE device_enrolment_challenges
  ALTER COLUMN code_hash TYPE VARCHAR(128);

-- Only one open challenge per device per student at a time.
CREATE UNIQUE INDEX IF NOT EXISTS idx_device_challenges_open
  ON device_enrolment_challenges (user_id, pending_token_hash)
  WHERE fulfilled_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_device_challenges_expiry
  ON device_enrolment_challenges (expires_at)
  WHERE fulfilled_at IS NULL;

-- Exam pinning: an attempt remembers the device it started on, so a mid-test
-- machine change can be refused while everyday login stays flexible.
ALTER TABLE assessment_attempts
  ADD COLUMN IF NOT EXISTS device_token_hash CHAR(64);

COMMENT ON COLUMN assessment_attempts.device_token_hash IS
  'The enrolled device this attempt started on. A different device mid-attempt is refused.';

-- Which enrolled device each live session came from. Without this, "remove
-- this device" could only mean "sign the student out everywhere", which is
-- worse than doing nothing.
ALTER TABLE user_sessions
  ADD COLUMN IF NOT EXISTS device_token_hash CHAR(64);

COMMENT ON COLUMN user_sessions.device_token_hash IS
  'Hash of the enrolled device token that created this session. NULL for staff and legacy rows.';

CREATE INDEX IF NOT EXISTS idx_user_sessions_device
  ON user_sessions (user_id, device_token_hash)
  WHERE is_active = true;

COMMIT;
