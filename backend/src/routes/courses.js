const express = require('express');
const router = express.Router();

// Every primary key in this schema is an integer. A non-numeric id is a
// malformed request, not a server fault: guard it here so it answers 404
// instead of failing a Postgres integer cast and returning 500.
const { numericIdParam } = require('../utils/params');

router.param('id', numericIdParam('id'));

const courseController = require('../controllers/courseController');
const { auth, authorize, requirePermission } = require('../middleware/auth');

// Public route for landing page
router.get('/public', courseController.getPublicCourses);

router.get('/', auth, requirePermission('courses', 'read'), courseController.getAllCourses);
router.get('/my-courses', auth, courseController.getMyEnrolledCourses);
router.get('/:id', auth, requirePermission('courses', 'read'), courseController.getCourse);

// `/courses/:id/enroll` and `/courses/:id/progress` were removed: no client
// (web, Android or internal) ever called them, and they let any student
// self-enrol into any course and write an arbitrary, unvalidated progress
// value. Real enrolment goes through batches and the payment ledger.

// Teacher/Admin routes
router.post('/', auth, authorize('teacher', 'admin', 'sub_admin'), requirePermission('courses', 'write'), courseController.createCourse);
router.put('/:id', auth, authorize('teacher', 'admin', 'sub_admin'), requirePermission('courses', 'write'), courseController.updateCourse);
router.delete('/:id', auth, authorize('teacher', 'admin', 'sub_admin'), requirePermission('courses', 'write'), courseController.deleteCourse);

// Admin only — update course status (draft/published)
router.patch('/:id/status', auth, authorize('admin', 'sub_admin'), requirePermission('courses', 'write'), courseController.updateCourseStatus);

module.exports = router;
