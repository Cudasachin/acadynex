const express = require('express');
const router = express.Router();

// Every primary key in this schema is an integer. A non-numeric id is a
// malformed request, not a server fault: guard it here so it answers 404
// instead of failing a Postgres integer cast and returning 500.
const { numericIdParam } = require('../utils/params');

router.param('batch_id', numericIdParam('batch_id'));
router.param('batch_student_id', numericIdParam('batch_student_id'));
router.param('live_class_id', numericIdParam('live_class_id'));

const classUnitController = require('../controllers/classUnitController');
const { auth, authorize } = require('../middleware/auth');
const { requireBatchStudentScope, requireBatchScope } = require('../middleware/scope');

// Consume a class unit (called after class completion)
router.post('/consume', auth, authorize('admin', 'teacher'), classUnitController.consumeUnit);

// Get unit status for a batch student — was `auth` only, so any logged-in
// account could read any other student's credit balance by changing the id.
router.get('/status/:batch_student_id', auth, requireBatchStudentScope(), classUnitController.getUnitStatus);

// Get unit status for student's own batch
router.get('/my-batch/:batch_id', auth, requireBatchScope('batch_id'), classUnitController.getStudentBatchUnitStatus);

// Add units after payment
router.post('/add', auth, authorize('admin'), classUnitController.addUnits);

// Check if student can join a class
router.get('/check-access/:batch_id/:live_class_id', auth, requireBatchScope('batch_id'), classUnitController.checkClassAccess);

// Get consumption history
router.get('/history/:batch_student_id', auth, requireBatchStudentScope(), classUnitController.getConsumptionHistory);

module.exports = router;
