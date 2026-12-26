-- ============================================================================
-- 069_acadynex_brand_repair.sql
-- Finish the Acadynex brand repair in stored data.
--
-- 038/047 rewrote the seed institute literals to the Acadynex brand name and
-- canonical host. This migration repairs any remaining known seed literals
-- from the previous identities (EduSuite names, postal address and billing
-- address) to the Acadynex brand and canonical Acadynex domain
-- (acadynex.vita-m.com). An institute that has typed its own name, address or
-- accounts email is untouched.
--
-- Append-only by design: the earlier migrations keep their names and contents
-- because the runner tracks applied files by filename.
-- ============================================================================

BEGIN;

UPDATE tenants
   SET name = 'Acadynex'
 WHERE BTRIM(COALESCE(name, '')) IN ('EduSuite Academy', 'Edusuit Academy', 'EduSUID Academy');

UPDATE tenants
   SET institute_name = 'Acadynex'
 WHERE BTRIM(COALESCE(institute_name, '')) IN ('EduSuite Academy', 'Edusuit Academy', 'EduSUID Academy');

UPDATE system_settings
   SET value = 'Acadynex', updated_at = NOW()
 WHERE key = 'institute_name'
   AND BTRIM(COALESCE(value, '')) IN ('EduSuite Academy', 'Edusuit Academy', 'EduSUID Academy');

UPDATE system_settings
   SET value = 'Acadynex Hub, 4th Floor, Tech Innovation Park, Bengaluru, KA 560103',
       updated_at = NOW()
 WHERE key = 'institute_address'
   AND LOWER(BTRIM(COALESCE(value, ''))) LIKE 'edusuite hub,%';

UPDATE system_settings
   SET value = 'finance@acadynex.vita-m.com', updated_at = NOW()
 WHERE key = 'institute_email'
   AND LOWER(BTRIM(COALESCE(value, ''))) IN (
     'finance@edusuite.io',
     'finance@edusuite.com',
     'finance@acadynex.io'
   );

UPDATE media_nodes
   SET signalling_url = REPLACE(
         REPLACE(signalling_url, 'edusuiteos.vita-m.com', 'acadynex.vita-m.com'),
         'edusuite.vita-m.com', 'acadynex.vita-m.com')
 WHERE signalling_url LIKE '%edusuiteos.vita-m.com%'
    OR signalling_url LIKE '%edusuite.vita-m.com%';

COMMIT;
