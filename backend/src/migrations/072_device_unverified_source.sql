-- ============================================================================
-- 072_device_unverified_source.sql — distinguish the no-channel fallback enrolment.
--
-- gateStudentDevice enrolls a new device WITHOUT a step-up code when no delivery
-- channel exists (mail outage). It used source 'auto', which is also the
-- first-run value — so the audit trail could not tell "account's first device,
-- no challenge needed" from "challenge skipped because nothing could deliver
-- it". The fallback now writes 'auto-unverified' (authController.js); this
-- migration widens the CHECK to allow it. Forward-only, idempotent.
-- ============================================================================

BEGIN;

ALTER TABLE student_devices DROP CONSTRAINT IF EXISTS student_devices_source_check;
ALTER TABLE student_devices
  ADD CONSTRAINT student_devices_source_check CHECK (
    enrolment_source IN ('otp', 'auto', 'admin', 'auto-unverified')
  );

COMMIT;
