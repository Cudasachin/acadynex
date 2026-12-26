const express = require('express');
const router = express.Router();
const paymentController = require('../controllers/paymentController');
const { auth, authorize } = require('../middleware/auth');

// ============================================
// BATCH-BASED PAYMENT (NEW - Primary Flow)
// ============================================

// Server-computed fee quote for a variable part payment. The student sends the
// batch and the COURSE-FEE portion; the total (base + convenience fee + GST)
// is always calculated here. Must stay above /:payment_id.
router.get('/quote', auth, paymentController.getQuote);

// Create Razorpay order for batch enrollment
router.post('/create-batch-order', auth, paymentController.createBatchOrder);

// Verify batch payment and enroll student
router.post('/verify-batch', auth, paymentController.verifyBatchPayment);

// Create Razorpay order for existing installment/part payment
router.post('/create-installment-order', auth, paymentController.createInstallmentOrder);

// Verify installment/part payment and unlock classes
router.post('/verify-installment', auth, paymentController.verifyInstallmentPayment);

// ============================================
// INSTALLMENT SCHEDULE & GRACE PERIOD LOCKOUT (Next Wave)
// ============================================

// Get logged-in student's installment schedule & grace lock status
router.get('/installments/my-schedule', auth, paymentController.getMyInstallments);

// Get student installments in a batch (admin/teacher)
router.get('/batches/:batchId/students/:studentId/installments', auth, authorize('admin', 'sub_admin', 'teacher'), paymentController.getBatchStudentInstallments);

// Save or generate installment schedule for student in a batch (admin only)
router.post('/batches/:batchId/students/:studentId/installments', auth, authorize('admin', 'sub_admin'), paymentController.saveInstallmentSchedule);

// Create order for a specific scheduled installment
router.post('/installments/:installmentId/create-order', auth, paymentController.createInstallmentItemOrder);

// Verify payment for a specific scheduled installment (unlocks access)
router.post('/installments/:installmentId/verify-payment', auth, paymentController.verifyInstallmentItemPayment);

// ============================================
// LEGACY ENROLLMENT PAYMENT (kept for backward compat)
// ============================================

// Create Razorpay order for enrollment (public - no auth)
// Legacy enrollment order. Was PUBLIC, which let anyone mint arbitrary Razorpay
// orders against our live merchant account with a client-supplied amount. It is
// now authenticated, and the amount is resolved server-side from the
// enrollment the caller owns. Prefer /create-batch-order for all new flows.
router.post('/create-enrollment-order', auth, paymentController.createEnrollmentOrder);

// Create Razorpay order (legacy) — ROUTE REMOVED. No client (web, Android or
// internal) calls `/payments/create-order` or `/payments/verify`; they took the
// amount (and, for verify, the completion claim) from the request body, so they
// were pure attack surface against the live merchant account. New flows use
// create-batch-order / create-installment-order / installments/:id/create-order,
// all of which resolve the amount server-side and re-read the gateway.

// ============================================
// COMMON ROUTES
// ============================================

// Webhook (no auth required)
router.post('/webhook', paymentController.handleWebhook);

// Download/view GST fee receipt
router.get('/:id/receipt', auth, paymentController.getPaymentReceipt);

// Get payment details
router.get('/:payment_id', auth, paymentController.getPaymentDetails);

// Refund payment (admin only)
router.post('/refund', auth, authorize('admin'), paymentController.refundPayment);

module.exports = router;
