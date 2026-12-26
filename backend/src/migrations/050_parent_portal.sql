-- ============================================================================
-- 050_parent_portal.sql — PORTALS slice (MERGED SUPERSET): parent portal +
-- alumni portal + visa tracking + counselor dashboard. Platform-wide modules,
-- each behind a per-tenant flag in system_settings (portal.parent,
-- portal.alumni, visa.tracking). tenant 1 rows are the global defaults.
--
-- Merged from 050_parent_portal.sql + 050_portals.sql (duplicate NN_ prefix;
-- the portals file is deleted). Guarded superset of both: every statement is
-- IF NOT EXISTS / WHERE NOT EXISTS, so DBs that already applied either or
-- both files converge to the same schema on re-run.
--
-- DPDP/GDPR notes:
-- - parent_student_links + every parent read of a MINOR's record is access to
--   a child's personal data: routes log it via audit_logs (see portalAudit.js).
-- - visa_documents stores file paths to identity documents. There is intentionally
--   NO auto-purge here: retention is the institute's documented policy. Do not
--   shorten/lengthen it in a migration without a product decision.
-- - messages (000) carries parent↔teacher mail; same retention policy applies.
-- ============================================================================

BEGIN;

-- ── (1) users role CHECK: add 'parent' ──────────────────────────────────────
DO $$
DECLARE
  r RECORD;
BEGIN
  -- Drop the existing role check whether it is named (fresh DBs) or anonymous.
  FOR r IN
    SELECT conname
      FROM pg_constraint
     WHERE conrelid = 'users'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) ILIKE '%channel_partner%'
  LOOP
    EXECUTE format('ALTER TABLE users DROP CONSTRAINT %I', r.conname);
  END LOOP;

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_role_check') THEN
    ALTER TABLE users ADD CONSTRAINT users_role_check
      CHECK (role IN ('student', 'teacher', 'admin', 'sub_admin', 'channel_partner', 'parent'));
  END IF;
END $$;

-- ── (2) parent ↔ student links ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS parent_student_links (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  parent_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  relationship TEXT,
  permissions JSONB NOT NULL DEFAULT '{"attendance":true,"grades":true,"fees":true,"classes":true,"messages":true}'::jsonb,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(parent_id, student_id)
);

CREATE INDEX IF NOT EXISTS idx_parent_links_parent ON parent_student_links(tenant_id, parent_id);
CREATE INDEX IF NOT EXISTS idx_parent_links_student ON parent_student_links(tenant_id, student_id);

COMMENT ON TABLE parent_student_links IS 'A parent may read ONLY linked students; every read is audit-logged (minor data).';

-- ── (3) fee approvals (pay-on-behalf; money = integer minor + ISO) ───────────
CREATE TABLE IF NOT EXISTS fee_approvals (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  purpose TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'cancelled')),
  decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_fee_approvals_parent ON fee_approvals(tenant_id, parent_id, status);
CREATE INDEX IF NOT EXISTS idx_fee_approvals_student ON fee_approvals(tenant_id, student_id, status);

