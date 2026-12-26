-- 031_user_profile_photo.sql
-- Uploaded profile photos for ID cards and the profile pages.
--
-- `users.avatar` already exists, but it is a free-text URL the profile form
-- accepts (and it is copied into chat/study-material author payloads). A photo
-- is a file this application wrote to the uploads volume and registered in
-- file_registry, so it gets its own column: reusing `avatar` would silently
-- change the meaning of an existing API field and the profile form would
-- overwrite an upload with whatever URL was left in the textbox.
--
-- The card prefers `photo`, then `avatar`, then initials, so this is purely
-- additive for every existing account.
--
-- Idempotent on purpose: the boot runner applies each filename once, but a
-- restored dump or a manual re-run must not abort server startup.

BEGIN;

ALTER TABLE users ADD COLUMN IF NOT EXISTS photo TEXT;

COMMENT ON COLUMN users.photo IS
  'Public path (/uploads/<stored-name>) of the uploaded profile photo. NULL falls back to avatar or initials.';

COMMIT;
