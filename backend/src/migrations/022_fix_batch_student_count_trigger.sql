-- ============================================================================
-- 022_fix_batch_student_count_trigger.sql
-- Ensures existing databases that already applied 000_complete_schema.sql
-- receive the `batches.student_count` column and the corrected
-- `update_batch_student_count()` trigger (which previously overwrote
-- `study_material_count` instead of `student_count`), and backfills both
-- counters from live rows.
-- ============================================================================

ALTER TABLE batches
  ADD COLUMN IF NOT EXISTS student_count INTEGER DEFAULT 0;

CREATE OR REPLACE FUNCTION update_batch_student_count()
RETURNS TRIGGER AS $$
BEGIN
    IF TG_OP = 'INSERT' AND NEW.status = 'active' THEN
        UPDATE batches SET student_count = COALESCE(student_count, 0) + 1 WHERE id = NEW.batch_id;
    ELSIF TG_OP = 'DELETE' AND OLD.status = 'active' THEN
        UPDATE batches SET student_count = GREATEST(0, COALESCE(student_count, 0) - 1) WHERE id = OLD.batch_id;
    ELSIF TG_OP = 'UPDATE' AND OLD.status != NEW.status THEN
        IF NEW.status = 'active' THEN
            UPDATE batches SET student_count = COALESCE(student_count, 0) + 1 WHERE id = NEW.batch_id;
        ELSIF OLD.status = 'active' THEN
            UPDATE batches SET student_count = GREATEST(0, COALESCE(student_count, 0) - 1) WHERE id = NEW.batch_id;
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- Backfill accurate student_count and study_material_count on existing batches
UPDATE batches b
SET student_count = COALESCE((
    SELECT COUNT(*)::int
    FROM batch_students bs
    WHERE bs.batch_id = b.id AND bs.status = 'active'
), 0),
study_material_count = COALESCE((
    SELECT COUNT(*)::int
    FROM study_materials sm
    WHERE sm.batch_id = b.id
), 0);
