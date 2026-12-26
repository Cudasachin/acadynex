-- ============================================================================
-- 025_crm_attribution_and_lead_timeline.sql
-- Makes the admissions CRM a CRM: attributable leads, an owned pipeline, and a
-- per-lead history.
--
-- WHAT WAS BROKEN
-- ---------------------------------------------------------------------------
-- 1. `demo_requests.updated_at` NEVER EXISTED. No migration created it, but
--    demoRequestController.sendPendingFeedbackRequests() writes
--    `updated_at = NOW()` in the same UPDATE that stamps
--    `feedback_request_sent_at`. On a database that matches the migrations,
--    that UPDATE raises 42703 (column does not exist), the catch swallows it,
--    and the stamp is never written. The half-hourly feedback-ask cron then
--    re-selects the same lead on every tick and asks for feedback again, for
--    ever. Migration 021's own comment says "`updated_at` changes for every
--    admin note edit" — the column was assumed to exist because every other
--    table has one.
--
-- 2. THERE WAS NO ATTRIBUTION. A lead arrived with a name, an email, a phone,
--    a course and a free-text message. Nothing recorded WHERE it came from, so
--    the pipeline could report how many leads there were but never which
--    channel produced them, and no follow-up could be judged. Every serious
--    competitor CRM (and every ad platform the institute is running) needs
--    this.
--
-- 3. THERE WAS NO LEAD OWNER AND NO NEXT ACTION. `teacher_id` is the person
--    who taught the DEMO CLASS, not the person who owns the sale. Nothing
--    tracked who is chasing the lead, or when they are next due to chase it.
--
-- 4. THERE WAS NO HISTORY. The entire relationship with a lead was ONE
--    `notes TEXT` column, fully overwritten by the next note. Every other
--    competitor CRM keeps a timeline. The admin UI even offered to delete
--    "notes and follow-up history" — history that never existed.
--
-- 5. THE FEEDBACK-ASK INDEX PREDICATE WAS UNSATISFIABLE FOR HALF ITS RANGE.
--    `status IN ('demo_taken', 'converted')` — but 'converted' is NOT a legal
--    `status` value (the CHECK constraint allows pending | approved | rejected
--    | cancelled | scheduled | demo_taken). No code has ever written
--    status='converted'; conversion is recorded on `converted_to_user`.
--    So the index covered a branch that can never match.
-- ============================================================================

BEGIN;

-- ── 1. The missing column the code already writes ───────────────────────────
ALTER TABLE demo_requests
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;

-- Backfill so existing rows do not read as "never touched".
UPDATE demo_requests
   SET updated_at = COALESCE(processed_at, scheduled_at, created_at, NOW())
 WHERE updated_at IS NULL;

-- Keep it fresh on every write, like every other table in the schema.
CREATE OR REPLACE FUNCTION touch_demo_requests_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_demo_requests_updated_at ON demo_requests;
CREATE TRIGGER trg_demo_requests_updated_at
  BEFORE UPDATE ON demo_requests
  FOR EACH ROW EXECUTE FUNCTION touch_demo_requests_updated_at();

-- ── 2. Attribution ──────────────────────────────────────────────────────────
-- `source` is the coarse channel an operator can filter and report on.
-- The utm_* columns preserve the raw campaign so a specific campaign can be
-- reported later without another migration.
--
-- The CHECK list is closed on purpose: a free-text source column would collect
-- "Website", "website", "Web", "web site" and "SEO" as five different values
-- and the funnel report would be worthless.
ALTER TABLE demo_requests
  ADD COLUMN IF NOT EXISTS source VARCHAR(32) NOT NULL DEFAULT 'website';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_demo_requests_source'
  ) THEN
    ALTER TABLE demo_requests
      ADD CONSTRAINT chk_demo_requests_source
      CHECK (source IN (
        'website',    -- the public enquiry form
        'walk_in',    -- entered by staff at the front desk
        'phone',      -- a call that became a lead
        'referral',   -- a friend or another institute
        'whatsapp',   -- a WhatsApp conversation
        'social',     -- social media
        'partner',    -- a channel partner / franchisee
        'campaign',   -- a paid or offline campaign
        'other'
      ));
  END IF;
