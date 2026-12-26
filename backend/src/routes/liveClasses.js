const express = require('express');
const router = express.Router();

// Every primary key in this schema is an integer. A non-numeric id is a
// malformed request, not a server fault: guard it here so it answers 404
// instead of failing a Postgres integer cast and returning 500.
const { numericIdParam } = require('../utils/params');

router.param('id', numericIdParam('id'));

const liveClassController = require('../controllers/liveClassController');
const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { meetingJoinLimiter, pollReactionLimiter } = require('../middleware/security');

router.get('/', auth, liveClassController.getAllClasses);

// Today's agenda, scoped by role in the query. Declared before `/:id` so the
// literal path wins.
router.get('/today', auth, liveClassController.todayClasses);
// Must stay above any '/:id' route: 'conflicts' would otherwise be read as an id.
router.get('/conflicts', auth, liveClassController.findScheduleConflicts);
router.get('/my-classes', auth, liveClassController.getMyClasses);
router.get('/teacher-classes', auth, authorize('teacher', 'admin'), liveClassController.getTeacherClasses);

// Notifications (MUST be defined before /:id routes)
router.get('/notifications', auth, liveClassController.getNotifications);
router.post('/notifications/:id/read', auth, liveClassController.markNotificationRead);
router.post('/notifications/read-all', auth, liveClassController.markAllNotificationsRead);

router.get('/:id', auth, liveClassController.getClassById);
router.post('/:id/join', auth, meetingJoinLimiter, liveClassController.joinClass);
router.post('/:id/end', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('live_classes', 'write'), liveClassController.endClass);
router.post('/:id/leave', auth, liveClassController.leaveClass);
// Roll call. Guarded inside the handler (instructor-or-admin, same tenant, not a
// future session) because the check needs the class row, not just the role.
router.post('/:id/attendance', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('live_classes', 'write'), liveClassController.saveAttendance);
router.post('/:id/heartbeat', auth, meetingJoinLimiter, liveClassController.heartbeat);

// Live polls (Phase 8 #5) — the LMS pushes a poll into the running room and
// plugNmeet's own client handles voting, closing and publishing the results.
// Ownership (instructor of THIS class, or tenant admin) is checked in the
// handler against the class row, like /attendance above.
router.post('/:id/polls', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('live_classes', 'write'), pollReactionLimiter, liveClassController.createClassPoll);

// Recording is owned end-to-end by plugNmeet: rooms are created with
// `recordingFeatures.enableAutoCloudRecording`, the teacher joining starts the
// cloud recorder, and ending the room finalises it. There is deliberately no
// start/stop endpoint — the old `/stop-recording` route bypassed the provider
// abstraction, so under plugNmeet it no-opped while still replying { ok: true }.
// Recording status for the UI lives at GET /api/recordings/class/:classId.

// Teacher routes
router.post('/', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('live_classes', 'write'), liveClassController.createClass);
router.put('/:id', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('live_classes', 'write'), liveClassController.updateClass);
router.delete('/:id', auth, authorize('teacher', 'admin', 'sub_admin'), requireManagerPermission('live_classes', 'write'), liveClassController.deleteClass);

module.exports = router;
