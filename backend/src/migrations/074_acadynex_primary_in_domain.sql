-- ============================================================================
-- 074_acadynex_primary_in_domain.sql
-- Promote acadynex.vita-m.com (the Acadynex primary host) across stored
-- vendor/seed domain rows and set the official Acadynex institute contacts
-- while keeping customer custom domains and tenant-customized contacts
-- untouched. Idempotent & forward-only.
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

UPDATE system_settings
   SET value = 'finance@acadynex.vita-m.com', updated_at = NOW()
 WHERE key = 'institute_email'
   AND LOWER(BTRIM(COALESCE(value, ''))) IN (
     '', 'finance@edusuite.io', 'finance@edusuite.com',
     'finance@acadynex.io', 'finance@acadynex.com', 'contact@acadynex.com'
   );

UPDATE system_settings
   SET value = '+91 98765 43210', updated_at = NOW()
 WHERE key = 'institute_phone'
   AND BTRIM(COALESCE(value, '')) = '';

UPDATE system_settings
   SET value = 'https://acadynex.vita-m.com', updated_at = NOW()
 WHERE key = 'institute_website'
   AND (BTRIM(COALESCE(value, '')) = ''
        OR LOWER(BTRIM(COALESCE(value, ''))) IN (
          'https://edusuite.io', 'https://www.edusuite.io',
          'https://edusuite.vita-m.com', 'https://edusuiteos.vita-m.com',
          'https://acadynex.io', 'https://www.acadynex.io'
        ));

UPDATE tenant_customizations
   SET custom_domain = 'acadynex.vita-m.com', updated_at = NOW()
 WHERE custom_domain IN ('edusuite.vita-m.com', 'edusuiteos.vita-m.com');

UPDATE domain_verifications
   SET domain = 'acadynex.vita-m.com'
 WHERE domain IN ('edusuite.vita-m.com', 'edusuiteos.vita-m.com');

COMMIT;
