-- ============================================================================
-- 064_push.sql — WEB-PUSH SUBSCRIPTIONS.
--
-- Forward-only, guarded (IF NOT EXISTS + BEGIN/COMMIT), order-independent:
-- plain INT refs with NO foreign keys. Tenancy is enforced by routes/push.js
-- + pushService via middleware/scope.js tenantIdOf.
--
-- Flag (tenant_feature_flags via services/featureFlags.js, missing = ON):
--   mobile.push
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  user_id INTEGER NOT NULL,
  endpoint TEXT NOT NULL,
  keys JSONB NOT NULL,
  platform TEXT DEFAULT 'web',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(user_id, endpoint)
);
CREATE INDEX IF NOT EXISTS idx_push_subs_user ON push_subscriptions(user_id, id);
CREATE INDEX IF NOT EXISTS idx_push_subs_tenant ON push_subscriptions(tenant_id, id);

COMMIT;
