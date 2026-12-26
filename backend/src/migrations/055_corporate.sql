-- ============================================================================
-- 055_corporate.sql — CORPORATE + BRANCH + PAYROLL tables (platform roadmap)
--
-- Forward-only, fully guarded, safe to re-run. Money: integer MINOR units +
-- ISO-4217 code. Time: UTC (TIMESTAMPTZ). Flags: corp.portal, branch.multi
-- (kill-switch, missing row = enabled).
--
-- NOTE: branches + branch_transfers already exist (004_enterprise_features).
-- This migration only ALTERs them — legacy columns (code VARCHAR UNIQUE,
-- is_active, transferred_by/reason/transferred_at) are preserved, never
-- recreated or dropped.
-- ============================================================================

BEGIN;

-- ── 1. branches: tenancy + ops columns (ALTER only) ──────────────────────────
ALTER TABLE branches ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE branches ADD COLUMN IF NOT EXISTS code TEXT;
ALTER TABLE branches ADD COLUMN IF NOT EXISTS address TEXT;
ALTER TABLE branches ADD COLUMN IF NOT EXISTS timezone TEXT DEFAULT 'Asia/Kolkata';
ALTER TABLE branches ADD COLUMN IF NOT EXISTS manager_id INTEGER;
ALTER TABLE branches ADD COLUMN IF NOT EXISTS active BOOLEAN DEFAULT true;
-- code is NOT NULL UNIQUE since 004, so this is a no-op there; it only fires
-- where code arrived nullable.
UPDATE branches SET code = 'BR-' || id WHERE code IS NULL;
-- New `active` starts true for every row; inherit the legacy switch where set.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'branches' AND column_name = 'is_active') THEN
    UPDATE branches SET active = COALESCE(is_active, true) WHERE active IS DISTINCT FROM COALESCE(is_active, true);
  END IF;
END $$;
-- (tenant_id, code) scope, guarded: code's global UNIQUE (004) already implies
-- it, so this documents the tenant scope without ever failing.
CREATE UNIQUE INDEX IF NOT EXISTS uq_branches_tenant_code_055 ON branches(tenant_id, code);
CREATE INDEX IF NOT EXISTS idx_branches_tenant_active_055 ON branches(tenant_id, active);

