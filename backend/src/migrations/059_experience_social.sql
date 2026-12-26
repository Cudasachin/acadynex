-- ============================================================================
-- 059_experience_social.sql — GAMIFICATION + COMMUNITY + MEMBERSHIPS + DOUBTS
-- (live doubt sessions) tables.
--
-- Forward-only, guarded (IF NOT EXISTS + BEGIN/COMMIT), order-independent:
-- plain INT refs with NO foreign keys, so this applies cleanly regardless of
-- which parallel roadmap slice has run. Tenancy is enforced by the routes /
-- socialService (middleware/scope.js tenantIdOf).
--
-- COMMUNITY does not fork chat: the chat-prune cron in server.js
-- (batch_chat_cleanup) reaps `batch_chat_messages`, so threads / reactions /
-- attachments EXTEND that same table with nullable columns. Pruning keeps
-- working untouched.
--
-- Flags (tenant_feature_flags via services/featureFlags.js, missing = ON):
--   learn.gamify       (/api/gamify)
--   learn.community    (/api/community + /api/doubt-sessions)
--   learn.memberships  (/api/memberships)
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS badges (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  icon TEXT,
  rule JSONB,
  UNIQUE(tenant_id, code)
);

CREATE TABLE IF NOT EXISTS user_badges (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL,
  badge_id INTEGER NOT NULL,
  awarded_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(user_id, badge_id)
);
CREATE INDEX IF NOT EXISTS idx_user_badges_user ON user_badges(user_id);
CREATE INDEX IF NOT EXISTS idx_user_badges_badge ON user_badges(badge_id);

CREATE TABLE IF NOT EXISTS points_ledger (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  user_id INTEGER NOT NULL,
  points INTEGER NOT NULL,
  reason TEXT,
  at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_points_ledger_user ON points_ledger(tenant_id, user_id);

CREATE TABLE IF NOT EXISTS streaks (
  user_id INTEGER,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  kind TEXT NOT NULL,
  count INTEGER DEFAULT 0,
  last_at DATE,
  PRIMARY KEY(user_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_streaks_tenant_kind ON streaks(tenant_id, kind);

CREATE TABLE IF NOT EXISTS membership_tiers (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  name TEXT NOT NULL,
  rank INTEGER NOT NULL,
  perks JSONB
);

CREATE TABLE IF NOT EXISTS member_tiers (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  user_id INTEGER NOT NULL,
  tier_id INTEGER NOT NULL,
  since TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(tenant_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_member_tiers_tier ON member_tiers(tier_id);

CREATE TABLE IF NOT EXISTS doubt_sessions (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  batch_id INTEGER,
  teacher_id INTEGER,
  topic TEXT,
  starts_at TIMESTAMPTZ,
  recording_url TEXT,
  auto_record BOOLEAN DEFAULT true
);
CREATE INDEX IF NOT EXISTS idx_doubt_sessions_batch ON doubt_sessions(tenant_id, batch_id);

-- EXTEND the pruned chat table (see header): threads + reactions + attachments.
ALTER TABLE batch_chat_messages ADD COLUMN IF NOT EXISTS thread_id INTEGER;
ALTER TABLE batch_chat_messages ADD COLUMN IF NOT EXISTS reactions JSONB;
ALTER TABLE batch_chat_messages ADD COLUMN IF NOT EXISTS attachments JSONB;
CREATE INDEX IF NOT EXISTS idx_batch_chat_messages_thread ON batch_chat_messages(thread_id);

COMMIT;
