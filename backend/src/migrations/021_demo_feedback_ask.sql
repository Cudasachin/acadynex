-- ============================================================================
-- 021_demo_feedback_ask.sql
-- The 48-hour demo funnel asks for feedback AFTER the demo. The template and its
-- tests existed; nothing ever called them, so the ask silently never went out.
--
-- A column, not a flag in the row body, because the worker must be restart-safe:
-- a re-run has to know which leads were already asked without re-mailing them,
-- and `updated_at` changes for every admin note edit.
-- ============================================================================

ALTER TABLE demo_requests
  ADD COLUMN IF NOT EXISTS feedback_request_sent_at TIMESTAMPTZ;

-- Only unanswered, recently-taken demos are candidates.
CREATE INDEX IF NOT EXISTS idx_demo_requests_feedback_ask
    ON demo_requests(tenant_id, feedback_request_sent_at)
 WHERE status IN ('demo_taken', 'converted');
