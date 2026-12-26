-- ============================================================================
-- 038_default_institute_name_acadynex.sql
-- Retire the seed institute name on printed documents.
--
-- Certificates and fee receipts are customer-facing artefacts, and they printed
-- "EduSuite Academy" — the placeholder the demo seed inserted (migrations 005 and
-- 011), not a name anyone chose. Migration 036 made the display name editable,
-- but it backfilled from `tenants.name`, so the placeholder survived the upgrade.
--
-- This rewrites ONLY the known seed literals. A tenant that has typed its own
-- institute name is untouched, and an admin can set anything again from
-- Settings → Branding; nothing here runs a second time once the value has been
-- changed.
-- ============================================================================

BEGIN;

UPDATE tenants
   SET institute_name = 'Acadynex'
 WHERE institute_name IS DISTINCT FROM 'Acadynex'
   AND BTRIM(COALESCE(institute_name, '')) IN ('EduSuite Academy', 'Edusuit Academy', 'EduSUID Academy');

-- The same placeholder sat in system_settings, which pre-036 installs still read
-- as a fallback.
UPDATE system_settings
   SET value = 'Acadynex', updated_at = NOW()
 WHERE key = 'institute_name'
   AND BTRIM(COALESCE(value, '')) IN ('EduSuite Academy', 'Edusuit Academy', 'EduSUID Academy');

COMMIT;
