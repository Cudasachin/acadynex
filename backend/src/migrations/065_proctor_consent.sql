-- 065_proctor_consent.sql — proctoring consent receipts (EXAMS routes slice).
-- Forward-only, guarded, re-runnable. No drops.
BEGIN;

CREATE TABLE IF NOT EXISTS proctor_consents (
  id SERIAL PRIMARY KEY,
  tenant_id INT NOT NULL DEFAULT 1,
  student_id INT NOT NULL,
  assessment_id INT NOT NULL,
  consented BOOLEAN NOT NULL,
  at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (student_id, assessment_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_proctor_consents_student_assessment
  ON proctor_consents (student_id, assessment_id);
CREATE INDEX IF NOT EXISTS idx_proctor_consents_tenant_assessment
  ON proctor_consents (tenant_id, assessment_id);

COMMIT;
