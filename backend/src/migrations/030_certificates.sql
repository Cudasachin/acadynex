-- 030_certificates.sql
-- Certificates were a print template only. This is the system of record:
-- who received what, for which paper, when, with a public verification code
-- and an auditable revocation. The record is additive; no existing table is
-- rewritten.

BEGIN;

CREATE TABLE IF NOT EXISTS certificates (
  id BIGSERIAL PRIMARY KEY,
  tenant_id INTEGER NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  batch_id INTEGER REFERENCES batches(id) ON DELETE SET NULL,
  assessment_id INTEGER REFERENCES assessments(id) ON DELETE SET NULL,
  certificate_type VARCHAR(24) NOT NULL DEFAULT 'assessment_pass'
    CHECK (certificate_type IN ('assessment_pass', 'batch_completion')),
  title VARCHAR(200) NOT NULL,
  recipient_name VARCHAR(200) NOT NULL,
  score NUMERIC(8,2),
  max_score NUMERIC(8,2),
  percentage NUMERIC(5,2),
  grade VARCHAR(10),
  code VARCHAR(24) NOT NULL UNIQUE,
  issued_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  revoked_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  revocation_reason TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
);

-- One active certificate per student/paper/type. A revoked certificate can be
-- reissued without deleting the audit history.
CREATE UNIQUE INDEX IF NOT EXISTS certificates_active_unique
  ON certificates (tenant_id, student_id, assessment_id, certificate_type)
  WHERE revoked_at IS NULL AND assessment_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_certificates_student
  ON certificates (tenant_id, student_id, issued_at DESC);
CREATE INDEX IF NOT EXISTS idx_certificates_code
  ON certificates (code);

COMMIT;
