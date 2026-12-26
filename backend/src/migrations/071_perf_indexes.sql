-- ============================================================================
-- 071_perf_indexes.sql
-- Missing indexes on the hot read paths flagged by the performance audit.
--
-- Each index below maps to a real query shape; none is speculative:
--   * class_participants already has UNIQUE(class_id, user_id), so class-first
--     lookups are covered — but every "this student's attendance" query filters
--     user_id first and was doing a sequential scan.
--   * h5p_content_access had NO index at all: the per-view upsert lookup and the
--     batch engagement/report aggregates both scanned the whole table.
--   * study_material_access only had UNIQUE(material_id, user_id, batch_id);
--     the per-batch engagement LATERAL and report-card aggregate filter
--     (tenant_id, batch_id) and could not use it.
--   * payments revenue windows filter (tenant_id, payment_status='completed',
--     payment_date >= …); only single-column user/batch indexes existed.
--
-- Column order note: for the access tables the engagement LATERAL binds all of
-- (tenant_id, batch_id, user_id) with equality, while the report-card aggregate
-- binds only (tenant_id, batch_id). Leading (tenant_id, batch_id, user_id)
-- serves both — the second query uses the two-column prefix and can group on
-- the third.
-- ============================================================================

BEGIN;

-- Student-centric attendance ("all classes this student joined"). The existing
-- UNIQUE index leads with class_id and cannot serve a user_id-first filter.
CREATE INDEX IF NOT EXISTS idx_class_participants_user
  ON class_participants (user_id, class_id);

-- H5P per-view upsert: SELECT id … WHERE content_id AND user_id AND batch_id.
CREATE INDEX IF NOT EXISTS idx_h5p_access_lookup
  ON h5p_content_access (content_id, user_id, batch_id);

-- H5P engagement LATERAL (per student) + report-card aggregate (per batch).
CREATE INDEX IF NOT EXISTS idx_h5p_access_batch_user
  ON h5p_content_access (tenant_id, batch_id, user_id);

-- Study-material engagement LATERAL (per student) + batch aggregates. The
-- material-first UNIQUE index already covers per-material statistics.
CREATE INDEX IF NOT EXISTS idx_sma_batch_user
  ON study_material_access (tenant_id, batch_id, user_id);

-- Revenue total / window / daily sparkline: equality on tenant + status, then a
-- payment_date range. A bare payment_date index would still scan other tenants.
CREATE INDEX IF NOT EXISTS idx_payments_revenue_window
  ON payments (tenant_id, payment_status, payment_date);

-- Recording stream lookup: the static route resolves a file to its row on every
-- range request. Equality on file_name / file_path lets that use an index instead
-- of the leading-wildcard LIKE scan it used to do.
CREATE INDEX IF NOT EXISTS idx_class_recordings_file_name
  ON class_recordings (file_name);
CREATE INDEX IF NOT EXISTS idx_class_recordings_file_path
  ON class_recordings (file_path);

COMMIT;