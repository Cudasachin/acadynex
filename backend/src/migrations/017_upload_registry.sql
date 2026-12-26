-- ============================================================================
-- 017_upload_registry.sql
-- File-ownership registry: one row per stored upload.
--
-- WHY THIS MIGRATION EXISTS
-- ---------------------------------------------------------------------------
-- src/middleware/upload.js has generated unguessable names since the Math.random()
-- fix (Date.now()-<crypto.randomBytes(8) hex><ext>) and filters by extension,
-- plausible MIME and executable magic bytes. None of that records WHO uploaded
-- WHAT. The consequence showed up on the read side: `/uploads/:filename` could
-- only ever ask "is this a logged-in, active account?" — because there was
-- nothing to ask "is this file yours or your institute's?". On a single-tenant
-- install that was tolerable; after 011_tenancy.sql put 20 institutes on one
-- database it became a cross-tenant read primitive, since an upload name reaches
-- a log, a chat paste or a browser history the same way any URL does.
--
-- This table is the join that lets the read path enforce tenancy from data
-- instead of from filename entropy. It is a REGISTRY, not an access-control
-- list: the row says "this stored name belongs to tenant T, was written by user
-- U, arrived as kind K". Policy on top of that lives in src/routes/files.js
-- (signing) and src/server.js (serving), both of which call
-- src/utils/upload.js#lookupFile().
--
-- IDEMPOTENCY / FROM-SCRATCH
-- ---------------------------------------------------------------------------
-- PGlite boots an empty database and applies every migration in filename order
-- (tests/media-admission.test.cjs does exactly this), so this file must succeed
-- on BOTH a fresh schema and a live one that already has it. Hence:
--   CREATE TABLE IF NOT EXISTS, CREATE INDEX IF NOT EXISTS,
--   ALTER TABLE ... ADD COLUMN IF NOT EXISTS, DO blocks guarded by
--   information_schema lookups, and no DROP of anything.
-- It also must not depend on 015/016, which are being written in parallel: the
-- only tables referenced are users (000/011) and tenants (011), and the FKs are
-- added conditionally so a tenant-less dev dump still loads.
--
-- NO BACKFILL — AND WHY THAT IS SAFE
-- ---------------------------------------------------------------------------
-- Existing files on disk cannot be attributed: their uploader was never
-- recorded, and guessing from batch membership would invent ownership data that
-- an authorization check then trusts. That is worse than an honest gap. So the
-- registry starts empty and every NEW upload is written by
-- src/middleware/upload.js's completion hook. The read path treats a missing row
-- as "owner unknown" (legacy) and keeps today's authenticated+active check,
-- while a PRESENT row is enforced strictly. Files therefore get more protected
-- over time without a deploy that silently 404s every existing material,
-- receipt and chat image.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS file_registry (
  id            BIGSERIAL PRIMARY KEY,
  -- basename as stored on disk, exactly as multer wrote it. UNIQUE because a
  -- filename collision must be a hard error rather than two owners claiming one
  -- file; the upsert in utils/upload.js relies on this constraint existing.
  stored_name   VARCHAR(120) NOT NULL,
  original_name VARCHAR(255) NOT NULL,
  -- Tenant that owns the bytes. NOT NULL with DEFAULT 1 matches every other
  -- tenant-owned table (011) so scope.js#tenantClause() works unchanged here.
  tenant_id     INTEGER NOT NULL DEFAULT 1,
  -- Uploader. Nullable: an upload can arrive from a context with no user
  -- (a future server-side render, a migration import). Deleting the user keeps
  -- the file row so storage accounting and orphan sweeps still work.
  uploaded_by   INTEGER,
  -- Free-text provenance, deliberately NOT a CHECK constraint: the value comes
  -- from the multer instance (standard|assignment|chat) and from routes setting
  -- req.uploadKind ('study_material', 'h5p', 'language_icon', 'doubt_image').
  -- Adding a kind must not require a migration.
  kind          VARCHAR(40) NOT NULL DEFAULT 'standard',
  bytes         BIGINT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT file_registry_stored_name_uq UNIQUE (stored_name)
);

-- The read path is `WHERE stored_name = $1`, so the UNIQUE constraint above IS
-- the lookup index; no separate index is created for it.

-- Tenant-scoped indexes: every one LEADS with tenant_id, which is what makes
-- "scope this institute's files" an index scan instead of a filter over the
-- whole registry (same rule as 011_tenancy.sql §3).
CREATE INDEX IF NOT EXISTS idx_file_registry_tenant        ON file_registry (tenant_id, id);
CREATE INDEX IF NOT EXISTS idx_file_registry_tenant_kind   ON file_registry (tenant_id, kind);
CREATE INDEX IF NOT EXISTS idx_file_registry_tenant_user   ON file_registry (tenant_id, uploaded_by);
-- Storage accounting + the orphan sweep ("which of my files have no row in the
-- domain table that references them"). Partial because quota reports only care
-- about real bytes.
CREATE INDEX IF NOT EXISTS idx_file_registry_tenant_bytes  ON file_registry (tenant_id, bytes DESC)
  WHERE bytes IS NOT NULL;
-- Retention/cleanup jobs walk by age inside a tenant.
CREATE INDEX IF NOT EXISTS idx_file_registry_tenant_created ON file_registry (tenant_id, created_at);

-- Foreign keys, added only when both tables exist. A developer dumping only the
-- app schema (no tenants row) still gets a usable registry, and on a real
-- database the constraints arrive exactly as they would in 011.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'tenants')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'file_registry_tenant_id_fk') THEN
    ALTER TABLE file_registry
      ADD CONSTRAINT file_registry_tenant_id_fk
      FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE;
  END IF;

  IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = 'users')
     AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'file_registry_uploaded_by_fk') THEN
    ALTER TABLE file_registry
      ADD CONSTRAINT file_registry_uploaded_by_fk
      FOREIGN KEY (uploaded_by) REFERENCES users(id) ON DELETE SET NULL;
  END IF;
END $$;

COMMENT ON TABLE file_registry IS
  'Ownership registry for files written by multer. Read path: utils/upload.js#lookupFile(). '
  'Missing row = uploaded before 017 (owner unknown); present row = tenant_id is enforced.';
COMMENT ON COLUMN file_registry.stored_name IS
  'Basename on disk (Date.now()-16 hex.ext). UNIQUE. Never a path: no "/", no "..".';
COMMENT ON COLUMN file_registry.tenant_id IS
  'Row-level tenancy axis (011). /uploads reads MUST compare this with tenantIdOf(req.user) '
  'and answer 404, not 403, on mismatch.';
COMMENT ON COLUMN file_registry.uploaded_by IS
  'Uploader. Used for assignment-submission ownership (only the uploader or a user who '
  'passes scope.js#canViewStudent may read it) and for quota attribution.';
COMMENT ON COLUMN file_registry.kind IS
  'Provenance label from the multer instance or req.uploadKind: standard|assignment|chat|'
  'study_material|h5p|language_icon|doubt_image. Not constrained by CHECK so new kinds '
  'need no migration.';
COMMENT ON COLUMN file_registry.bytes IS
  'Size at write time. Feeds tenants.storage_gb accounting and the orphan sweep; NULL when '
  'the multer request did not report a size.';

COMMIT;
