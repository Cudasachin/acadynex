-- ============================================================
-- 002: plugNmeet Migration
-- ============================================================

-- Add meeting provider tracking to live_classes
ALTER TABLE live_classes ADD COLUMN IF NOT EXISTS meeting_provider VARCHAR(20) DEFAULT 'legacy';
ALTER TABLE live_classes ADD COLUMN IF NOT EXISTS external_room_id VARCHAR(255);

-- Add provider tracking to class_recordings  
ALTER TABLE class_recordings ADD COLUMN IF NOT EXISTS external_recording_id VARCHAR(255);
ALTER TABLE class_recordings ADD COLUMN IF NOT EXISTS recording_url TEXT;

-- Idempotency: one plugNmeet recording maps to at most one LMS row.
-- Partial unique index (only rows that actually carry an external id).
CREATE UNIQUE INDEX IF NOT EXISTS uq_class_recordings_external_recording_id
  ON class_recordings (external_recording_id)
  WHERE external_recording_id IS NOT NULL;

-- Update the status check constraint to include 'cancelled' and 'error' if they aren't already
-- (PostgreSQL requires dropping and recreating the constraint)
ALTER TABLE live_classes DROP CONSTRAINT IF EXISTS live_classes_status_check;
ALTER TABLE live_classes ADD CONSTRAINT live_classes_status_check CHECK (status IN ('scheduled', 'live', 'completed', 'cancelled', 'error'));

-- The mediasoup_rooms table and the live_classes.mediasoup_* columns are left in
-- place: plugNmeet replaced the mediasoup engine outright, so they are inert
-- legacy data kept for historical rows. Dropping them is a separate change and
-- is NOT required for correctness.
