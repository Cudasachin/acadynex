const express = require('express');
const router = express.Router();

// Every primary key in this schema is an integer. A non-numeric id is a
// malformed request, not a server fault: guard it here so it answers 404
// instead of failing a Postgres integer cast and returning 500.
const { numericIdParam } = require('../utils/params');

router.param('id', numericIdParam('id'));
router.param('batchId', numericIdParam('batchId'));

const announcementController = require('../controllers/announcementController');
const { auth, authorize, requirePermission } = require('../middleware/auth');
const { requireBatchScope } = require('../middleware/scope');

router.get('/my-announcements', auth, announcementController.getMyAnnouncements);
router.get('/dashboard-pinned', auth, announcementController.getDashboardPinned);
// A batch board is readable only by people IN that batch. This route carried
// `auth` alone, so any signed-in account could read any batch's notices —
// including a teacher's urgent ones — by changing the id in the URL.
router.get('/batch/:batchId', auth, requireBatchScope('batchId'), announcementController.getBatchAnnouncements);

// Admin/Sub-admin/Channel Partner/Teacher routes
router.post('/', auth, authorize('admin', 'sub_admin', 'channel_partner', 'teacher'), requirePermission('announcements', 'write'), announcementController.createAnnouncement);
router.post('/admin-note', auth, authorize('admin', 'sub_admin', 'channel_partner'), requirePermission('announcements', 'write'), announcementController.createAdminNote);
router.put('/:id', auth, authorize('admin', 'sub_admin', 'channel_partner', 'teacher'), requirePermission('announcements', 'write'), announcementController.updateAnnouncement);
router.delete('/:id', auth, authorize('admin', 'sub_admin', 'channel_partner', 'teacher'), requirePermission('announcements', 'write'), announcementController.deleteAnnouncement);

// ── Read receipts ────────────────────────────────────────────────────────────
// Recording a read is a student-side write: the audience was already proven by
// the read path that returned the notice, and the handler re-proves it against
// `batch_students` before inserting. It deliberately does NOT carry
// requirePermission('announcements','write') — that gate is for composing a
// notice, and a student must be able to acknowledge one they were shown.
router.post('/:id/read', auth, announcementController.markRead);

// Who has read what is a composer/administrative view, so it sits behind the
// same staff gate as the editor. The handler adds the row-level check: author,
// institute admin, or someone who can reach that batch's board.
router.get('/:id/receipts', auth, authorize('admin', 'sub_admin', 'channel_partner', 'teacher'), announcementController.getReceipts);

module.exports = router;
