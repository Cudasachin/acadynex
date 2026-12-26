-- ============================================================================
-- 020_missing_written_columns.sql
-- Two columns that production code reads AND writes but that no migration ever
-- created. Found by running the real controllers against a real Postgres engine
-- (`scripts/verify-tenancy.mjs`), not by reading the code.
--
--   * courses.instructor_id — written by createCourse, used in five SELECT/
--     UPDATE statements including the ownership check on course edit. Every
--     course endpoint threw `column c.instructor_id does not exist`, so the
--     course list AND course creation were both dead.
--   * recording_bookmarks.updated_at — SET by the bookmark update handler and
--     selected by the bookmark list, so a student opening their timestamps got
--     a 500.
--
-- This is the concrete cost of "verified" meaning "the code parses".
-- ============================================================================

ALTER TABLE courses
  ADD COLUMN IF NOT EXISTS instructor_id INTEGER REFERENCES users(id) ON DELETE SET NULL;

-- The two real lookups: a teacher's own courses (scoped by tenant), and the
-- tenant's catalogue.
CREATE INDEX IF NOT EXISTS idx_courses_tenant_instructor
    ON courses(tenant_id, instructor_id);

CREATE INDEX IF NOT EXISTS idx_courses_tenant_published
    ON courses(tenant_id, is_published, status);

ALTER TABLE recording_bookmarks
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP;

-- Bookmark ownership is enforced through the recording's tenant, because the
-- bookmark row itself carries no tenant_id.
CREATE INDEX IF NOT EXISTS idx_recording_bookmarks_recording_user
    ON recording_bookmarks(recording_id, user_id);
