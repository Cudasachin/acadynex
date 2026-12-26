const express = require('express');
const router = express.Router();
const controller = require('../controllers/paymentLinkController');
const { auth, authorize } = require('../middleware/auth');
const { paymentLinkCreateLimiter } = require('../middleware/security');

// Creating or cancelling a link moves money, so it is an admin action on the
// same permission that already guards the payment ledger.
router.get('/', auth, authorize('admin', 'sub_admin'), controller.listLinks);
router.post('/', auth, authorize('admin', 'sub_admin'), paymentLinkCreateLimiter, controller.createLink);
router.post('/:id/cancel', auth, authorize('admin', 'sub_admin'), paymentLinkCreateLimiter, controller.cancelLink);

module.exports = router;
