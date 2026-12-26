-- ============================================================================
-- 036_tenant_institute_name.sql
-- Make the institute display name a first-class tenant attribute.
--
-- Certificates, PTM reports and other printed documents must read the name the
-- admin configured, not a seed value ("EduSuite Academy"). `tenants.name` is the
-- internal billing name; `institute_name` is the display name. Existing rows are
-- backfilled from the tenant's system_settings override first, so a customer who
-- already customised branding keeps their name.
--
-- Idempotent: safe to run against a database that already has the column, and
-- safe on every boot through the migration runner.
-- ============================================================================

BEGIN;

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS institute_name VARCHAR(200);

ALTER TABLE tenants ALTER COLUMN institute_name SET DEFAULT 'Acadynex';

UPDATE tenants t
   SET institute_name = COALESCE(
         NULLIF(BTRIM(t.institute_name), ''),
         (
           SELECT NULLIF(BTRIM(s.value), '')
             FROM system_settings s
            WHERE s.key = 'institute_name' AND s.tenant_id = t.id
            ORDER BY s.updated_at DESC NULLS LAST
            LIMIT 1
         ),
         NULLIF(BTRIM(t.name), ''),
         'Acadynex'
       )
 WHERE t.institute_name IS NULL OR BTRIM(t.institute_name) = '';

COMMENT ON COLUMN tenants.institute_name IS
  'Admin-editable display name used on certificates, PTM reports and printed documents. Empty falls back to Acadynex.';

COMMIT;
