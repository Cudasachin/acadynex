const express = require('express');
const router = express.Router();
const controller = require('../controllers/paymentLinkController');

// PUBLIC by design: whoever holds the token pays. The token is 192 bits of
// randomness, bound to one student/batch/amount, expiring, and grants no
// product access. Nothing here reads or writes outside that link.
router.get('/:token', controller.publicInfo);
router.post('/:token/order', controller.createOrder);
router.post('/:token/verify', controller.verify);

module.exports = router;
