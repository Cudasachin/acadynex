-- ============================================================================
-- 052_analytics.sql — ANALYTICS tables (platform roadmap, backend only)
--
-- Forward-only, fully guarded, safe to re-run. Time: UTC (TIMESTAMPTZ).
-- Flag: analytics.insight (kill-switch, missing row = enabled).
-- Tables: saved_views | metric_snapshots
-- ============================================================================

BEGIN;

-- ── 1. Saved dashboard views (per-user named filter sets) ────────────────────
CREATE TABLE IF NOT EXISTS saved_views (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  owner_id INTEGER,
  name TEXT NOT NULL,
  kind TEXT NOT NULL,
  filters JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE saved_views ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE saved_views ADD COLUMN IF NOT EXISTS owner_id INTEGER;
ALTER TABLE saved_views ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE saved_views ADD COLUMN IF NOT EXISTS kind TEXT;
ALTER TABLE saved_views ADD COLUMN IF NOT EXISTS filters JSONB;
ALTER TABLE saved_views ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE INDEX IF NOT EXISTS idx_saved_views_tenant ON saved_views(tenant_id, owner_id);
CREATE INDEX IF NOT EXISTS idx_saved_views_kind ON saved_views(tenant_id, kind);

-- ── 2. Daily pre-aggregated metric snapshots (powers /overview sparklines) ────
CREATE TABLE IF NOT EXISTS metric_snapshots (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  metric TEXT NOT NULL,
  bucket DATE NOT NULL,
  value NUMERIC NOT NULL,
  UNIQUE (tenant_id, metric, bucket)
);
ALTER TABLE metric_snapshots ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE metric_snapshots ADD COLUMN IF NOT EXISTS metric TEXT;
ALTER TABLE metric_snapshots ADD COLUMN IF NOT EXISTS bucket DATE;
ALTER TABLE metric_snapshots ADD COLUMN IF NOT EXISTS value NUMERIC;
CREATE INDEX IF NOT EXISTS idx_metric_snapshots_lookup ON metric_snapshots(tenant_id, metric, bucket DESC);

-- ── 3. Kill-switch row (absent = enabled; this row documents the key) ─────────
INSERT INTO tenant_feature_flags (tenant_id, key, enabled)
VALUES (1, 'analytics.insight', true)
ON CONFLICT (tenant_id, key) DO NOTHING;

COMMIT;
