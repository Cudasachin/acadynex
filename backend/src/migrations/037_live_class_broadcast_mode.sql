-- ============================================================================
-- 037_live_class_broadcast_mode.sql
-- One-way ("broadcast") live classes: webinar-style sessions where only the
-- instructor presents.
--
-- In a revision lecture or a guest webinar the teacher is the only speaker; an
-- unplanned student microphone or camera derails it. `broadcast_mode` records
-- that intent on the class itself, and the classroom provider turns it into the
-- vendor-sanctioned participant locks (see plugnmeetAdapter.js) so students join
-- unable to publish audio, video or screen share. The instructor is exempt:
-- plugNmeet gives administrators a fresh lock set on join, and the moderator
-- keeps the ability to unlock a student live.
--
-- Additive and idempotent. Existing classes keep the interactive behaviour, so
-- this changes nothing until a class is explicitly marked as a broadcast.
-- ============================================================================

BEGIN;

ALTER TABLE live_classes
  ADD COLUMN IF NOT EXISTS broadcast_mode BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN live_classes.broadcast_mode IS
  'TRUE = webinar/lecture format: enrolled students join as view-only participants (mic, camera and screen share locked). Instructor is exempt and may unlock a student live.';

COMMIT;
