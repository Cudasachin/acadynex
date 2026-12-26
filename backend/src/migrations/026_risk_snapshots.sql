-- 026_risk_snapshots.sql
-- The risk score was a snapshot with no memory. A principal's real question is
-- not "who is at risk today" but "whose risk is RISING" — three weeks of
-- deterioration is actionable, one week is noise.
--
-- One row per student per batch per day. The weekly cron writes it; the trend
-- endpoint reads it. Tenant-scoped like every other owned table.

BEGIN;

CREATE TABLE IF NOT EXISTS student_risk_snapshots (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  score NUMERIC(5,2) NOT NULL CHECK (score >= 0 AND score <= 100),
  level VARCHAR(10) NOT NULL CHECK (level IN ('critical', 'high', 'medium', 'low', 'ok')),
  reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
  captured_on DATE NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, batch_id, student_id, captured_on)
);

CREATE INDEX IF NOT EXISTS idx_risk_snap_batch_day
  ON student_risk_snapshots (tenant_id, batch_id, captured_on DESC);
CREATE INDEX IF NOT EXISTS idx_risk_snap_student
  ON student_risk_snapshots (tenant_id, student_id, captured_on DESC);

COMMIT;
