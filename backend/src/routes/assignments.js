const express = require('express');
const router = express.Router();
const assignmentController = require('../controllers/assignmentController');
const inboxController = require('../controllers/inboxController');
const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { canAccessBatch } = require('../middleware/scope');
const pool = require('../config/database');
const upload = require('../middleware/upload');

/**
 * Enrollment check that runs BEFORE multer. Otherwise an unauthorised student
 * could push a 50 MB file onto the server's disk and only then be rejected —
 * the upload is already written by the time the controller says "no".
 */
const requireEnrolledInAssignment = async (req, res, next) => {
  try {
    const a = await pool.query('SELECT batch_id FROM assignments WHERE id = $1', [req.params.id]);
    if (!a.rows.length) return res.status(404).json({ error: 'Assignment not found' });
    if (await canAccessBatch(req.user, a.rows[0].batch_id)) return next();
    return res.status(403).json({ error: 'Not enrolled in this batch', code: 'OUT_OF_SCOPE' });
  } catch (error) {
    console.error('Assignment enrollment check failed:', error.message);
    return res.status(500).json({ error: 'Authorization check failed' });
  }
};

router.get('/my-assignments', auth, assignmentController.getMyAssignments);
router.get('/teacher-assignments', auth, authorize('teacher', 'admin'), assignmentController.getTeacherAssignments);
// The after-class queue: to grade, missing work, open doubts. Read-only.
router.get('/teacher/inbox', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('assignments', 'read'), inboxController.teacherInbox);
router.get('/course/:courseId', auth, assignmentController.getCourseAssignments);
router.get('/:id/submissions', auth, authorize('teacher', 'admin'), assignmentController.getAssignmentSubmissions);
router.post('/:id/submit', auth, requireEnrolledInAssignment, upload.assignment.any(), upload.scan, assignmentController.submitAssignment);

// Teacher routes
router.post('/', auth, authorize('teacher', 'admin'), upload.single('file'), upload.scan, assignmentController.createAssignment);
router.put('/:id', auth, authorize('teacher', 'admin'), upload.single('file'), upload.scan, assignmentController.updateAssignment);
router.delete('/:id', auth, authorize('teacher', 'admin'), assignmentController.deleteAssignment);
router.post('/submissions/:id/grade', auth, authorize('teacher', 'admin'), assignmentController.gradeAssignment);

module.exports = router;
