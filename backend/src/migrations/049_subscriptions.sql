-- ============================================================================
-- 049_subscriptions.sql — SUBSCRIPTIONS slice (platform roadmap)
--
-- Plans + subscriptions + webhook inbox. Forward-only, fully guarded, safe to
-- re-run. 048 already creates these tables on fresh installs; every statement
-- here is IF NOT EXISTS / ADD COLUMN IF NOT EXISTS so this file only fills
-- gaps (e.g. a DB that skipped 048) and never conflicts with it.
--
-- Flag: billing.subscriptions (tenant_feature_flags, kill-switch semantics).
-- Money: integer MINOR units + ISO-4217 code. Time: UTC (TIMESTAMPTZ).
-- ============================================================================

BEGIN;

-- ── 1. Subscription plans ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS subscription_plans (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  name TEXT NOT NULL,
  amount_minor BIGINT NOT NULL CHECK (amount_minor >= 0),
  currency CHAR(3) NOT NULL DEFAULT 'INR',
  billing_cycle TEXT NOT NULL DEFAULT 'monthly',
  features JSONB,
  razorpay_plan_id TEXT,
  active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS amount_minor BIGINT;
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS currency CHAR(3) DEFAULT 'INR';
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS billing_cycle TEXT DEFAULT 'monthly';
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS features JSONB;
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS razorpay_plan_id TEXT;
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS active BOOLEAN DEFAULT true;
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
CREATE INDEX IF NOT EXISTS idx_sub_plans_tenant_049 ON subscription_plans(tenant_id, active);

-- ── 2. Subscriptions ────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS subscriptions (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  student_id INTEGER NOT NULL,
  plan_id INTEGER,
  status TEXT NOT NULL DEFAULT 'trial',
  current_period_start TIMESTAMPTZ,
  current_period_end TIMESTAMPTZ,
  razorpay_subscription_id TEXT,
  auto_renew BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS student_id INTEGER;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS plan_id INTEGER;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'trial';
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS current_period_start TIMESTAMPTZ;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS current_period_end TIMESTAMPTZ;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS razorpay_subscription_id TEXT;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS auto_renew BOOLEAN DEFAULT true;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS paused_at TIMESTAMPTZ;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS dunning_attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS last_dunning_at TIMESTAMPTZ;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ DEFAULT NOW();
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
CREATE INDEX IF NOT EXISTS idx_subscriptions_tenant_049 ON subscriptions(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_subscriptions_student_049 ON subscriptions(tenant_id, student_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_subscriptions_rzp_049 ON subscriptions(razorpay_subscription_id)
  WHERE razorpay_subscription_id IS NOT NULL;

-- ── 3. Webhook inbox (idempotency + replay guard) ───────────────────────────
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
);
ALTER TABLE webhook_inbox ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE webhook_inbox ADD COLUMN IF NOT EXISTS provider TEXT DEFAULT 'razorpay';
ALTER TABLE webhook_inbox ADD COLUMN IF NOT EXISTS event_id TEXT;
ALTER TABLE webhook_inbox ADD COLUMN IF NOT EXISTS event_type TEXT;
ALTER TABLE webhook_inbox ADD COLUMN IF NOT EXISTS payload JSONB;
ALTER TABLE webhook_inbox ADD COLUMN IF NOT EXISTS received_at TIMESTAMPTZ DEFAULT NOW();
ALTER TABLE webhook_inbox ADD COLUMN IF NOT EXISTS processed_at TIMESTAMPTZ;
ALTER TABLE webhook_inbox ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pending';
CREATE INDEX IF NOT EXISTS idx_webhook_inbox_status_049 ON webhook_inbox(status, received_at);

-- ── 4. Seed flag for tenant 1 (explicit row wins; missing row reads enabled) ─
CREATE TABLE IF NOT EXISTS tenant_feature_flags (
  tenant_id INTEGER NOT NULL DEFAULT 1,
  key TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, key)
);
INSERT INTO tenant_feature_flags (tenant_id, key, enabled)
VALUES (1, 'billing.subscriptions', true)
ON CONFLICT (tenant_id, key) DO NOTHING;

COMMIT;
