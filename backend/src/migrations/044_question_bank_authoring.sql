-- ============================================================================
-- 044_question_bank_authoring.sql
-- Makes the bank usable by a teacher: share one's own items, tag a question
-- with the paper section it sits in, order items inside a paper, keep the
-- lineage when a bank item is copied into a paper, and fingerprint the text so
-- a duplicate can be detected instead of silently typed a second time.
--
-- Why each column exists:
--   * is_shared — "my questions vs shared". Until now a bank item was visible
--     to its author and to teachers of the batch it was stamped with, and there
--     was no way to hand a good question to a colleague. Sharing is opt-in per
--     item and stays inside the tenant; it does not cross a tenant boundary and
--     it does not touch batch scope for papers.
--   * section_name / sort_order — a coaching paper is Section A (Physics)… and
--     the printed order is not the insertion order. sort_order is nullable and
--     every read falls back to id, so existing papers are unaffected until a
--     teacher re-orders them.
--   * origin_question_id — the paper row is a COPY of a bank item (the bank
--     item must stay reusable). This keeps the lineage so "already used in this
--     paper" can be answered exactly, and so an edited bank key can be traced.
--   * text_fingerprint — whitespace/case-insensitive md5 of the question text.
--     App-level duplicate guard for add / bulk import / pick-from-bank.
--
-- Deliberately NOT here: the answer_type CHECK only allows single|multiple, and
-- the options CHECK requires 2..8 options. A genuine 'numerical' or 'written'
-- answer would need both constraints REPLACED (a drop), so those types are not
-- introduced by this migration and the UI only offers the two that exist.
--
-- Idempotent and additive only: IF NOT EXISTS everywhere, a backfill that only
-- touches NULL fingerprints, partial indexes. Nothing is dropped, so re-running
-- is a no-op.
-- ============================================================================

BEGIN;

ALTER TABLE assessment_questions
  ADD COLUMN IF NOT EXISTS is_shared BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS section_name VARCHAR(80),
  ADD COLUMN IF NOT EXISTS sort_order INTEGER,
  ADD COLUMN IF NOT EXISTS origin_question_id INTEGER REFERENCES assessment_questions(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS text_fingerprint CHAR(32);

COMMENT ON COLUMN assessment_questions.is_shared IS
  'Teacher opted this bank item in to institute-wide reuse. Tenant-scoped: it is visible to other teachers of the SAME tenant only, and only while the item is still in the bank (assessment_id IS NULL).';
COMMENT ON COLUMN assessment_questions.section_name IS
  'Free-text section label inside a paper (Section A, Physics, Numericals…). NULL = ungrouped.';
COMMENT ON COLUMN assessment_questions.sort_order IS
  'Position inside the paper the question belongs to. NULL falls back to id, so papers composed before this column keep their old order.';
COMMENT ON COLUMN assessment_questions.origin_question_id IS
  'When this row is a copy of a bank item made while composing a paper, the bank item it came from. The bank item itself is never moved or consumed.';
COMMENT ON COLUMN assessment_questions.text_fingerprint IS
  'md5 of the question text with case folded and runs of whitespace collapsed. Duplicate guard only, never a unique constraint: two institutes may legitimately want the same sentence twice.';

-- Backfill existing rows only; a re-run matches nothing.
UPDATE assessment_questions
   SET text_fingerprint = md5(lower(regexp_replace(question_text, '\s+', ' ', 'g')))
 WHERE text_fingerprint IS NULL;

-- The browse path the picker uses: tenant, bank-or-paper, then the facets.
CREATE INDEX IF NOT EXISTS idx_aq_bank_browse
  ON assessment_questions (tenant_id, assessment_id, subject, chapter, difficulty);
CREATE INDEX IF NOT EXISTS idx_aq_bank_type
  ON assessment_questions (tenant_id, assessment_id, answer_type);
CREATE INDEX IF NOT EXISTS idx_aq_shared
  ON assessment_questions (tenant_id, is_shared)
 WHERE assessment_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_aq_fingerprint
  ON assessment_questions (tenant_id, text_fingerprint);
CREATE INDEX IF NOT EXISTS idx_aq_origin
  ON assessment_questions (origin_question_id)
 WHERE origin_question_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_aq_paper_order
  ON assessment_questions (assessment_id, sort_order, id);

COMMIT;