-- ── (4) parent_messages ONLY if no chat table exists ─────────────────────────
-- Spec literal: messages (000) + batch_chat_messages (000) exist, so this
-- block intentionally creates nothing on this schema (slices reuse `messages`,
-- tenant_id added by 011). The student context for a parent↔teacher thread is
-- derived server-side from parent_student_links, not stored on the message row.
DO $$
BEGIN
  IF to_regclass('public.messages') IS NULL
     AND to_regclass('public.batch_chat_messages') IS NULL THEN
    CREATE TABLE parent_messages (
      id SERIAL PRIMARY KEY,
      tenant_id INTEGER NOT NULL DEFAULT 1,
      sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      receiver_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      student_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      read_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX idx_parent_messages_thread
      ON parent_messages(tenant_id, sender_id, receiver_id, created_at DESC);
  END IF;
END $$;

-- ── (5) alumni portal ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS alumni_profiles (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  graduation_year INTEGER CHECK (graduation_year IS NULL OR (graduation_year >= 1950 AND graduation_year <= 2100)),
  headline TEXT,
  is_mentor BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_alumni_tenant ON alumni_profiles(tenant_id, is_mentor);

CREATE TABLE IF NOT EXISTS job_posts (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  posted_by INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  closes_at TIMESTAMP,
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_job_posts_active ON job_posts(tenant_id, active, closes_at DESC);

CREATE TABLE IF NOT EXISTS mentorship_requests (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  mentee_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mentor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'declined', 'cancelled')),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CHECK (mentee_id <> mentor_id)
);

CREATE INDEX IF NOT EXISTS idx_mentorship_mentee ON mentorship_requests(tenant_id, mentee_id, status);
CREATE INDEX IF NOT EXISTS idx_mentorship_mentor ON mentorship_requests(tenant_id, mentor_id, status);

-- ── (6) visa tracking ──────────────────────────────────────────────────────
-- counselor_id: the staff member owning this case. There is NO 'counsellor'
-- role in the users role set; any staff (admin/sub_admin/teacher/
-- channel_partner) may be assigned. The admissions side of the same
-- relationship lives in demo_requests.assigned_to (CRM slice, 025).
CREATE TABLE IF NOT EXISTS visa_cases (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  counselor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  country TEXT,
  visa_type TEXT,
  status TEXT NOT NULL DEFAULT 'open'
    CHECK (status IN ('open', 'in_progress', 'submitted', 'approved', 'rejected', 'cancelled')),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_visa_cases_student ON visa_cases(tenant_id, student_id, status);
CREATE INDEX IF NOT EXISTS idx_visa_cases_counselor ON visa_cases(tenant_id, counselor_id, status);

CREATE TABLE IF NOT EXISTS visa_milestones (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  case_id INTEGER NOT NULL REFERENCES visa_cases(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  due_at TIMESTAMP,
  completed_at TIMESTAMP,
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_visa_milestones_case ON visa_milestones(case_id, sort, id);

CREATE TABLE IF NOT EXISTS visa_documents (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  case_id INTEGER NOT NULL REFERENCES visa_cases(id) ON DELETE CASCADE,
  milestone_id INTEGER REFERENCES visa_milestones(id) ON DELETE SET NULL,
  file_path TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'verified', 'rejected')),
  verified_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  verified_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_visa_docs_case ON visa_documents(tenant_id, case_id, status);

COMMENT ON TABLE visa_documents IS 'Identity-document references. Retention follows institute policy; no auto-purge in this slice.';

-- ── (7) parent notification preferences ────────────────────────────────────
-- Needed by GET/PUT /api/parent/notification-prefs. One row per parent per
-- tenant; missing row = defaults (email on, whatsapp off, digest on).
CREATE TABLE IF NOT EXISTS parent_notification_prefs (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  parent_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  prefs JSONB NOT NULL DEFAULT '{"email":true,"whatsapp":false,"digest":true}'::jsonb,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  UNIQUE(tenant_id, parent_id)
);

-- ── Per-tenant feature flags (global defaults on tenant 1) ─────────────────
-- WHERE NOT EXISTS (not ON CONFLICT): 000 shipped UNIQUE(key), 011 replaced it
-- with UNIQUE(tenant_id, key), so neither conflict target exists on all DBs.
INSERT INTO system_settings (key, value, description, tenant_id)
SELECT 'portal.parent', 'true', 'Parent portal (/api/parent). Per-tenant kill switch.', 1
WHERE NOT EXISTS (SELECT 1 FROM system_settings WHERE key = 'portal.parent' AND tenant_id = 1);

INSERT INTO system_settings (key, value, description, tenant_id)
SELECT 'portal.alumni', 'true', 'Alumni portal (/api/alumni). Per-tenant kill switch.', 1
WHERE NOT EXISTS (SELECT 1 FROM system_settings WHERE key = 'portal.alumni' AND tenant_id = 1);

INSERT INTO system_settings (key, value, description, tenant_id)
SELECT 'visa.tracking', 'true', 'Visa tracking + counselor dashboard (/api/visa, /api/counselor). Per-tenant kill switch.', 1
WHERE NOT EXISTS (SELECT 1 FROM system_settings WHERE key = 'visa.tracking' AND tenant_id = 1);

COMMIT;
