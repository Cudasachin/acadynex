-- ============================================================================
-- 024_recording_stream_lease.sql
-- Stops a recording from being deleted while a student is watching it.
--
-- THE BUG
-- ---------------------------------------------------------------------------
-- The retention purge unlinks the MP4 and DELETEs the row with no regard for
-- whether somebody is streaming it. A student's video then died mid-lecture:
-- the next Range request found no row and answered 403/404.
--
-- It is not a rare race. Under the per-batch cap only the newest 2 recordings
-- per batch survive, so on a 10-class batch a student watching lecture 7 loses
-- it the moment the disk crosses 90% or the tenant exceeds its storage quota —
-- mid-lecture, with no explanation.
--
-- THE FIX
-- ---------------------------------------------------------------------------
-- A "last streamed" lease. The streaming route stamps `last_accessed_at`
-- whenever it serves a recording; the purge skips anything streamed in the
-- last few minutes, and unlinks the file only after that grace period.
--
-- `last_accessed_at` is deliberately NOT a hard FK and is not used for
-- authorisation — it only says "somebody was playing this recently".
-- ============================================================================

ALTER TABLE class_recordings
  ADD COLUMN IF NOT EXISTS last_accessed_at TIMESTAMPTZ;

-- The purge scans per tenant, so the index that matters is (tenant_id,
-- last_accessed_at).
CREATE INDEX IF NOT EXISTS idx_recordings_last_accessed
  ON class_recordings (tenant_id, last_accessed_at);
