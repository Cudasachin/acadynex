-- ============================================================================
-- 058_crm_core.sql — CRM CORE tables (advanced pipeline; demo_requests untouched).
--
-- `demo_requests` (025) stays the admissions enquiry funnel. These tables are the
-- general sales pipeline: scored leads, owner assignment, follow-ups, activity
-- history, chatbot qualification sessions and ad-click attribution (gclid/fbclid
-- + offline-conversion export). No FK into demo_requests on purpose — the two
-- flows must not collide; a lead may reference a demo via meta.demo_request_id.
-- Forward-only, guarded, UTC (TIMESTAMPTZ + NOW()).
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS leads (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  name TEXT,
  phone TEXT,
  email TEXT,
  source TEXT,
  gclid TEXT,
  fbclid TEXT,
  utm JSONB,
  score INTEGER NOT NULL DEFAULT 0,
  stage TEXT NOT NULL DEFAULT 'new',
  counsellor_id INTEGER,
  next_followup_at TIMESTAMPTZ,
  meta JSONB,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS lead_activities (
  id SERIAL PRIMARY KEY,
  lead_id INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  actor_id INTEGER,
  kind TEXT NOT NULL,
  note TEXT,
  at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS lead_score_rules (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  event TEXT NOT NULL,
  points INTEGER NOT NULL,
  UNIQUE (tenant_id, event)
);

CREATE TABLE IF NOT EXISTS chatbot_sessions (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  lead_id INTEGER REFERENCES leads(id) ON DELETE SET NULL,
  channel TEXT,
  state JSONB,
  qualified BOOLEAN,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- "My pipeline" + "leads I owe a call to" lookups.
CREATE INDEX IF NOT EXISTS idx_leads_tenant_stage ON leads (tenant_id, stage);
CREATE INDEX IF NOT EXISTS idx_leads_counsellor ON leads (tenant_id, counsellor_id)
  WHERE counsellor_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_leads_followup ON leads (tenant_id, next_followup_at)
  WHERE next_followup_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_lead_activities_lead ON lead_activities (lead_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_chatbot_sessions_lead ON chatbot_sessions (tenant_id, lead_id)
  WHERE lead_id IS NOT NULL;

-- Default scoring playbook per tenant is seeded lazily by the service on first
-- use (multi-tenant installs must not share tenant 1's rows), but a fresh
-- single-tenant box gets working defaults here.
INSERT INTO lead_score_rules (tenant_id, event, points)
VALUES
  (1, 'page_visit', 1),
  (1, 'chat_started', 3),
  (1, 'call_connected', 5),
  (1, 'demo_requested', 10),
  (1, 'chatbot_qualified', 15),
  (1, 'no_response', -2),
  (1, 'enrolled', 50)
ON CONFLICT (tenant_id, event) DO NOTHING;

COMMIT;
