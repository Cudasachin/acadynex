-- ============================================================================
-- 056_smart_scheduling.sql
-- SMART SCHEDULING slice: physical rooms, room bookings, substitute requests.
--
-- Tables:
--   rooms               — bookable physical rooms, optionally per branch
--   room_bookings       — a room held for a time window (optionally a class)
--   substitute_requests — cover requests when a teacher is absent
--
-- ORDER-INDEPENDENCE (deliberate, do not "fix" with FKs):
--   * rooms.branch_id is a plain INT with NO foreign key. The branches table
--     (004) exists today WITHOUT tenant_id/timezone/manager_id/active columns;
--     the corp slice will widen it later. An FK to branches(id) would still
--     resolve, but the wider corp shape is not guaranteed at migration time, so
--     the route validates branch_id in SQL instead.
--   * room_bookings.room_id / live_class_id and substitute_requests.*_id are
--     likewise plain INTs (no FKs), so this file applies cleanly regardless of
--     which parallel roadmap slice has run. Tenancy is enforced by the route
--     (middleware/scope.js tenantIdOf), and orphans are impossible through the
--     API because every write re-validates its references.
--
-- Feature flag: system_settings key 'schedule.smart' = 'true' per tenant
-- (011 made settings per-tenant). Default is OFF — the route answers 403
-- FLAG_DISABLED until enabled:
--   INSERT INTO system_settings (tenant_id, key, value, description)
--   VALUES (1, 'schedule.smart', 'true', 'Smart scheduling board (056)')
--   ON CONFLICT (tenant_id, key) DO UPDATE SET value = 'true';
--
-- Idempotent and additive: safe on every boot through the migration runner.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS rooms (
  id        SERIAL PRIMARY KEY,
  tenant_id INT NOT NULL DEFAULT 1,
  branch_id INT,
  name      TEXT NOT NULL,
  capacity  INT,
  active    BOOLEAN DEFAULT true
);

CREATE TABLE IF NOT EXISTS room_bookings (
  id            SERIAL PRIMARY KEY,
  tenant_id     INT NOT NULL DEFAULT 1,
  room_id       INT NOT NULL,
  live_class_id INT,
  starts_at     TIMESTAMPTZ NOT NULL,
  ends_at       TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS substitute_requests (
  id                   SERIAL PRIMARY KEY,
  tenant_id            INT NOT NULL DEFAULT 1,
  live_class_id        INT NOT NULL,
  absent_teacher_id    INT,
  substitute_teacher_id INT,
  status               TEXT DEFAULT 'open',
  created_at           TIMESTAMPTZ DEFAULT NOW()
);

-- Overlap lookups always pin a room and a window first.
CREATE INDEX IF NOT EXISTS idx_room_bookings_room_window
  ON room_bookings (room_id, starts_at, ends_at);

COMMIT;
