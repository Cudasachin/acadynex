-- ============================================================================
-- 057_comms.sql — COMMS AUTOMATION slice: workflows, templates, outbox, events.
--
-- Tables:
--   communication_workflows — trigger + actions automation definitions
--   communication_templates — per-channel message templates with {{variables}}
--   notification_outbox     — scheduled/queued deliveries (idempotent)
--   comms_events            — open/click/delivery tracking hooks
--   comms_consents          — per-user per-channel opt-in
--
-- ORDER-INDEPENDENCE: no FKs (leads table lands via the parallel CRM slice;
-- the capture endpoint probes for it at runtime). Tenancy enforced by routes
-- via middleware/scope.js tenantIdOf().
--
-- Flag: comms.automation (tenant_feature_flags; missing row reads ENABLED).
-- Idempotent and additive: safe on every boot through the migration runner.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS communication_workflows (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  name TEXT NOT NULL,
  trigger_type TEXT NOT NULL,
  trigger_conditions JSONB,
  actions JSONB,
  active BOOLEAN DEFAULT true
);

CREATE TABLE IF NOT EXISTS communication_templates (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  name TEXT NOT NULL,
  channel TEXT NOT NULL,
  subject TEXT,
  content TEXT,
  variables JSONB,
  active BOOLEAN DEFAULT true
);

CREATE TABLE IF NOT EXISTS notification_outbox (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  channel TEXT NOT NULL,
  recipient TEXT NOT NULL,
  template TEXT,
  variables JSONB,
  scheduled_at TIMESTAMPTZ DEFAULT NOW(),
  sent_at TIMESTAMPTZ,
  status TEXT DEFAULT 'pending',
  idempotency_key TEXT UNIQUE
);

CREATE TABLE IF NOT EXISTS comms_events (
  id SERIAL PRIMARY KEY,
  outbox_id INT,
  event TEXT NOT NULL,
  at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS comms_consents (
  tenant_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  channel TEXT NOT NULL,
  opted_in BOOLEAN DEFAULT true,
  UNIQUE (tenant_id, user_id, channel)
);

CREATE INDEX IF NOT EXISTS idx_notification_outbox_due
  ON notification_outbox (status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_notification_outbox_tenant
  ON notification_outbox (tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_comms_events_outbox
  ON comms_events (outbox_id);
CREATE INDEX IF NOT EXISTS idx_comms_workflows_tenant
  ON communication_workflows (tenant_id, active);

COMMIT;
