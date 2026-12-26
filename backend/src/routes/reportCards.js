/**
 * reportCards.js — configurable report-card templates, computed cards and
 * auditable teacher overrides.
 *
 * Role gates live at the edge (staff only); batch authorization lives in the
 * controller through scope.js#canAccessBatch, because the batch id comes from
 * both the URL and the request body.
 */

'use strict';

const express = require('express');
const router = express.Router();

const controller = require('../controllers/reportCardController');
const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { numericIdParam } = require('../utils/params');

router.param('batchId', numericIdParam('batchId'));
router.param('studentId', numericIdParam('studentId'));

const staffOnly = authorize('teacher', 'admin', 'sub_admin');

// Template reads/writes. The batch is optional only for admins reading the
// tenant default; the controller enforces that distinction.
router.get('/templates', auth, staffOnly, requireManagerPermission('report_cards', 'read'), controller.getTemplate);
router.put('/templates', auth, staffOnly, requireManagerPermission('report_cards', 'write'), controller.saveTemplate);
router.delete('/templates', auth, staffOnly, requireManagerPermission('report_cards', 'write'), controller.deleteTemplate);

// Computed cards and teacher overrides.
router.get('/batch/:batchId', auth, staffOnly, requireManagerPermission('report_cards', 'read'), controller.getBatchReportCards);
router.get('/batch/:batchId/students/:studentId', auth, staffOnly, requireManagerPermission('report_cards', 'read'), controller.getStudentReportCard);
router.put('/batch/:batchId/students/:studentId/override', auth, staffOnly, requireManagerPermission('report_cards', 'write'), controller.saveOverride);
router.delete('/batch/:batchId/students/:studentId/override', auth, staffOnly, requireManagerPermission('report_cards', 'write'), controller.clearOverride);

module.exports = router;
