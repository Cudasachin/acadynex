-- ============================================================================
-- 015_email_tenant.sql
-- Row-level tenancy for the two outbound-comms tables created by
-- 010_email_comms.sql: `communication_preferences` (DPDP consent) and
-- `email_outbox` (delivery ledger).
--
-- Why this exists: 010 predates the tenancy axis and 010's tables were not in
-- 011_tenancy.sql's table list, so they were never converted. Consequences with
-- more than one institute on one server:
--   1. `communication_preferences` has no owner institute, so a consent /
--      suppression record written for tenant B is read back while mailing for
--      tenant A. DPDP consent is per-institute (the student opted in to *this*
--      coaching centre), so this is a compliance defect, not just a tidiness one.
--   2. `email_outbox` got its `tenant_id` in 014_metering.sql, but the dedup
--      unique index is still GLOBAL on `dedup_key`. The key is
--      (user, recipient, template, category, payload, day) — two institutes
--      sending the same fee reminder to the same parent on the same day collide,
--      so the second institute's mail is silently dropped as a "duplicate".
--      That is a cross-tenant denial of delivery and it fails closed in the
--      wrong direction (money mail goes missing).
--   3. Without a leading `tenant_id` in any index, the per-tenant metering read
--      ("what did THIS institute send today", 014's emails_sent) and the drain
--      worker's claim query both scan every institute's rows.
--
-- Idempotent by construction: PGlite re-applies every migration from scratch
-- (scripts/validate-migrations.mjs) and runner.js replays against a live DB, so
-- every statement here is IF-NOT-EXISTS / IF-EXISTS or a guarded DO block, and
-- the file runs cleanly on an empty database where 010/011/014 have just created
-- their objects.
--
-- Deliberate decision, because dropping the old constraint would break code:
--   `uq_comm_pref_user_channel_category` is a live ON CONFLICT arbiter —
--   src/email/preferences.js#setPreference targets exactly that column list.
--   Postgres infers an arbiter from a plain UNIQUE INDEX too, so the tenant-
--   scoped unique index is ADDED and the old one is re-created as an index
--   rather than deleted. Nothing that writes today stops working, and
--   (user_id, channel, category) is still a valid uniqueness rule because a
--   user row belongs to exactly one tenant (users.tenant_id is NOT NULL), so
--   the narrower index can never permit a cross-tenant duplicate.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. The tenancy column.
--    Same shape as 011's loop and 014's outbox block: DEFAULT 1 backfills every
--    existing row to the deployment's own institute, then the column is pinned
--    NOT NULL so a future writer cannot insert an owner-less consent record.
-- ----------------------------------------------------------------------------
ALTER TABLE communication_preferences
  ADD COLUMN IF NOT EXISTS tenant_id INTEGER REFERENCES tenants(id) ON DELETE CASCADE DEFAULT 1;

UPDATE communication_preferences SET tenant_id = 1 WHERE tenant_id IS NULL;

ALTER TABLE communication_preferences ALTER COLUMN tenant_id SET NOT NULL;

-- Repeated for email_outbox even though 014 already did it: harmless
-- (IF NOT EXISTS) and it keeps this file the single place that documents the
-- email tables' tenancy, instead of half here and half there.
ALTER TABLE email_outbox
  ADD COLUMN IF NOT EXISTS tenant_id INTEGER REFERENCES tenants(id) ON DELETE CASCADE DEFAULT 1;

UPDATE email_outbox SET tenant_id = 1 WHERE tenant_id IS NULL;

ALTER TABLE email_outbox ALTER COLUMN tenant_id SET NOT NULL;

-- ----------------------------------------------------------------------------
-- 2. Consent uniqueness becomes tenant-scoped.
-- ----------------------------------------------------------------------------
ALTER TABLE communication_preferences DROP CONSTRAINT IF EXISTS uq_comm_pref_user_channel_category;

-- The rule the product actually wants: one decision per tenant x user x channel
-- x category.
CREATE UNIQUE INDEX IF NOT EXISTS uq_comm_pref_tenant_channel_category
  ON communication_preferences(tenant_id, user_id, channel, category);

-- The pre-tenancy arbiter, kept as a plain unique index so existing
-- `ON CONFLICT (user_id, channel, category)` upserts still infer (see header).
CREATE UNIQUE INDEX IF NOT EXISTS uq_comm_pref_user_channel_category
  ON communication_preferences(user_id, channel, category);

-- ----------------------------------------------------------------------------
-- 3. Outbox dedup becomes tenant-scoped.
--    Replaces 014's global partial unique index. No caller references the old
--    index name (grep of src/ for `uq_email_outbox_dedup` is empty), so the swap
--    is safe; re-creating it under the new name is what removes the
--    cross-institute "duplicate" collision described above.
-- ----------------------------------------------------------------------------
DROP INDEX IF EXISTS uq_email_outbox_dedup;

CREATE UNIQUE INDEX IF NOT EXISTS uq_email_outbox_tenant_dedup
  ON email_outbox(tenant_id, dedup_key)
 WHERE dedup_key IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 4. Composite indexes leading with tenant_id, so a tenant-filtered read is an
--    index range scan instead of a filter over every institute's mail.
--    Mirrors the (tenant_id, x) pattern 011 §3 established.
-- ----------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_comm_pref_tenant_user
  ON communication_preferences(tenant_id, user_id, channel);
CREATE INDEX IF NOT EXISTS idx_comm_pref_tenant_category
  ON communication_preferences(tenant_id, category, enabled);

-- The drain worker's per-tenant claim: pending rows for ONE institute whose
-- backoff has elapsed. Replaces the platform-wide idx_email_outbox_pending for
-- tenant-aware polling (010's global index is left in place for the ops view).
CREATE INDEX IF NOT EXISTS idx_email_outbox_tenant_pending
  ON email_outbox(tenant_id, next_attempt_at, created_at)
 WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_email_outbox_tenant_status_created
  ON email_outbox(tenant_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_email_outbox_tenant_user
  ON email_outbox(tenant_id, user_id)
 WHERE user_id IS NOT NULL;

-- ----------------------------------------------------------------------------
-- 5. Make the new rule legible to the next reader of the schema.
-- ----------------------------------------------------------------------------
COMMENT ON COLUMN communication_preferences.tenant_id IS
  'Owning institute. DPDP consent is granted to one institute, so a preference row is tenant data and every read must filter on it.';
COMMENT ON COLUMN email_outbox.tenant_id IS
  'Owning institute (added by 014, pinned NOT NULL here). The emails_sent meter and the dedup rule are both per tenant.';
COMMENT ON INDEX uq_comm_pref_tenant_channel_category IS
  'Tenant-scoped consent uniqueness. uq_comm_pref_user_channel_category is kept as the ON CONFLICT arbiter for existing upserts.';
COMMENT ON INDEX uq_email_outbox_tenant_dedup IS
  'Dedup is per tenant: two institutes sending the same template to the same recipient on the same day are two legitimate messages, not a duplicate.';
