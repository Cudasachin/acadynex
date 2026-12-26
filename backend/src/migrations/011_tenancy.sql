-- ============================================================================
-- 011_tenancy.sql
-- Real multi-tenancy foundation: a tenants table plus a tenant_id column on
-- every tenant-owned resource.
--
-- Why this migration exists: the product was sold as multi-tenant while the
-- schema had no tenant axis at all — one deployment could serve exactly one
-- institute, so "institutes per server" was 1 and the whole unit-economics
-- argument (₹3,500/institute) was unreachable.
--
-- Model chosen: ONE database, row-level tenant_id (not schema-per-tenant, not
-- container-per-tenant). Cheapest to operate, reversible, and every existing
-- raw-pg query keeps working because DEFAULT 1 backfills current rows.
--
-- Deliberate decision, because it bites later if left implicit:
--   users.email stays GLOBALLY unique. A person is one identity across
--   institutes, which is what the login flow (SELECT ... WHERE email = $1)
--   assumes. Making email unique-per-tenant would require a tenant chooser on
--   the login screen. If institutes ever demand overlapping addresses, that is
--   a product decision, not a migration detail.
--
-- This migration is ENABLING, not completing: it adds the axis and makes the
-- auth layer carry it. Queries are only safe once they filter on it — the
-- helper is middleware/scope.js#tenantClause() and the enforcement checklist is
-- tests/tenancy-isolation.test.cjs, which is expected to be RED for the routes
-- that have not been converted yet.
-- ============================================================================

BEGIN;

-- 1. The tenant itself, carrying the plan limits the price book sells.
CREATE TABLE IF NOT EXISTS tenants (
  id SERIAL PRIMARY KEY,
  name VARCHAR(200) NOT NULL,
  slug VARCHAR(80) NOT NULL UNIQUE,          -- subdomain: <slug>.edusuite.io
  status VARCHAR(12) NOT NULL DEFAULT 'active'
    CHECK (status IN ('trial','active','suspended','locked','cancelled')),
  plan VARCHAR(20) NOT NULL DEFAULT 'institute'
    CHECK (plan IN ('pilot','institute','chain')),
  trial_expires_at TIMESTAMPTZ,
  -- Published, enforceable limits (see REVENUE_MODEL_AND_UNIT_ECONOMICS.md §4.1)
  max_students INTEGER NOT NULL DEFAULT 500,
  max_branches INTEGER NOT NULL DEFAULT 3,
  max_concurrent_rooms INTEGER NOT NULL DEFAULT 3,
  max_students_per_room INTEGER NOT NULL DEFAULT 150,
  storage_gb INTEGER NOT NULL DEFAULT 500,
  replay_retention_days INTEGER NOT NULL DEFAULT 30,
  billing_variant VARCHAR(12) NOT NULL DEFAULT 'standard'
    CHECK (billing_variant IN ('standard','partner')),
  commission_percent NUMERIC(5,2) NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Row 1 is the deployment's own institute — every pre-existing row belongs to it.
INSERT INTO tenants (id, name, slug, plan)
VALUES (1, 'EduSuite Academy', 'main', 'institute')
ON CONFLICT (id) DO NOTHING;
SELECT setval(pg_get_serial_sequence('tenants','id'), GREATEST(1, (SELECT MAX(id) FROM tenants)));

-- 2. tenant_id on every tenant-owned resource.
DO $$
DECLARE
  t TEXT;
  tables TEXT[] := ARRAY[
    'languages','course_levels','users','courses','enrollments',
    'live_classes','class_participants','assignments','assignment_submissions',
    'announcements','batch_announcements','notifications','messages',
    'class_recordings','recording_bookmarks','payments','fee_installments',
    'batches','batch_teachers','batch_students','batch_chat_messages',
    'channel_partner_batches','demo_requests','class_unit_consumption','teacher_languages',
    'h5p_contents','h5p_content_results','h5p_content_access','study_materials','study_material_access',
    'system_settings','user_sessions','audit_logs','payment_audit_log','payment_audit_archive','batch_students_archive',
    'branches','branch_transfers','whatsapp_configs','whatsapp_logs',
    'batch_doubts','batch_doubt_answers','batch_doubt_upvotes',
    'assessments','assessment_questions','assessment_attempts','attempt_responses',
    'assessment_results','unit_adjustments'
  ];
BEGIN
  FOREACH t IN ARRAY tables LOOP
    IF EXISTS (SELECT 1 FROM information_schema.tables WHERE table_name = t) THEN
      EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS tenant_id INTEGER REFERENCES tenants(id) ON DELETE CASCADE DEFAULT 1', t);
      EXECUTE format('UPDATE %I SET tenant_id = 1 WHERE tenant_id IS NULL', t);
      EXECUTE format('ALTER TABLE %I ALTER COLUMN tenant_id SET NOT NULL', t);
    END IF;
  END LOOP;
END $$;

-- 3. Indexes leading with tenant_id on the tables queried hardest. A composite
--    (tenant_id, x) index is what makes the tenant predicate FREE instead of a
--    filter over the whole table.
CREATE INDEX IF NOT EXISTS idx_users_tenant             ON users(tenant_id, role);
CREATE INDEX IF NOT EXISTS idx_users_tenant_email       ON users(tenant_id, email);
CREATE INDEX IF NOT EXISTS idx_batches_tenant           ON batches(tenant_id, is_active);
CREATE INDEX IF NOT EXISTS idx_batch_students_tenant    ON batch_students(tenant_id, student_id);
CREATE INDEX IF NOT EXISTS idx_payments_tenant          ON payments(tenant_id, batch_id);
CREATE INDEX IF NOT EXISTS idx_live_classes_tenant      ON live_classes(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_recordings_tenant        ON class_recordings(tenant_id, class_id);
CREATE INDEX IF NOT EXISTS idx_materials_tenant         ON study_materials(tenant_id, batch_id);
CREATE INDEX IF NOT EXISTS idx_notifications_tenant     ON notifications(tenant_id, user_id);
CREATE INDEX IF NOT EXISTS idx_doubts_tenant            ON batch_doubts(tenant_id, batch_id);
CREATE INDEX IF NOT EXISTS idx_demo_requests_tenant     ON demo_requests(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_assessments_tenant       ON assessments(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_assess_q_tenant          ON assessment_questions(tenant_id, batch_id);
CREATE INDEX IF NOT EXISTS idx_attempts_tenant          ON assessment_attempts(tenant_id, student_id);
CREATE INDEX IF NOT EXISTS idx_unit_adj_tenant          ON unit_adjustments(tenant_id, student_id);

-- 4. Settings become per-tenant. system_settings was ONE global row set, so two
--    institutes on one server would have shared a name, a GSTIN and a grace
--    period. The unique key moves from (key) to (tenant_id, key).
ALTER TABLE system_settings DROP CONSTRAINT IF EXISTS system_settings_key_key;
CREATE UNIQUE INDEX IF NOT EXISTS system_settings_tenant_key_uq ON system_settings(tenant_id, key);

-- 5. WhatsApp config was hard-coded to `WHERE id = 1`. It becomes one row per
--    tenant, and the code must stop assuming a single global sender.
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_configs_tenant_uq ON whatsapp_configs(tenant_id);

-- 6. Branches belong to a tenant, not to the planet.
CREATE INDEX IF NOT EXISTS idx_branches_tenant ON branches(tenant_id);

COMMENT ON TABLE tenants IS 'One row per paying institute. Plan limits here are enforced, not decorative.';
COMMENT ON COLUMN users.tenant_id IS 'Row-level tenancy axis. Reads must filter on it — see middleware/scope.js#tenantClause().';

COMMIT;
