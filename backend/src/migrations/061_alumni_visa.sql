-- ============================================================================
-- 061_alumni_visa.sql — ALUMNI + VISA + COUNSELOR slice tables.
--
-- Forward-only, guarded (IF NOT EXISTS + BEGIN/COMMIT), order-independent:
-- plain INT refs with NO foreign keys, so this applies cleanly regardless of
-- which parallel roadmap slice has run. Tenancy is enforced by the routes
-- (middleware/scope.js tenantIdOf); child tables (milestones/documents) scope
-- through their parent visa_cases row.
--
-- NOTE: 050_portals.sql already creates these tables with a richer shape
-- (FKs, CHECKs, tenant_id on children). On a full migrate this file is a
-- no-op by design; it exists so the alumni/visa/counselor routes have their
-- storage contract even on a DB that skipped 050.
--
-- Flags (tenant_feature_flags via services/featureFlags.js, missing = ON):
--   portal.alumni  (/api/alumni)
--   visa.tracking  (/api/visa, /api/counselor)
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS alumni_profiles (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  user_id INTEGER NOT NULL UNIQUE,
  graduation_year INTEGER,
  headline TEXT,
  is_mentor BOOLEAN DEFAULT false
);

CREATE TABLE IF NOT EXISTS job_posts (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  posted_by INTEGER,
  title TEXT NOT NULL,
  description TEXT,
  closes_at TIMESTAMPTZ,
  active BOOLEAN DEFAULT true
);

CREATE TABLE IF NOT EXISTS mentorship_requests (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  mentee_id INTEGER,
  mentor_id INTEGER,
  status TEXT DEFAULT 'pending'
);

CREATE TABLE IF NOT EXISTS visa_cases (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  student_id INTEGER NOT NULL,
  counselor_id INTEGER,
  country TEXT,
  visa_type TEXT,
  status TEXT DEFAULT 'open'
);

CREATE TABLE IF NOT EXISTS visa_milestones (
  id SERIAL PRIMARY KEY,
  case_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  due_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  sort INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS visa_documents (
  id SERIAL PRIMARY KEY,
  case_id INTEGER NOT NULL,
  milestone_id INTEGER,
  file_path TEXT,
  status TEXT DEFAULT 'pending',
  verified_by INTEGER,
  verified_at TIMESTAMPTZ
);

-- Align with the 050 shape when 061 runs first: children gain tenant_id so a
-- later 050 (IF NOT EXISTS no-op) never leaves a mixed schema.
ALTER TABLE visa_milestones ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE visa_documents ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_061_alumni_tenant ON alumni_profiles(tenant_id, is_mentor);
CREATE INDEX IF NOT EXISTS idx_061_jobs_active ON job_posts(tenant_id, active);
CREATE INDEX IF NOT EXISTS idx_061_mentor_mentee ON mentorship_requests(tenant_id, mentee_id, status);
CREATE INDEX IF NOT EXISTS idx_061_mentor_mentor ON mentorship_requests(tenant_id, mentor_id, status);
CREATE INDEX IF NOT EXISTS idx_061_visa_student ON visa_cases(tenant_id, student_id, status);
CREATE INDEX IF NOT EXISTS idx_061_visa_counselor ON visa_cases(tenant_id, counselor_id, status);
CREATE INDEX IF NOT EXISTS idx_061_milestones_case ON visa_milestones(case_id, sort, id);
CREATE INDEX IF NOT EXISTS idx_061_docs_case ON visa_documents(case_id, status);

COMMIT;
