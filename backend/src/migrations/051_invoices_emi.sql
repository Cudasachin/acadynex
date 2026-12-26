-- ============================================================================
-- 051_invoices_emi.sql — INVOICES + EMI tables (platform roadmap)
--
-- Forward-only, fully guarded, safe to re-run. Money: integer MINOR units +
-- ISO-4217 code. Time: UTC (TIMESTAMPTZ). Flag: billing.emi (kill-switch).
-- ============================================================================

BEGIN;

-- ── 1. GST invoices (credit notes are rows with status='credit_note') ─────────
CREATE TABLE IF NOT EXISTS invoices (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  invoice_no TEXT NOT NULL,
  student_id INTEGER,
  corporate_client_id INTEGER,
  lines JSONB,
  subtotal_minor BIGINT NOT NULL DEFAULT 0,
  tax_minor BIGINT NOT NULL DEFAULT 0,
  total_minor BIGINT NOT NULL DEFAULT 0,
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  gstin TEXT,
  status TEXT NOT NULL DEFAULT 'issued',
  meta JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, invoice_no)
);
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS invoice_no TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS student_id INTEGER;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS corporate_client_id INTEGER;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS lines JSONB;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS subtotal_minor BIGINT NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS tax_minor BIGINT NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS total_minor BIGINT NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS currency CHAR(3) NOT NULL DEFAULT 'INR';
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS gstin TEXT;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'issued';
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS meta JSONB;
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE invoices ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE UNIQUE INDEX IF NOT EXISTS uq_invoices_tenant_no_051 ON invoices(tenant_id, invoice_no);
CREATE INDEX IF NOT EXISTS idx_invoices_tenant_status_051 ON invoices(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_invoices_student_051 ON invoices(tenant_id, student_id);

-- ── 2. EMI plans ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS emi_plans (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  student_id INTEGER NOT NULL,
  total_minor BIGINT NOT NULL,
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  num_installments INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  razorpay_subscription_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE emi_plans ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE emi_plans ADD COLUMN IF NOT EXISTS student_id INTEGER;
ALTER TABLE emi_plans ADD COLUMN IF NOT EXISTS total_minor BIGINT;
ALTER TABLE emi_plans ADD COLUMN IF NOT EXISTS currency CHAR(3) NOT NULL DEFAULT 'INR';
ALTER TABLE emi_plans ADD COLUMN IF NOT EXISTS num_installments INTEGER;
ALTER TABLE emi_plans ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE emi_plans ADD COLUMN IF NOT EXISTS razorpay_subscription_id TEXT;
ALTER TABLE emi_plans ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE emi_plans ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE INDEX IF NOT EXISTS idx_emi_plans_tenant_051 ON emi_plans(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_emi_plans_student_051 ON emi_plans(tenant_id, student_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_emi_plans_rzp_051 ON emi_plans(razorpay_subscription_id)
  WHERE razorpay_subscription_id IS NOT NULL;

-- ── 3. EMI installments (amounts sum EXACTLY to the plan total) ──────────────
CREATE TABLE IF NOT EXISTS emi_installments (
  id SERIAL PRIMARY KEY,
  plan_id INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  due_at TIMESTAMPTZ NOT NULL,
  amount_minor BIGINT NOT NULL,
  status TEXT NOT NULL DEFAULT 'due',
  paid_at TIMESTAMPTZ,
  UNIQUE (plan_id, seq)
);
ALTER TABLE emi_installments ADD COLUMN IF NOT EXISTS plan_id INTEGER;
ALTER TABLE emi_installments ADD COLUMN IF NOT EXISTS seq INTEGER;
ALTER TABLE emi_installments ADD COLUMN IF NOT EXISTS due_at TIMESTAMPTZ;
ALTER TABLE emi_installments ADD COLUMN IF NOT EXISTS amount_minor BIGINT;
ALTER TABLE emi_installments ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'due';
ALTER TABLE emi_installments ADD COLUMN IF NOT EXISTS paid_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS uq_emi_inst_plan_seq_051 ON emi_installments(plan_id, seq);
CREATE INDEX IF NOT EXISTS idx_emi_inst_due_051 ON emi_installments(status, due_at);

-- ── 4. Seed the EMI flag for tenant 1 (missing row reads as enabled) ─────────
CREATE TABLE IF NOT EXISTS tenant_feature_flags (
  tenant_id INTEGER NOT NULL DEFAULT 1,
  key TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, key)
);
INSERT INTO tenant_feature_flags (tenant_id, key, enabled)
VALUES (1, 'billing.emi', true)
ON CONFLICT (tenant_id, key) DO NOTHING;

COMMIT;
