-- ============================================================================
-- 048_billing_core.sql — BILLING slice (platform roadmap) — MERGED SUPERSET.
--
-- Merged from 048_billing_core.sql + 048_billing_platform.sql (duplicate NN_
-- prefix; the platform file is deleted). Guarded superset of both: every
-- statement is IF NOT EXISTS / ON CONFLICT DO NOTHING, so DBs that already
-- applied either or both files converge to the same schema on re-run.
--
-- Platform-wide billing modules behind per-tenant flags:
--   billing.multicurrency | billing.subscriptions | billing.emi
--
-- NON-DESTRUCTIVE, forward-only, fully guarded. Safe to re-run.
-- Reads confirmed: payments (000:262-284, DECIMAL amounts, no currency col),
-- users (000:50-77, SERIAL int PK), audit_logs (000:710-721, legacy shape),
-- system_settings (000:727 + 011 per-tenant key), tenants (011).
-- ============================================================================

BEGIN;

-- ── 1. Per-tenant feature flags (SHARED CONTRACT — other slices import
--       backend/src/services/featureFlags.js which reads this table) ──────────
CREATE TABLE IF NOT EXISTS tenant_feature_flags (
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE DEFAULT 1,
  key TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, key)
);
CREATE INDEX IF NOT EXISTS idx_feature_flags_tenant ON tenant_feature_flags(tenant_id);

