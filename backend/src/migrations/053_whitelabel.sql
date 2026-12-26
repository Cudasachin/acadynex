-- ============================================================================
-- 053_whitelabel.sql — WHITE-LABEL + custom-domain tables (backend only)
--
-- Forward-only, fully guarded, safe to re-run. Time: UTC (TIMESTAMPTZ).
-- Flags: brand.whitelabel | i18n.ui (kill-switch, missing row = enabled).
-- Tables: tenant_customizations | domain_verifications
--
-- tenant_customizations is keyed by tenant_id (one row per institute) and holds
-- the brand tokens, logo/favicon URLs, custom CSS, landing content and the
-- email theme that overrides email/templates/_layout.js COLOR defaults.
-- domain_verifications tracks the TXT-token handshake per custom domain.
-- ============================================================================

BEGIN;

-- ── 1. Per-tenant brand customizations (one row per tenant) ───────────────────
CREATE TABLE IF NOT EXISTS tenant_customizations (
  tenant_id INTEGER PRIMARY KEY,
  tokens JSONB,
  logo_url TEXT,
  favicon_url TEXT,
  custom_domain TEXT UNIQUE,
  custom_domain_status TEXT DEFAULT 'none',
  custom_css TEXT,
  landing JSONB,
  email_theme JSONB,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE tenant_customizations ADD COLUMN IF NOT EXISTS tokens JSONB;
ALTER TABLE tenant_customizations ADD COLUMN IF NOT EXISTS logo_url TEXT;
ALTER TABLE tenant_customizations ADD COLUMN IF NOT EXISTS favicon_url TEXT;
ALTER TABLE tenant_customizations ADD COLUMN IF NOT EXISTS custom_domain TEXT;
ALTER TABLE tenant_customizations ADD COLUMN IF NOT EXISTS custom_domain_status TEXT DEFAULT 'none';
ALTER TABLE tenant_customizations ADD COLUMN IF NOT EXISTS custom_css TEXT;
ALTER TABLE tenant_customizations ADD COLUMN IF NOT EXISTS landing JSONB;
ALTER TABLE tenant_customizations ADD COLUMN IF NOT EXISTS email_theme JSONB;
ALTER TABLE tenant_customizations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'tenant_customizations_custom_domain_key'
  ) THEN
    BEGIN
      ALTER TABLE tenant_customizations ADD CONSTRAINT tenant_customizations_custom_domain_key UNIQUE (custom_domain);
    EXCEPTION WHEN duplicate_object THEN
      NULL;
    END;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_tenant_custom_domain_status ON tenant_customizations(custom_domain_status);

-- ── 2. Custom-domain ownership verifications ──────────────────────────────────
CREATE TABLE IF NOT EXISTS domain_verifications (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  domain TEXT NOT NULL,
  token TEXT NOT NULL,
  status TEXT DEFAULT 'pending',
  verified_at TIMESTAMPTZ,
  UNIQUE (tenant_id, domain)
);
ALTER TABLE domain_verifications ADD COLUMN IF NOT EXISTS tenant_id INTEGER NOT NULL DEFAULT 1;
ALTER TABLE domain_verifications ADD COLUMN IF NOT EXISTS domain TEXT;
ALTER TABLE domain_verifications ADD COLUMN IF NOT EXISTS token TEXT;
ALTER TABLE domain_verifications ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'pending';
ALTER TABLE domain_verifications ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_domain_verifications_tenant ON domain_verifications(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_domain_verifications_domain ON domain_verifications(domain);

-- ── 3. Kill-switch rows (absent = enabled; these document the keys) ───────────
INSERT INTO tenant_feature_flags (tenant_id, key, enabled)
VALUES (1, 'brand.whitelabel', true)
ON CONFLICT (tenant_id, key) DO NOTHING;
INSERT INTO tenant_feature_flags (tenant_id, key, enabled)
VALUES (1, 'i18n.ui', true)
ON CONFLICT (tenant_id, key) DO NOTHING;

COMMIT;
