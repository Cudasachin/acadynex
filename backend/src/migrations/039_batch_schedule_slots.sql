-- ============================================================================
-- 039_batch_schedule_slots.sql
-- Weekly timetable for a cohort, and the link from a generated session back to
-- the slot that created it.
--
-- The product had one row per class and no weekly pattern, so an admin
-- re-created every session by hand and nothing could answer "what is on today".
-- This adds the pattern (`batch_schedule_slots`) and an idempotency key on the
-- sessions it generates.
--
-- Nothing existing is rewritten. A one-off class created through the normal
-- form keeps slot_id NULL and behaves exactly as before; the unique index only
-- covers generated rows, so it cannot conflict with hand-made ones.
--
-- Idempotent and additive: safe on every boot through the migration runner and
-- safe to re-run against a database that already has these objects.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS batch_schedule_slots (
  id            SERIAL PRIMARY KEY,
  tenant_id     INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id) ON DELETE CASCADE,
  batch_id      INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  -- Null means "whoever is assigned to the batch"; the generator resolves it at
  -- generation time so a change of faculty does not require editing every slot.
  teacher_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  -- 0 = Sunday … 6 = Saturday, matching EXTRACT(DOW FROM date).
  day_of_week   SMALLINT NOT NULL CHECK (day_of_week BETWEEN 0 AND 6),
  -- Wall-clock time in the institute's scheduling clock (IST). The generator
  -- converts to a timestamptz, which is what live_classes stores.
  start_time    TIME NOT NULL,
  duration_minutes INTEGER NOT NULL DEFAULT 60 CHECK (duration_minutes BETWEEN 5 AND 600),
  room_code     VARCHAR(100),
  effective_from DATE NOT NULL,
  effective_to   DATE,
  is_active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT batch_schedule_slots_effective_window
    CHECK (effective_to IS NULL OR effective_to >= effective_from)
);

COMMENT ON TABLE batch_schedule_slots IS
  'Weekly recurrence pattern for a cohort. Sessions are materialised into live_classes by an explicit generate action, never by a cron.';

-- One slot per batch/day/time/start-of-window. Editing a pattern means closing
-- the old slot (effective_to) and opening a new one, so history stays readable.
CREATE UNIQUE INDEX IF NOT EXISTS uq_batch_schedule_slots_pattern
  ON batch_schedule_slots (batch_id, day_of_week, start_time, effective_from);

CREATE INDEX IF NOT EXISTS idx_batch_schedule_slots_batch_active
  ON batch_schedule_slots (batch_id, is_active);

CREATE INDEX IF NOT EXISTS idx_batch_schedule_slots_teacher
  ON batch_schedule_slots (tenant_id, teacher_id)
  WHERE is_active;

ALTER TABLE live_classes
  ADD COLUMN IF NOT EXISTS slot_id INTEGER REFERENCES batch_schedule_slots(id) ON DELETE SET NULL;

ALTER TABLE live_classes
  ADD COLUMN IF NOT EXISTS room_code VARCHAR(100);

COMMENT ON COLUMN live_classes.slot_id IS
  'Set only on sessions generated from a timetable slot; NULL for hand-made one-off classes.';

-- The idempotency key for generation: the same slot can never produce two
-- sessions at the same instant. Partial, so hand-made classes (slot_id NULL)
-- are unaffected and may still be scheduled freely.
CREATE UNIQUE INDEX IF NOT EXISTS uq_live_classes_slot_occurrence
  ON live_classes (slot_id, scheduled_at)
  WHERE slot_id IS NOT NULL;

-- "Today's agenda" and the teacher's next-session lookup.
CREATE INDEX IF NOT EXISTS idx_live_classes_tenant_scheduled
  ON live_classes (tenant_id, scheduled_at)
  WHERE status IN ('scheduled', 'live');

COMMIT;
