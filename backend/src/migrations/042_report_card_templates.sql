-- ============================================================================
-- 042_report_card_templates.sql
-- Configurable report cards: a weighted template per cohort (or one tenant
-- default), editable grade bands, and an auditable teacher override.
--
-- Why this exists: report cards used to be a hard-coded attendance/homework/
-- tests blend from system_settings. A coaching institute cannot change what
-- counts, cannot weight H5P or participation, and cannot record the human
-- correction a teacher makes after a parent meeting.
--
-- Design notes:
--   * weights is a JSON object with exactly the five supported components.
--     The service validates 0-100 and total = 100; the JSONB check here is a
--     structural guard, not a replacement for that validation.
--   * grade_bands is a JSON array [{ grade, min_percent }] sorted descending.
--     A band starting at 0 is required by the service so every score has a
--     grade (including an explicit fail band).
--   * batch_id IS NULL means "tenant default". NULLS NOT DISTINCT makes the
--     unique key do the job a plain UNIQUE would not: one default per tenant.
--   * overrides store the who/when and a snapshot of the computed score at the
--     moment of the override. The live computed card is still returned beside
--     the override, so the correction is auditable rather than a silent edit.
--
-- Additive and idempotent.
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS report_card_templates (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id) ON DELETE CASCADE,
  -- NULL = the tenant-wide default; a batch id = that cohort's own template.
  batch_id INTEGER REFERENCES batches(id) ON DELETE CASCADE,
  name VARCHAR(120) NOT NULL DEFAULT 'Report card',
  weights JSONB NOT NULL DEFAULT '{"tests":40,"assignments":20,"attendance":20,"h5p":10,"participation":10}'::jsonb,
  grade_bands JSONB NOT NULL DEFAULT '[{"grade":"A+","min_percent":90},{"grade":"A","min_percent":80},{"grade":"B+","min_percent":70},{"grade":"B","min_percent":60},{"grade":"C","min_percent":50},{"grade":"D","min_percent":40},{"grade":"F","min_percent":0}]'::jsonb,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT report_card_templates_tenant_batch_key
    UNIQUE NULLS NOT DISTINCT (tenant_id, batch_id),
  CONSTRAINT report_card_templates_weights_object_check
    CHECK (jsonb_typeof(weights) = 'object'),
  CONSTRAINT report_card_templates_bands_array_check
    CHECK (jsonb_typeof(grade_bands) = 'array')
);

COMMENT ON COLUMN report_card_templates.batch_id IS
  'NULL = tenant default template. A value = the template for that cohort.';
COMMENT ON COLUMN report_card_templates.weights IS
  'Component weights in percent: tests, assignments, attendance, h5p, participation; total must be 100 (validated in reportCardEngine).';
COMMENT ON COLUMN report_card_templates.grade_bands IS
  'Descending [{ "grade": "A+", "min_percent": 90 }]. A 0 band is required so every score maps to a grade.';

CREATE TABLE IF NOT EXISTS report_card_overrides (
  id SERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL DEFAULT 1 REFERENCES tenants(id) ON DELETE CASCADE,
  batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  template_id INTEGER REFERENCES report_card_templates(id) ON DELETE SET NULL,
  override_score NUMERIC(5,2) NOT NULL
    CHECK (override_score >= 0 AND override_score <= 100),
  remarks TEXT,
  -- The computed card is recomputed live, but this snapshot records what the
  -- teacher was overriding at that moment. Useful when the data or template
  -- changes later: "88% over a computed 82.4% (A) on 12 Oct" stays true.
  computed_percentage_snapshot NUMERIC(5,2),
  computed_grade_snapshot VARCHAR(12),
  overridden_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  overridden_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT report_card_overrides_scope_key
    UNIQUE (tenant_id, batch_id, student_id),
  CONSTRAINT report_card_overrides_remarks_length_check
    CHECK (remarks IS NULL OR char_length(remarks) <= 2000)
);

COMMENT ON COLUMN report_card_overrides.override_score IS
  'Final score printed on the card. The computed score is never overwritten; both are returned.';
COMMENT ON COLUMN report_card_overrides.overridden_by IS
  'The staff member who made the correction. Required for an auditable report card.';
COMMENT ON COLUMN report_card_overrides.computed_percentage_snapshot IS
  'What the engine computed when the override was saved, retained for audit even after the template or data changes.';

-- The unique key already serves (tenant_id, batch_id, student_id) lookups;
-- this index covers the batch-wide load used to build every card at once.
CREATE INDEX IF NOT EXISTS idx_report_card_overrides_batch
  ON report_card_overrides (tenant_id, batch_id);

-- Give every existing tenant an explicit default so an admin can see and edit
-- it instead of silently relying on code defaults. The service falls back to
-- built-in defaults for tenants created after this migration.
INSERT INTO report_card_templates (tenant_id, batch_id, name, weights, grade_bands)
SELECT
  t.id,
  NULL,
  'Institute default report card',
  '{"tests":40,"assignments":20,"attendance":20,"h5p":10,"participation":10}'::jsonb,
  '[{"grade":"A+","min_percent":90},{"grade":"A","min_percent":80},{"grade":"B+","min_percent":70},{"grade":"B","min_percent":60},{"grade":"C","min_percent":50},{"grade":"D","min_percent":40},{"grade":"F","min_percent":0}]'::jsonb
FROM tenants t
ON CONFLICT DO NOTHING;

COMMIT;
