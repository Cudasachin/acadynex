const express = require('express');
const router = express.Router();

// Every primary key in this schema is an integer. A non-numeric id is a
// malformed request, not a server fault: guard it here so it answers 404
// instead of failing a Postgres integer cast and returning 500.
const { numericIdParam } = require('../utils/params');

router.param('recordingId', numericIdParam('recordingId'));
router.param('batchId', numericIdParam('batchId'));
router.param('classId', numericIdParam('classId'));
router.param('courseId', numericIdParam('courseId'));
router.param('bookmarkId', numericIdParam('bookmarkId'));

const recordingController = require('../controllers/recordingController');
const { auth, authorize, requirePermission } = require('../middleware/auth');
const upload = require('../middleware/upload');

// Get ALL recordings (admin only)
router.get('/all', auth, authorize('admin', 'sub_admin', 'channel_partner'), recordingController.getAllRecordings);

// Process specific recording manually (admin only)
router.post('/:recordingId/process', auth, authorize('admin', 'sub_admin'), recordingController.processRecording);

// Purge expired recordings immediately (admin only)
router.post('/purge-expired', auth, authorize('admin', 'sub_admin'), requirePermission('recordings', 'write'), recordingController.purgeExpiredRecordings);

// Reconcile recording rows against the meeting server (admin only).
// Declared before /:recordingId/download so the literal path always wins.
router.post('/sync', auth, authorize('admin', 'sub_admin'), requirePermission('recordings', 'write'), recordingController.syncRecordings);

// Get recordings for a batch (students/admin only - last 2 classes)
router.get('/batch/:batchId', auth, recordingController.getBatchRecordings);

// Recording status for a live class (plugNmeet auto-records; no start/stop API)
router.get('/class/:classId/status', auth, recordingController.getClassRecordingStatus);

// Get recordings for a class
router.get('/class/:classId', auth, recordingController.getClassRecordings);

// Phase 8 #3 — engagement reports for a class (plugNmeet analytics artifacts).
// Declared with the other literal `class/` paths so `:classId` stays numeric
// (router.param above) and nothing here is shadowed by /:recordingId/*.
router.get('/class/:classId/artifacts', auth, recordingController.getClassArtifacts);

// Download one engagement report; authorization happens against the room the
// artifact belongs to, not against an id the caller supplies.
router.get('/artifacts/:artifactId/download', auth, recordingController.downloadArtifact);

// Get recordings for a course
router.get('/course/:courseId', auth, recordingController.getCourseRecordings);

// Download recording
router.get('/:recordingId/download', auth, recordingController.downloadRecording);

// Delete recording
router.delete('/:recordingId', auth, authorize('admin', 'sub_admin'), requirePermission('recordings', 'write'), recordingController.deleteRecording);

// ============================================
// RECORDING BOOKMARKS & TIMESTAMP NOTES
// ============================================
router.get('/:recordingId/bookmarks', auth, recordingController.getRecordingBookmarks);
router.post('/:recordingId/bookmarks', auth, recordingController.createRecordingBookmark);
router.put('/bookmarks/:bookmarkId', auth, recordingController.updateRecordingBookmark);
router.delete('/bookmarks/:bookmarkId', auth, recordingController.deleteRecordingBookmark);

module.exports = router;

