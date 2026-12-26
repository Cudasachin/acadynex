-- ============================================================================
-- 070_acadynex_host_repair.sql
-- Finish the Acadynex host repair in stored values.
--
-- 069 repaired the institute literals. Older seeds wrote the legacy vendor
-- hosts edusuite.vita-m.com / edusuiteos.vita-m.com into media node rows and
-- a tenant may still carry one of those vendor hosts as its custom domain.
-- This migration normalises every known legacy vendor host to the canonical
-- Acadynex host (acadynex.vita-m.com). Customer-chosen domains are never
-- touched.
-- ============================================================================

BEGIN;

UPDATE media_nodes
   SET base_url = REPLACE(
         REPLACE(base_url, 'edusuiteos.vita-m.com', 'acadynex.vita-m.com'),
         'edusuite.vita-m.com', 'acadynex.vita-m.com')
 WHERE base_url LIKE '%edusuiteos.vita-m.com%'
    OR base_url LIKE '%edusuite.vita-m.com%';

UPDATE media_nodes
   SET signalling_url = REPLACE(
         REPLACE(signalling_url, 'edusuiteos.vita-m.com', 'acadynex.vita-m.com'),
         'edusuite.vita-m.com', 'acadynex.vita-m.com')
 WHERE signalling_url LIKE '%edusuiteos.vita-m.com%'
    OR signalling_url LIKE '%edusuite.vita-m.com%';

UPDATE system_settings
   SET value = REPLACE(
         REPLACE(value, 'edusuiteos.vita-m.com', 'acadynex.vita-m.com'),
         'edusuite.vita-m.com', 'acadynex.vita-m.com'),
       updated_at = NOW()
 WHERE value LIKE '%edusuiteos.vita-m.com%'
    OR value LIKE '%edusuite.vita-m.com%';

UPDATE tenant_customizations
   SET custom_domain = 'acadynex.vita-m.com', updated_at = NOW()
 WHERE custom_domain IN ('edusuite.vita-m.com', 'edusuiteos.vita-m.com');

UPDATE domain_verifications
   SET domain = 'acadynex.vita-m.com'
 WHERE domain IN ('edusuite.vita-m.com', 'edusuiteos.vita-m.com');

COMMIT;
