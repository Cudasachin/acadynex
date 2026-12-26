/**
 * whatsapp.js — Zero-Markup WhatsApp Admin Routes
 */

'use strict';

const express = require('express');
const router = express.Router();
const whatsappController = require('../controllers/whatsappController');
const { auth, authorize, requireAdminOnly } = require('../middleware/auth');

// Teacher broadcast sits ahead of the admin-only gate below: `router.use`
// applies only to routes registered after it, so this one keeps its own
// (wider) authorize list while everything else stays admin/sub_admin.
router.post('/batch-send', auth, authorize('admin', 'sub_admin', 'teacher'), whatsappController.sendBatchMessage);

// All endpoints require admin or sub_admin privileges
router.use(auth, authorize('admin', 'sub_admin'));

router.get('/config', whatsappController.getConfig);
// Writing the WhatsApp provider credentials/token is owner-only: authorize()
// maps sub_admin to admin, so `authorize('admin')` would not have blocked a
// manager from pointing the institute's messaging at another number.
router.post('/config', requireAdminOnly, whatsappController.updateConfig);
router.get('/logs', whatsappController.getLogs);
router.post('/test-send', authorize('admin'), whatsappController.sendTestMessage);

module.exports = router;
