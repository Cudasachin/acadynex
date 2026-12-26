-- ============================================================================
-- 060_migrate_certs.sql — MIGRATION-TOOLS + NCRF + CERT-SEALS + DRM tables.
--
-- Forward-only, guarded (IF NOT EXISTS + BEGIN/COMMIT), order-independent:
-- plain INT refs with NO foreign keys. Tenancy enforced by routes/services
-- (middleware/scope.js tenantIdOf).
--
-- Extends, does NOT fork:
--   certificates verify flow stays in services/features/certificates.js
--   (routes/certificates.js GET /verify/:code); this slice only ADDS
--   certificate_verifications logging + tenant_seals rendering data.
--   Watermark stays in frontend/src/components/DynamicWatermark.jsx.
--   Blockchain explicitly NOT built — signed-QR/code verify is the control.
--
-- Flags (tenant_feature_flags via services/featureFlags.js, missing = ON):
--   tools.importers  (/api/importers)
--   certs.ncrf       (/api/ncrf)
--   media.drm        (/api/drm)
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS import_runs (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  source TEXT NOT NULL,
  mapping JSONB,
  stats JSONB,
  rollback JSONB,
  status TEXT DEFAULT 'dry_run',
  created_by INTEGER,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_import_runs_tenant ON import_runs(tenant_id);

CREATE TABLE IF NOT EXISTS ncrf_credits (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  student_id INTEGER NOT NULL,
  credits NUMERIC(6,2) NOT NULL,
  level TEXT,
  source TEXT,
  transferred_to TEXT,
  at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ncrf_credits_student ON ncrf_credits(tenant_id, student_id);

CREATE TABLE IF NOT EXISTS tenant_seals (
  tenant_id INTEGER PRIMARY KEY,
  seal_url TEXT,
  issuer_name TEXT,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS certificate_verifications (
  id SERIAL PRIMARY KEY,
  code TEXT NOT NULL,
  verifier_ip TEXT,
  at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_cert_verifications_code ON certificate_verifications(code);

CREATE TABLE IF NOT EXISTS drm_policies (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1,
  course_id INTEGER,
  max_devices INTEGER DEFAULT 2,
  watermark BOOLEAN DEFAULT true,
  block_web BOOLEAN DEFAULT false
);
CREATE INDEX IF NOT EXISTS idx_drm_policies_course ON drm_policies(tenant_id, course_id);

COMMIT;
