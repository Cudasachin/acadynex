-- ============================================================================
-- 047_acadynex_institute_contact.sql
-- Retire the remaining vendor placeholders on printed documents.
--
-- 038 rewrote the institute NAME, but the seeded postal address and billing
-- email still carried the old vendor brand ("EduSuite Hub …",
-- "finance@edusuite.io") and therefore printed on every GST receipt and mail
-- footer. Only the known seed literals are rewritten — an institute that typed
-- its own address or accounts email is untouched.
-- ============================================================================

BEGIN;

UPDATE system_settings
   SET value = 'Acadynex Hub, 4th Floor, Tech Innovation Park, Bengaluru, KA 560103',
       updated_at = NOW()
 WHERE key = 'institute_address'
   AND BTRIM(COALESCE(value, '')) = 'EduSuite Hub, 4th Floor, Tech Innovation Park, Bengaluru, KA 560103';

UPDATE system_settings
   SET value = 'finance@acadynex.vita-m.com',
       updated_at = NOW()
 WHERE key = 'institute_email'
   AND BTRIM(COALESCE(value, '')) IN ('finance@edusuite.io', 'finance@edusuite.com');

COMMIT;
