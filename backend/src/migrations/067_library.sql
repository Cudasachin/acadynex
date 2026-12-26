-- 067_library.sql — recording library clips (RECORDING LIBRARY slice).
-- Forward-only, guarded, re-runnable. No drops.
BEGIN;

CREATE TABLE IF NOT EXISTS recording_clips (
  id SERIAL PRIMARY KEY,
  tenant_id INT NOT NULL DEFAULT 1,
  recording_id INT NOT NULL REFERENCES class_recordings(id) ON DELETE CASCADE,
  owner_id INT REFERENCES users(id) ON DELETE SET NULL,
  title TEXT,
  starts_at_sec INT NOT NULL,
  ends_at_sec INT NOT NULL,
  share_token TEXT UNIQUE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT chk_clip_range CHECK (starts_at_sec >= 0 AND ends_at_sec > starts_at_sec)
);
CREATE INDEX IF NOT EXISTS idx_recording_clips_recording
  ON recording_clips (recording_id);
CREATE INDEX IF NOT EXISTS idx_recording_clips_tenant
  ON recording_clips (tenant_id);

COMMIT;
