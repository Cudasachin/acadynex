-- 054_exams.sql — EXAMS slice: sections, rubrics, extended qtypes, simulator presets.
-- Backend only. Reuses assessments / assessment_questions / assessment_attempts /
-- attempt_responses / assessment_integrity_events (009/011/028/041/044). No routes.
-- Forward-only, guarded, re-runnable.
BEGIN;

CREATE TABLE IF NOT EXISTS exam_sections (
  id SERIAL PRIMARY KEY,
  tenant_id INT NOT NULL DEFAULT 1,
  paper_id INT NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  time_limit_sec INT,
  marks INT,
  cutoff INT,
  instructions TEXT,
  order_index INT DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_exam_sections_tenant_paper ON exam_sections(tenant_id, paper_id, order_index);

CREATE TABLE IF NOT EXISTS grading_rubrics (
  id SERIAL PRIMARY KEY,
  tenant_id INT NOT NULL DEFAULT 1,
  name TEXT NOT NULL,
  criteria JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by INT REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_grading_rubrics_tenant ON grading_rubrics(tenant_id);

ALTER TABLE assessment_questions ADD COLUMN IF NOT EXISTS rubric_id INT REFERENCES grading_rubrics(id) ON DELETE SET NULL;
ALTER TABLE assessment_questions ADD COLUMN IF NOT EXISTS section_id INT REFERENCES exam_sections(id) ON DELETE SET NULL;
ALTER TABLE assessment_questions ADD COLUMN IF NOT EXISTS qtype_extra JSONB;
CREATE INDEX IF NOT EXISTS idx_aq_section ON assessment_questions(section_id) WHERE section_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_aq_rubric ON assessment_questions(rubric_id) WHERE rubric_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS exam_simulator_presets (
  id SERIAL PRIMARY KEY,
  tenant_id INT NOT NULL DEFAULT 1,
  exam_family TEXT NOT NULL,
  config JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_sim_preset_tenant_family ON exam_simulator_presets(tenant_id, exam_family);

INSERT INTO exam_simulator_presets (tenant_id, exam_family, config)
SELECT 1, 'TEF', '{"family":"TEF","sections":["comprehension_orale","comprehension_ecrite","expression_orale","expression_ecrite"],"total_min":135,"integrity":true}'::jsonb
WHERE NOT EXISTS (SELECT 1 FROM exam_simulator_presets WHERE tenant_id = 1 AND exam_family = 'TEF');
INSERT INTO exam_simulator_presets (tenant_id, exam_family, config)
SELECT 1, 'Goethe', '{"family":"Goethe","sections":["lesen","hoeren","schreiben","sprechen"],"total_min":180,"integrity":true}'::jsonb
WHERE NOT EXISTS (SELECT 1 FROM exam_simulator_presets WHERE tenant_id = 1 AND exam_family = 'Goethe');
INSERT INTO exam_simulator_presets (tenant_id, exam_family, config)
SELECT 1, 'DELF', '{"family":"DELF","sections":["listening","reading","writing","speaking"],"total_min":140,"integrity":true}'::jsonb
WHERE NOT EXISTS (SELECT 1 FROM exam_simulator_presets WHERE tenant_id = 1 AND exam_family = 'DELF');

COMMIT;