-- ── 2. branch_transfers: approval flow columns (ALTER only) ──────────────────
CREATE TABLE IF NOT EXISTS branch_transfers (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  student_id INTEGER NOT NULL,
  from_branch_id INTEGER,
  to_branch_id INTEGER NOT NULL,
  status TEXT DEFAULT 'pending',
  decided_by INTEGER,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE branch_transfers ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE branch_transfers ADD COLUMN IF NOT EXISTS student_id INTEGER;
ALTER TABLE branch_transfers ADD COLUMN IF NOT EXISTS from_branch_id INTEGER;
ALTER TABLE branch_transfers ADD COLUMN IF NOT EXISTS to_branch_id INTEGER;
ALTER TABLE branch_transfers ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pending';
ALTER TABLE branch_transfers ADD COLUMN IF NOT EXISTS decided_by INTEGER;
ALTER TABLE branch_transfers ADD COLUMN IF NOT EXISTS decided_at TIMESTAMPTZ;
ALTER TABLE branch_transfers ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
-- Legacy 004 columns, guarded (no-op on normal installs).
ALTER TABLE branch_transfers ADD COLUMN IF NOT EXISTS transferred_by INTEGER;
ALTER TABLE branch_transfers ADD COLUMN IF NOT EXISTS reason TEXT;
ALTER TABLE branch_transfers ADD COLUMN IF NOT EXISTS transferred_at TIMESTAMPTZ;
-- Legacy rows represent completed moves: mark them approved, keep the trail.
UPDATE branch_transfers
   SET status = 'approved', decided_by = transferred_by, decided_at = transferred_at
 WHERE transferred_at IS NOT NULL AND status = 'pending';
CREATE INDEX IF NOT EXISTS idx_branch_transfers_tenant_status_055 ON branch_transfers(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_branch_transfers_to_055 ON branch_transfers(tenant_id, to_branch_id);

-- ── 3. corporate_clients ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS corporate_clients (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  company_name TEXT NOT NULL,
  contact_person TEXT,
  email TEXT,
  phone TEXT,
  billing_address TEXT,
  gstin TEXT,
  contract_value_minor BIGINT,
  contract_start DATE,
  contract_end DATE,
  status TEXT DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE corporate_clients ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE corporate_clients ADD COLUMN IF NOT EXISTS company_name TEXT;
ALTER TABLE corporate_clients ADD COLUMN IF NOT EXISTS contact_person TEXT;
ALTER TABLE corporate_clients ADD COLUMN IF NOT EXISTS email TEXT;
ALTER TABLE corporate_clients ADD COLUMN IF NOT EXISTS phone TEXT;
ALTER TABLE corporate_clients ADD COLUMN IF NOT EXISTS billing_address TEXT;
ALTER TABLE corporate_clients ADD COLUMN IF NOT EXISTS gstin TEXT;
ALTER TABLE corporate_clients ADD COLUMN IF NOT EXISTS contract_value_minor BIGINT;
ALTER TABLE corporate_clients ADD COLUMN IF NOT EXISTS contract_start DATE;
ALTER TABLE corporate_clients ADD COLUMN IF NOT EXISTS contract_end DATE;
ALTER TABLE corporate_clients ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active';
ALTER TABLE corporate_clients ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE corporate_clients ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE INDEX IF NOT EXISTS idx_corp_clients_tenant_status_055 ON corporate_clients(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_corp_clients_tenant_name_055 ON corporate_clients(tenant_id, company_name);

-- ── 4. corporate_enrollments (tenant-scoped directly, no parent join needed) ──
CREATE TABLE IF NOT EXISTS corporate_enrollments (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  corporate_client_id INTEGER NOT NULL,
  employee_id INTEGER NOT NULL,
  course_id INTEGER,
  batch_id INTEGER,
  enrolled_by INTEGER,
  progress_pct NUMERIC(5,2) DEFAULT 0,
  completion_date TIMESTAMPTZ,
  certificate_issued BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(corporate_client_id, employee_id, course_id)
);
ALTER TABLE corporate_enrollments ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE corporate_enrollments ADD COLUMN IF NOT EXISTS corporate_client_id INTEGER;
ALTER TABLE corporate_enrollments ADD COLUMN IF NOT EXISTS employee_id INTEGER;
ALTER TABLE corporate_enrollments ADD COLUMN IF NOT EXISTS course_id INTEGER;
ALTER TABLE corporate_enrollments ADD COLUMN IF NOT EXISTS batch_id INTEGER;
ALTER TABLE corporate_enrollments ADD COLUMN IF NOT EXISTS enrolled_by INTEGER;
ALTER TABLE corporate_enrollments ADD COLUMN IF NOT EXISTS progress_pct NUMERIC(5,2) DEFAULT 0;
ALTER TABLE corporate_enrollments ADD COLUMN IF NOT EXISTS completion_date TIMESTAMPTZ;
ALTER TABLE corporate_enrollments ADD COLUMN IF NOT EXISTS certificate_issued BOOLEAN DEFAULT false;
ALTER TABLE corporate_enrollments ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE UNIQUE INDEX IF NOT EXISTS uq_corp_enroll_055 ON corporate_enrollments(corporate_client_id, employee_id, course_id);
CREATE INDEX IF NOT EXISTS idx_corp_enroll_tenant_client_055 ON corporate_enrollments(tenant_id, corporate_client_id);
CREATE INDEX IF NOT EXISTS idx_corp_enroll_employee_055 ON corporate_enrollments(tenant_id, employee_id);

-- ── 5. payroll_rules + payroll_runs (per-class/per-hour price cards + drafts) ─
-- NOTE: facultyPayroll.js (timesheets/vouchers from class_participants) is the
-- timesheet source of truth; these tables are the simple class-count price
-- cards + draft runs for institutes that pay per class. The two never share a
-- table, so neither slice can corrupt the other.
CREATE TABLE IF NOT EXISTS payroll_rules (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  teacher_id INTEGER,
  per_class_minor BIGINT NOT NULL DEFAULT 0,
  per_hour_minor BIGINT,
  effective_from DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE payroll_rules ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE payroll_rules ADD COLUMN IF NOT EXISTS teacher_id INTEGER;
ALTER TABLE payroll_rules ADD COLUMN IF NOT EXISTS per_class_minor BIGINT;
ALTER TABLE payroll_rules ADD COLUMN IF NOT EXISTS per_hour_minor BIGINT;
ALTER TABLE payroll_rules ADD COLUMN IF NOT EXISTS effective_from DATE;
ALTER TABLE payroll_rules ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE INDEX IF NOT EXISTS idx_payroll_rules_tenant_teacher_055 ON payroll_rules(tenant_id, teacher_id);

CREATE TABLE IF NOT EXISTS payroll_runs (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  status TEXT DEFAULT 'draft',
  lines JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS period_start DATE;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS period_end DATE;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'draft';
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS lines JSONB;
ALTER TABLE payroll_runs ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE INDEX IF NOT EXISTS idx_payroll_runs_tenant_period_055 ON payroll_runs(tenant_id, period_start, period_end);

-- ── 6. Kill-switch rows (absent = enabled; these rows document the keys) ─────
CREATE TABLE IF NOT EXISTS tenant_feature_flags (
  tenant_id INTEGER NOT NULL DEFAULT 1,
  key TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(tenant_id, key)
);
INSERT INTO tenant_feature_flags (tenant_id, key, enabled)
VALUES (1, 'corp.portal', true), (1, 'branch.multi', true)
ON CONFLICT (tenant_id, key) DO NOTHING;

COMMIT;
