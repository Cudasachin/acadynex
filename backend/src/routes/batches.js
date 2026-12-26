const express = require('express');
const router = express.Router();

// Every primary key in this schema is an integer. A non-numeric id is a
// malformed request, not a server fault: guard it here so it answers 404
// instead of failing a Postgres integer cast and returning 500.
const { numericIdParam } = require('../utils/params');

router.param('id', numericIdParam('id'));
router.param('classId', numericIdParam('classId'));
router.param('student_id', numericIdParam('student_id'));
router.param('teacher_id', numericIdParam('teacher_id'));

const batchController = require('../controllers/batchController');
const insightController = require('../controllers/insightController');
const scheduleController = require('../controllers/scheduleController');
const { auth, authorize, requirePermission } = require('../middleware/auth');
const { requireBatchScope } = require('../middleware/scope');
const { filterContactInfo } = require('../middleware/privacy');
const pool = require('../config/database');

// ============================================
// USER-SPECIFIC ROUTES (must be before /:id to avoid conflicts)
// ============================================

// Get teacher's batches
router.get('/teacher/:teacher_id/batches', auth, batchController.getTeacherBatches);

// Get student's batches
//
// This route was `auth` only, while its sibling `/student/:student_id/payment-history`
// was scoped with canViewStudent. Any logged-in account could therefore read any
// other student's enrolments, unit balance and fee position by changing the id.
router.get('/student/:student_id/batches', auth, async (req, res, next) => {
  try {
    const { canViewStudent } = require('../middleware/scope');
    if (!(await canViewStudent(req.user, req.params.student_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    return batchController.getStudentBatches(req, res, next);
  } catch (error) {
    console.error('Student batch scope check failed:', error.message);
    return res.status(500).json({ error: 'Authorization check failed' });
  }
});

// Get student's full payment history (batch summaries + individual transactions)
router.get('/student/:student_id/payment-history', auth, async (req, res) => {
  try {
    const { student_id } = req.params;

    // This route was `auth` only: any logged-in account — including another
    // student or an expired demo user — could read anyone's fee ledger by
    // changing the id. Staff may only see students who share their batches.
    const { canViewStudent, tenantIdOf } = require('../middleware/scope');
    if (!(await canViewStudent(req.user, student_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    // The scope check above already refuses a foreign student; the predicate here
    // keeps the fee ledger itself from crossing institutes on bad membership data.
    const tenant = tenantIdOf(req.user);

    // Batch-level summary — single source of truth from batch_students
    const batchSummary = await pool.query(`
      SELECT
        b.id            AS batch_id,
        b.name          AS batch_name,
        b.total_classes,
        b.price         AS batch_price,
        b.payment_months,
        c.title         AS course_title,
        c.language,
        c.level,
        bs.payment_status,
        bs.payment_type,
        bs.total_course_price,
        bs.paid_amount,
        bs.pending_amount,
        bs.total_units,
        bs.granted_units,
        bs.remaining_units,
        bs.used_units,
        bs.access_status,
        bs.enrolled_at
      FROM batch_students bs
      JOIN batches b  ON bs.batch_id  = b.id
      JOIN courses  c ON b.course_id  = c.id
      WHERE bs.student_id = $1
        AND bs.tenant_id = $2
        AND b.tenant_id = $2
        AND bs.status NOT IN ('dropped')
        AND (b.is_demo_batch = false OR b.is_demo_batch IS NULL)
      ORDER BY b.start_date DESC
    `, [student_id, tenant]);

    // Individual transactions, plus manual credit corrections. Adjustments moved
    // out of `payments` (they were ₹0 'completed' rows that inflated payment
    // counts), so the ledger view UNIONs them back or the student would stop
    // seeing credits an admin granted them.
    const transactions = await pool.query(`
      SELECT * FROM (
        SELECT
          p.id,
          p.batch_id,
          p.amount,
          p.payment_method,
          p.payment_status,
          p.transaction_id,
          p.payment_notes,
          p.notes,
          p.total_fee,
          p.paid_amount   AS cumulative_paid,
          p.due_amount,
          p.verified_at,
          p.created_at,
          p.classes_unlocked AS delta_units,
          b.name          AS batch_name,
          c.title         AS course_title
        FROM payments p
        LEFT JOIN batches b ON p.batch_id  = b.id
        LEFT JOIN courses c ON b.course_id = c.id
        WHERE p.user_id = $1 AND p.tenant_id = $2

        UNION ALL

        SELECT
          ua.id,
          ua.batch_id,
          0::numeric      AS amount,
          'unit_adjustment' AS payment_method,
          'completed'     AS payment_status,
          NULL::varchar   AS transaction_id,
          NULL::text      AS payment_notes,
          ua.reason       AS notes,
          0::numeric      AS total_fee,
          NULL::numeric   AS cumulative_paid,
          NULL::numeric   AS due_amount,
          NULL::timestamptz AS verified_at,
          ua.created_at,
          ua.delta_units,
          b.name          AS batch_name,
          c.title         AS course_title
        FROM unit_adjustments ua
        LEFT JOIN batches b ON ua.batch_id = b.id
        LEFT JOIN courses c ON b.course_id = c.id
        WHERE ua.student_id = $1 AND ua.tenant_id = $2
      ) ledger
      ORDER BY created_at DESC
    `, [student_id, tenant]);

    res.json({
      batches:      batchSummary.rows,
      transactions: transactions.rows,
    });
  } catch (error) {
    console.error('Student payment history error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// Get available batches for enrollment (authenticated students)
router.get('/available', auth, batchController.getAvailableBatches);

// Get live batches for enrollment (authenticated students) - batches currently running
router.get('/live', auth, batchController.getLiveBatches);

// ============================================
// BATCH CRUD ROUTES
// ============================================

// Get all batches. Scoped in the query by role: a teacher gets the batches
// they are assigned to, a partner theirs, a student the ones they are enrolled
// in; admin and sub_admin get the whole tenant.
router.get('/', auth, batchController.getAllBatches);

// Get single batch. Same membership rule as the list, enforced here rather than
// in the UI: /:id was readable by any account in the tenant that knew the id.
router.get('/:id', auth, requireBatchScope('id'), batchController.getBatch);

// Get batch statistics
router.get('/:id/stats', auth, requireBatchScope('id'), batchController.getBatchStats);

// ── Weekly timetable ────────────────────────────────────────────────────────
// Reading the pattern is scoped to the cohort, so a teacher can see the
// timetable they teach. Changing it, and generating sessions from it, is an
// admin action on the cohort — the same permission that already guards create.
router.get('/:id/schedule', auth, authorize('admin', 'sub_admin', 'teacher'), requireBatchScope('id'), scheduleController.getSchedule);

router.put(
  '/:id/schedule',
  auth,
  authorize('admin', 'sub_admin'),
  requirePermission('batches', 'write'),
  scheduleController.saveSchedule
);

router.post(
  '/:id/schedule/generate',
  auth,
  authorize('admin', 'sub_admin'),
  requirePermission('batches', 'write'),
  scheduleController.generateSessions
);

// Get batch analytics (admin only)
router.get('/:id/analytics', auth, authorize('admin', 'sub_admin', 'channel_partner'), batchController.getBatchAnalytics);

// Record drawer payloads for the cohort grid and the roster.
// Same batch-scope check as the list they are opened from.
router.get('/:id/peek', auth, requireBatchScope('id'), insightController.batchPeek);
router.get('/:id/students/:student_id/peek', auth, requireBatchScope('id'), insightController.rosterPeek);

// Create batch (admin only)
router.post('/', auth, authorize('admin', 'sub_admin'), requirePermission('batches', 'write'), batchController.createBatch);

// Update batch (admin only)
router.put('/:id', auth, authorize('admin', 'sub_admin'), requirePermission('batches', 'write'), batchController.updateBatch);

// Delete batch (admin only)
router.delete('/:id', auth, authorize('admin', 'sub_admin'), requirePermission('batches', 'write'), batchController.deleteBatch);

// ============================================
// TEACHER ASSIGNMENT ROUTES
// ============================================

// Get batch teachers
//
// Was `auth` only with no batch-scope check: any logged-in account of any tenant
// could read the teacher roster (including full email addresses) of a batch it
// had no relationship with.
router.get('/:id/teachers', auth, requireBatchScope('id'), batchController.getBatchTeachers);

// Assign teacher to batch (admin only)
router.post('/:id/teachers', auth, authorize('admin', 'sub_admin'), requirePermission('batches', 'write'), batchController.assignTeacher);

// Remove teacher from batch (admin only)
router.delete('/:id/teachers/:teacher_id', auth, authorize('admin', 'sub_admin'), requirePermission('batches', 'write'), batchController.removeTeacher);

// ============================================
// STUDENT ASSIGNMENT ROUTES
// ============================================

// Get batch students
//
// Was `auth` only: any student could read the roster of any batch in their
// institute (names, enrolment status, progress). The batch-scope check limits
// it to batches the caller actually belongs to / teaches / administers.
router.get('/:id/students', auth, requireBatchScope('id'), filterContactInfo, batchController.getBatchStudents);

// Assign student to batch (admin only)
router.post('/:id/students', auth, authorize('admin', 'sub_admin'), requirePermission('batches', 'write'), batchController.assignStudent);

// Remove student from batch (admin only)
router.delete('/:id/students/:student_id', auth, authorize('admin', 'sub_admin'), requirePermission('batches', 'write'), batchController.removeStudent);

// Update student progress/status (admin, teacher)
router.put('/:id/students/:student_id', auth, authorize('admin', 'sub_admin', 'teacher'), requirePermission('batches', 'write'), batchController.updateStudentProgress);

// Update student units (admin only)
router.patch('/:id/students/:student_id/units', auth, authorize('admin', 'sub_admin'), requirePermission('batches', 'write'), batchController.updateStudentUnits);

// Visual Attendance Register (Polish 1)
//
// The register returns every enrolled student's name, email, phone and a
// per-class attendance matrix. It was `auth` only — any logged-in account,
// including a student of a different tenant, could dump the whole institute's
// roster by incrementing the batch id. Staff + batch scope + privacy masking.
router.get(
  '/:id/attendance-register',
  auth,
  authorize('admin', 'sub_admin', 'teacher'),
  requireBatchScope('id'),
  filterContactInfo,
  batchController.getBatchAttendanceRegister
);
router.post('/:id/classes/:classId/attendance-override', auth, authorize('admin', 'sub_admin', 'teacher'), requirePermission('batches', 'write'), requireBatchScope('id'), batchController.overrideAttendance);

module.exports = router;
