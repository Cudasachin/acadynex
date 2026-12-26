-- ============================================================================
-- 043_announcement_scheduling_reads.sql
-- Broadcast notices get two operational capabilities that a coaching institute
-- actually needs and this schema did not have:
--
--   1. A publish window. `scheduled_at` holds a notice back until that instant
--      and `expires_at` retires it, so a "Diwali holidays" pin stops sitting on
--      every dashboard in January. Both are nullable with no default, so every
--      existing row is "publish immediately, never expires" — i.e. byte-for-byte
--      the behaviour before this migration.
--   2. Read receipts. `announcement_reads` records the first moment a student
--      actually saw a notice, so the composer can answer "did my 47 students
--      see the fee reminder?" instead of "I hope so."
--
-- Design notes:
--   * TIMESTAMPTZ, deliberately. batch_announcements.created_at is a legacy
--     `timestamp without time zone`; the new columns are instants. Node sends
--     an absolute ISO instant and every predicate compares against NOW(), which
--     is also timestamptz — so the gate cannot drift with the session timezone
--     and a notice does not silently appear 5.5 hours early.
--   * There is NO cron job here, and that is the point. The publish gate is
--     enforced in the SELECT of every read path, so a notice can never leak
--     because a scheduler was down, and it appears on its own the first time
--     anyone reads after its instant.
--   * batch_id becomes nullable to give a notice an institute-wide audience.
--     This relaxes a constraint and deletes nothing; every existing row keeps
--     its cohort. The student/teacher read paths INNER JOIN batches, so a
--     batch-less row is simply invisible to them until the UNION branch added
--     in the controller makes the tenant-wide audience work.
--   * UNIQUE (announcement_id, user_id, tenant_id) makes the receipt write
--     idempotent: ON CONFLICT DO NOTHING means a refresh does not double-count
--     a student, and read_at keeps the first-seen instant.
--   * tenant_id is NOT NULL DEFAULT 1 on the new table, matching the stamping
--     convention the rest of the schema uses, so receipts cannot leak across
--     institutes even if an id is forged.
--
-- Additive and idempotent. Nothing is dropped.
-- ============================================================================

BEGIN;

-- ── 1. Publish window on the live notices table ─────────────────────────────
ALTER TABLE batch_announcements
  ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS expires_at   TIMESTAMPTZ;

COMMENT ON COLUMN batch_announcements.scheduled_at IS
  'Instant the notice becomes visible in a read path. NULL = already published.';
COMMENT ON COLUMN batch_announcements.expires_at IS
  'Instant the notice stops being visible. NULL = never expires.';

-- Institute-wide audience. Constraint relaxation only; no data is touched.
ALTER TABLE batch_announcements ALTER COLUMN batch_id DROP NOT NULL;

-- The gate reads these on every request, and a composer list filters by the
-- window, so index them rather than seq-scanning the table per dashboard.
CREATE INDEX IF NOT EXISTS idx_batch_announcements_publish_window
  ON batch_announcements (tenant_id, batch_id, scheduled_at, expires_at);

-- Tenant-wide notices are a distinct access pattern from cohort notices and
-- the planner wants a partial index that matches the NULL-batch branch.
CREATE INDEX IF NOT EXISTS idx_batch_announcements_tenant_wide
  ON batch_announcements (tenant_id, created_at DESC)
  WHERE batch_id IS NULL;

-- ── 2. Read receipts ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS announcement_reads (
  id              SERIAL PRIMARY KEY,
  announcement_id INTEGER NOT NULL REFERENCES batch_announcements(id) ON DELETE CASCADE,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tenant_id       INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id) ON DELETE CASCADE,
  read_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- One receipt per reader per notice. Makes the write idempotent and keeps
  -- read_at as the first-seen instant.
  CONSTRAINT announcement_reads_unique_reader UNIQUE (announcement_id, user_id, tenant_id)
);

-- "How many of my cohort have read this" is a count grouped by notice, so the
-- receipts must be reachable by announcement first.
CREATE INDEX IF NOT EXISTS idx_announcement_reads_by_announcement
  ON announcement_reads (announcement_id, tenant_id);

-- The inverse lookup — which notices this student has already seen — is what
-- makes a student-facing list able to show an unread badge without N queries.
CREATE INDEX IF NOT EXISTS idx_announcement_reads_by_user
  ON announcement_reads (user_id, tenant_id, read_at DESC);

COMMIT;
