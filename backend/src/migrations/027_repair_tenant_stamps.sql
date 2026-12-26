-- 027_repair_tenant_stamps.sql
-- Repair rows created by the old code paths that omitted tenant_id.
--
-- 011 made tenant_id NOT NULL DEFAULT 1. Several inserts (payments, classes,
-- assessments, demo provisioning, batch memberships) did not write the column,
-- so a tenant-2 row silently landed in tenant 1. The 2026-10-20 pass fixed the
-- writes; this migration fixes the rows that already exist, or the new strict
-- predicates would lock a tenant-2 teacher/student out of their own data.
--
-- SAFETY RULE: only a row currently stamped 1 whose PARENT belongs to another
-- tenant is changed. Deliberate tenant-1 rows and any already-correct rows are
-- untouched, so this is a repair, not a re-ownership of live data.

BEGIN;

-- Demo users: the lead knows which institute requested the trial.
UPDATE users u
   SET tenant_id = dr.tenant_id
  FROM demo_requests dr
 WHERE dr.demo_user_id = u.id
   AND u.tenant_id = 1
   AND dr.tenant_id <> 1;

-- Batch memberships and teacher links follow their batch.
UPDATE batch_students bs
   SET tenant_id = b.tenant_id
  FROM batches b
 WHERE bs.batch_id = b.id
   AND bs.tenant_id = 1
   AND b.tenant_id <> 1;

UPDATE batch_teachers bt
   SET tenant_id = b.tenant_id
  FROM batches b
 WHERE bt.batch_id = b.id
   AND bt.tenant_id = 1
   AND b.tenant_id <> 1;

-- Classes: batch first, then the instructor for batch-less classes.
UPDATE live_classes lc
   SET tenant_id = b.tenant_id
  FROM batches b
 WHERE lc.batch_id = b.id
   AND lc.tenant_id = 1
   AND b.tenant_id <> 1;

UPDATE live_classes lc
   SET tenant_id = u.tenant_id
  FROM users u
 WHERE lc.instructor_id = u.id
   AND lc.tenant_id = 1
   AND u.tenant_id <> 1;

-- The course id was never written by createClass, so the course-recordings
-- endpoint had nothing to join on. Backfill it from the batch, which is the
-- authoritative course link.
UPDATE live_classes lc
   SET course_id = b.course_id
  FROM batches b
 WHERE lc.batch_id = b.id
   AND lc.course_id IS NULL
   AND b.course_id IS NOT NULL;

UPDATE class_participants cp
   SET tenant_id = lc.tenant_id
  FROM live_classes lc
 WHERE cp.class_id = lc.id
   AND cp.tenant_id = 1
   AND lc.tenant_id <> 1;

UPDATE class_unit_consumption cuc
   SET tenant_id = bs.tenant_id
  FROM batch_students bs
 WHERE cuc.batch_student_id = bs.id
   AND cuc.tenant_id = 1
   AND bs.tenant_id <> 1;

UPDATE class_recordings cr
   SET tenant_id = lc.tenant_id
  FROM live_classes lc
 WHERE cr.class_id = lc.id
   AND cr.tenant_id = 1
   AND lc.tenant_id <> 1;

-- Assessments and everything hanging off them.
UPDATE assessments a
   SET tenant_id = b.tenant_id
  FROM batches b
 WHERE a.batch_id = b.id
   AND a.tenant_id = 1
   AND b.tenant_id <> 1;

UPDATE assessment_questions q
   SET tenant_id = a.tenant_id
  FROM assessments a
 WHERE q.assessment_id = a.id
   AND q.tenant_id = 1
   AND a.tenant_id <> 1;

UPDATE assessment_questions q
   SET tenant_id = b.tenant_id
  FROM batches b
 WHERE q.assessment_id IS NULL
   AND q.batch_id = b.id
   AND q.tenant_id = 1
   AND b.tenant_id <> 1;

UPDATE assessment_attempts at
   SET tenant_id = a.tenant_id
  FROM assessments a
 WHERE at.assessment_id = a.id
   AND at.tenant_id = 1
   AND a.tenant_id <> 1;

UPDATE attempt_responses ar
   SET tenant_id = at.tenant_id
  FROM assessment_attempts at
 WHERE ar.attempt_id = at.id
   AND ar.tenant_id = 1
   AND at.tenant_id <> 1;

UPDATE assessment_results r
   SET tenant_id = a.tenant_id
  FROM assessments a
 WHERE r.assessment_id = a.id
   AND r.tenant_id = 1
   AND a.tenant_id <> 1;

-- Money.
UPDATE payments p
   SET tenant_id = b.tenant_id
  FROM batches b
 WHERE p.batch_id = b.id
   AND p.tenant_id = 1
   AND b.tenant_id <> 1;

UPDATE payments p
   SET tenant_id = u.tenant_id
  FROM users u
 WHERE p.user_id = u.id
   AND p.tenant_id = 1
   AND u.tenant_id <> 1;

UPDATE fee_installments fi
   SET tenant_id = b.tenant_id
  FROM batches b
 WHERE fi.batch_id = b.id
   AND fi.tenant_id = 1
   AND b.tenant_id <> 1;

UPDATE unit_adjustments ua
   SET tenant_id = b.tenant_id
  FROM batches b
 WHERE ua.batch_id = b.id
   AND ua.tenant_id = 1
   AND b.tenant_id <> 1;

UPDATE enrollments e
   SET tenant_id = u.tenant_id
  FROM users u
 WHERE e.user_id = u.id
   AND e.tenant_id = 1
   AND u.tenant_id <> 1;

-- Communication and course material that hangs off a batch.
UPDATE assignments a
   SET tenant_id = b.tenant_id
  FROM batches b
 WHERE a.batch_id = b.id
   AND a.tenant_id = 1
   AND b.tenant_id <> 1;

UPDATE assignment_submissions s
   SET tenant_id = a.tenant_id
  FROM assignments a
 WHERE s.assignment_id = a.id
   AND s.tenant_id = 1
   AND a.tenant_id <> 1;

UPDATE study_materials m
   SET tenant_id = b.tenant_id
  FROM batches b
 WHERE m.batch_id = b.id
   AND m.tenant_id = 1
   AND b.tenant_id <> 1;

UPDATE batch_doubts d
   SET tenant_id = b.tenant_id
  FROM batches b
 WHERE d.batch_id = b.id
   AND d.tenant_id = 1
   AND b.tenant_id <> 1;

UPDATE batch_doubt_answers a
   SET tenant_id = d.tenant_id
  FROM batch_doubts d
 WHERE a.doubt_id = d.id
   AND a.tenant_id = 1
   AND d.tenant_id <> 1;

UPDATE notifications n
   SET tenant_id = u.tenant_id
  FROM users u
 WHERE n.user_id = u.id
   AND n.tenant_id = 1
   AND u.tenant_id <> 1;

-- Attendance QR rows (sessions exist only from 016 onward).
UPDATE attendance_qr_sessions qs
   SET tenant_id = b.tenant_id
  FROM batches b
 WHERE qs.batch_id = b.id
   AND qs.tenant_id = 1
   AND b.tenant_id <> 1;

UPDATE attendance_qr_scans qr
   SET tenant_id = qs.tenant_id
  FROM attendance_qr_sessions qs
 WHERE qr.session_id = qs.id
   AND qr.tenant_id = 1
   AND qs.tenant_id <> 1;

COMMIT;
