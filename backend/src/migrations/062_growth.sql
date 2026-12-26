-- ============================================================================
-- 062_growth.sql — GROWTH slice tables (affiliates + bundles + D2C checkout glue).
--
-- Forward-only, guarded (IF NOT EXISTS + BEGIN/COMMIT), order-independent:
-- plain INT refs with NO foreign keys, so this applies cleanly regardless of
-- which parallel roadmap slice has run. Tenancy is enforced by the routes /
-- growthService (middleware/scope.js tenantIdOf); child tables (clicks,
-- conversions, payouts, bundle_courses) scope through their parent row.
--
-- Money: integer minor units (paise) + ISO-4217 currency on bundles.
-- Flag (tenant_feature_flags via services/featureFlags.js, missing = ON):
--   growth.affiliate  (/api/affiliates + /api/bundles)
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS affiliates (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  user_id INTEGER NOT NULL UNIQUE,
  code TEXT NOT NULL,
  commission_pct NUMERIC(5,2) NOT NULL DEFAULT 10,
  active BOOLEAN DEFAULT true,
  UNIQUE(tenant_id, code)
);

CREATE TABLE IF NOT EXISTS affiliate_clicks (
  id SERIAL PRIMARY KEY,
  affiliate_id INTEGER NOT NULL,
  clicked_at TIMESTAMPTZ DEFAULT NOW(),
  ip TEXT,
  converted BOOLEAN DEFAULT false
);
CREATE INDEX IF NOT EXISTS idx_affiliate_clicks_affiliate ON affiliate_clicks(affiliate_id);

CREATE TABLE IF NOT EXISTS affiliate_conversions (
  id SERIAL PRIMARY KEY,
  affiliate_id INTEGER NOT NULL,
  student_id INTEGER,
  order_ref TEXT,
  amount_minor BIGINT NOT NULL,
  commission_minor BIGINT NOT NULL,
  status TEXT DEFAULT 'pending',
  paid_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_affiliate_conversions_affiliate ON affiliate_conversions(affiliate_id);

CREATE TABLE IF NOT EXISTS affiliate_payouts (
  id SERIAL PRIMARY KEY,
  affiliate_id INTEGER NOT NULL,
  period_start DATE,
  period_end DATE,
  total_minor BIGINT NOT NULL,
  status TEXT DEFAULT 'pending'
);
CREATE INDEX IF NOT EXISTS idx_affiliate_payouts_affiliate ON affiliate_payouts(affiliate_id);

CREATE TABLE IF NOT EXISTS bundles (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  name TEXT NOT NULL,
  price_minor BIGINT NOT NULL,
  currency CHAR(3) DEFAULT 'INR',
  active BOOLEAN DEFAULT true
);

CREATE TABLE IF NOT EXISTS bundle_courses (
  bundle_id INTEGER NOT NULL,
  course_id INTEGER NOT NULL,
  sort INTEGER DEFAULT 0,
  PRIMARY KEY(bundle_id, course_id)
);
CREATE INDEX IF NOT EXISTS idx_bundle_courses_course ON bundle_courses(course_id);

COMMIT;