-- ── 2. audit_logs — table already exists (000) with a legacy shape, so this
--       CREATE is a no-op on real installs; the new columns below are what the
--       billing auditLog() writer uses, with a legacy fallback. ───────────────
CREATE TABLE IF NOT EXISTS audit_logs (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  actor_id INTEGER,
  action TEXT NOT NULL,
  entity TEXT,
  entity_id INTEGER,
  meta JSONB,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS actor_id INTEGER;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS entity TEXT;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS meta JSONB;
CREATE INDEX IF NOT EXISTS idx_audit_logs_tenant ON audit_logs(tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_entity ON audit_logs(entity, entity_id);

-- ── 3. FX rates (live cache; base INR) ───────────────────────────────────────
CREATE TABLE IF NOT EXISTS fx_rates (
  currency CHAR(3) PRIMARY KEY,
  rate_to_inr NUMERIC(18,6) NOT NULL,
  fetched_at TIMESTAMPTZ DEFAULT NOW()
);
-- INR is the base: 1 INR = 1 INR, always present so the fallback never 500s.
INSERT INTO fx_rates (currency, rate_to_inr) VALUES ('INR', 1)
ON CONFLICT (currency) DO NOTHING;

-- ── 4. Subscription plans ────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS subscription_plans (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  name TEXT NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  billing_cycle TEXT NOT NULL DEFAULT 'monthly'
    CHECK (billing_cycle IN ('weekly','monthly','quarterly','half_yearly','yearly')),
  features JSONB,
  razorpay_plan_id TEXT,
  active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sub_plans_tenant ON subscription_plans(tenant_id, active);

-- ── 5. Subscriptions ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS subscriptions (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  plan_id INTEGER REFERENCES subscription_plans(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'trial'
    CHECK (status IN ('trial','active','past_due','paused','cancelled','expired','halted')),
  current_period_start TIMESTAMPTZ,
  current_period_end TIMESTAMPTZ,
  razorpay_subscription_id TEXT,
  auto_renew BOOLEAN DEFAULT true,
  paused_at TIMESTAMPTZ,
  cancelled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_subscriptions_tenant ON subscriptions(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_subscriptions_student ON subscriptions(tenant_id, student_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_subscriptions_rzp ON subscriptions(razorpay_subscription_id)
  WHERE razorpay_subscription_id IS NOT NULL;

-- ── 6. Webhook inbox (idempotency + replay protection) ───────────────────────
CREATE TABLE IF NOT EXISTS webhook_inbox (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  provider TEXT NOT NULL DEFAULT 'razorpay',
  event_id TEXT UNIQUE NOT NULL,
  event_type TEXT,
  payload JSONB,
  received_at TIMESTAMPTZ DEFAULT NOW(),
  processed_at TIMESTAMPTZ,
  status TEXT DEFAULT 'pending'
    CHECK (status IN ('pending','processed','failed','ignored'))
);
CREATE INDEX IF NOT EXISTS idx_webhook_inbox_status ON webhook_inbox(status, received_at);

-- ── 7. Invoices (GST-compliant) ──────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS invoices (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  invoice_no TEXT NOT NULL,
  student_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  corporate_client_id INTEGER,
  lines JSONB NOT NULL DEFAULT '[]'::jsonb,
  subtotal_minor BIGINT NOT NULL DEFAULT 0,
  tax_minor BIGINT NOT NULL DEFAULT 0,
  total_minor BIGINT NOT NULL DEFAULT 0,
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  gstin TEXT,
  status TEXT NOT NULL DEFAULT 'issued'
    CHECK (status IN ('draft','issued','paid','partially_paid','cancelled','credited')),
  meta JSONB,
  issued_at TIMESTAMPTZ DEFAULT NOW(),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (tenant_id, invoice_no)
);
CREATE INDEX IF NOT EXISTS idx_invoices_tenant ON invoices(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_invoices_student ON invoices(tenant_id, student_id);

-- Per-tenant, per-financial-year invoice sequence (GST: sequential, no gaps
-- per series). FY is 'YYYY-YY', e.g. '2026-27' for Apr 2026–Mar 2027.
CREATE TABLE IF NOT EXISTS invoice_counters (
  tenant_id INTEGER NOT NULL DEFAULT 1,
  fy TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, fy)
);

-- ── 8. EMI plans + installments ──────────────────────────────────────────────
-- (fee_installments from 006 is the legacy batch-fee schedule; these tables
-- are the platform EMI engine: any principal, any cadence, reminders via the
-- comms slice queue with a console fallback.)
CREATE TABLE IF NOT EXISTS emi_plans (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invoice_id INTEGER REFERENCES invoices(id) ON DELETE SET NULL,
  principal_minor BIGINT NOT NULL CHECK (principal_minor > 0),
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  installment_count INTEGER NOT NULL CHECK (installment_count > 0),
  frequency TEXT NOT NULL DEFAULT 'monthly'
    CHECK (frequency IN ('weekly','fortnightly','monthly','quarterly')),
  starts_on DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active','completed','cancelled','defaulted')),
  meta JSONB,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_emi_plans_tenant ON emi_plans(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_emi_plans_student ON emi_plans(tenant_id, student_id);

CREATE TABLE IF NOT EXISTS emi_installments (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  emi_plan_id INTEGER NOT NULL REFERENCES emi_plans(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  due_date DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','paid','overdue','waived')),
  paid_at TIMESTAMPTZ,
  payment_id INTEGER REFERENCES payments(id) ON DELETE SET NULL,
  reminder_sent_at TIMESTAMPTZ,
  UNIQUE (emi_plan_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_emi_inst_due ON emi_installments(tenant_id, status, due_date);
CREATE INDEX IF NOT EXISTS idx_emi_inst_plan ON emi_installments(emi_plan_id);

-- ── 9. payments: currency + FX lock columns (guarded, non-destructive) ───────
-- 000 defines payments with DECIMAL amounts and no currency. Money going
-- forward is integer minor units + ISO-4217 code; the DECIMAL columns stay
-- untouched for backward compatibility. Union of both 048 files' columns:
-- core file's fx_rate + base_amount_minor plus platform file's charged_* set.
ALTER TABLE payments ADD COLUMN IF NOT EXISTS currency CHAR(3) DEFAULT 'INR';
ALTER TABLE payments ADD COLUMN IF NOT EXISTS charged_currency CHAR(3);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS charged_amount_minor BIGINT;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS fx_rate_to_inr NUMERIC(18,6);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS fx_locked_at TIMESTAMPTZ;
ALTER TABLE payments ADD COLUMN IF NOT EXISTS fx_rate NUMERIC(18,6);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS base_amount_minor BIGINT;

-- ── 10. Seed flags for tenant 1 (kill-switch semantics: an explicit row wins;
--        a missing row reads as enabled — see featureFlags.js) ───────────────
INSERT INTO tenant_feature_flags (tenant_id, key, enabled) VALUES
  (1, 'billing.multicurrency', true),
  (1, 'billing.subscriptions', true),
  (1, 'billing.emi', true)
ON CONFLICT (tenant_id, key) DO NOTHING;

COMMIT;