END $$;

ALTER TABLE demo_requests
  ADD COLUMN IF NOT EXISTS utm_source VARCHAR(100),
  ADD COLUMN IF NOT EXISTS utm_medium VARCHAR(100),
  ADD COLUMN IF NOT EXISTS utm_campaign VARCHAR(100),
  ADD COLUMN IF NOT EXISTS utm_term VARCHAR(100),
  ADD COLUMN IF NOT EXISTS utm_content VARCHAR(100),
  ADD COLUMN IF NOT EXISTS referrer VARCHAR(500),
  ADD COLUMN IF NOT EXISTS landing_page VARCHAR(500);

-- The funnel report groups by (tenant_id, source, created_at).
CREATE INDEX IF NOT EXISTS idx_demo_requests_source
  ON demo_requests (tenant_id, source, created_at);

-- ── 3. Ownership and the next action ────────────────────────────────────────
-- `assigned_to` is a users row. Any staff member can own a lead; it is not
-- restricted to a "counsellor" role, because the role set (student | teacher
-- | admin | sub_admin | channel_partner) has no counsellor, and channel
-- partners are exactly the people who own partner-sourced leads.
ALTER TABLE demo_requests
  ADD COLUMN IF NOT EXISTS assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS follow_up_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS contacted_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_demo_requests_assigned
  ON demo_requests (tenant_id, assigned_to, status);

-- The "leads I owe a call to" query.
CREATE INDEX IF NOT EXISTS idx_demo_requests_follow_up
  ON demo_requests (tenant_id, follow_up_at)
  WHERE follow_up_at IS NOT NULL;

-- ── 4. The per-lead timeline ───────────────────────────────────────────────
-- One append-only row per meaningful event. This is the primitive that makes
-- "notes and follow-up history" real: the notes column is still the CURRENT
-- note, this is the HISTORY.
CREATE TABLE IF NOT EXISTS demo_request_events (
  id SERIAL PRIMARY KEY,
  demo_request_id INTEGER NOT NULL REFERENCES demo_requests(id) ON DELETE CASCADE,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFAULT 1,
  event_type VARCHAR(40) NOT NULL,
  actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  from_status VARCHAR(50),
  to_status VARCHAR(50),
  detail JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_demo_request_events_type'
  ) THEN
    ALTER TABLE demo_request_events
      ADD CONSTRAINT chk_demo_request_events_type
      CHECK (event_type IN (
        'created', 'approved', 'rejected', 'scheduled', 'rescheduled',
        'attended', 'feedback', 'converted', 'note', 'assigned',
        'contacted', 'cancelled', 'deleted'
      ));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_demo_request_events_lead
  ON demo_request_events (tenant_id, demo_request_id, created_at DESC);

-- ── 5. Fix the feedback-ask index predicate ────────────────────────────────
-- 'converted' was never a legal status, so that half of the predicate could
-- never match. Conversion is the `converted_to_user` flag.
DROP INDEX IF EXISTS idx_demo_requests_feedback_ask;
CREATE INDEX IF NOT EXISTS idx_demo_requests_feedback_ask
    ON demo_requests(tenant_id, feedback_request_sent_at)
 WHERE status = 'demo_taken' OR converted_to_user = true;

-- ── 6. A lead is never "the same lead" once it has been deleted ───────────
-- The duplicate-lead check matched soft-deleted rows, so a lead that had been
-- rejected and deleted could not re-submit the same course.
CREATE INDEX IF NOT EXISTS idx_demo_requests_email_course
  ON demo_requests (tenant_id, lower(email), lower(language))
 WHERE deleted_at IS NULL;

COMMIT;
