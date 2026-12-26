-- ============================================================================
-- 046_device_token_rotation_grace.sql
-- Make the device-token ratchet safe against a stale-but-legitimate token.
--
-- WHY THIS IS NEEDED
-- 045 introduced rotation: every successful sign-in replaces
-- `student_devices.token_hash`, so a copy of an old token stops working once
-- the real student signs in again. But lookup matched only the *current* hash,
-- so a client still holding the previous one was treated as an entirely new
-- device and `enrolDevice` inserted a second row for the same physical machine.
--
-- That is a self-inflicted lockout. A double-tapped sign-in, a retry after a
-- 502, or the axios interceptor re-issuing a request each burn one of the three
-- device slots silently. After three of them the student is permanently at the
-- cap and every sign-in demands an email code - the exact class of complaint the
-- whole change was meant to end.
--
-- The fix is to remember the hash that was just retired and keep accepting it
-- for a short, bounded grace window. A stale-but-recent token re-ratchets the
-- SAME row instead of creating a new one; a token older than the grace window is
-- genuinely a different device, which is where the anti-sharing property is
-- preserved.
--
-- Additive and idempotent.
-- ============================================================================

BEGIN;

ALTER TABLE student_devices
  ADD COLUMN IF NOT EXISTS previous_token_hash CHAR(64),
  ADD COLUMN IF NOT EXISTS rotated_at TIMESTAMPTZ;

COMMENT ON COLUMN student_devices.previous_token_hash IS
  'The token_hash this row held before the most recent ratchet. Accepted for a short grace window so a retried or double-tapped sign-in re-ratchets the same row instead of enrolling a duplicate device.';
COMMENT ON COLUMN student_devices.rotated_at IS
  'When the token last changed. Bounds how long previous_token_hash stays acceptable.';

-- A device row is one physical machine. Without this, a race between two
-- concurrent sign-ins could still create two rows for it.
CREATE UNIQUE INDEX IF NOT EXISTS idx_student_devices_previous_token
  ON student_devices (previous_token_hash)
  WHERE previous_token_hash IS NOT NULL;

-- Lookup by "current or recently-retired hash", which is the hot path on login.
CREATE INDEX IF NOT EXISTS idx_student_devices_token_rotation
  ON student_devices (user_id, rotated_at)
  WHERE revoked_at IS NULL;

COMMIT;
