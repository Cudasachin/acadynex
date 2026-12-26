const express = require('express');
const router = express.Router();
const demoRequestController = require('../controllers/demoRequestController');
const { auth, authorize, requirePermission, requireAdminOnly } = require('../middleware/auth');
const { publicFormLimiter, demoEmailLimiter } = require('../middleware/security');

// Public routes
router.post('/', publicFormLimiter, demoEmailLimiter, demoRequestController.createDemoRequest);
// Staff-entered walk-in leads. Same handler, but authentication lets it use the
// caller's tenant instead of the public tenant-1 fallback.
router.post(
  '/manual',
  auth,
  authorize('admin', 'sub_admin'),
  requirePermission('demo_requests', 'write'),
  demoRequestController.createDemoRequest
);

// Demo feedback (authenticated user - demo student submits)
router.post('/feedback', auth, async (req, res) => {
  try {
    const { rating, ready_to_join, need_different_teacher, notes } = req.body;
    if (!rating) return res.status(400).json({ error: 'Rating is required' });

    const pool = require('../config/database');
    // `demo_requests` carries tenant_id (011_tenancy.sql). A demo account's own
    // institute is the only one whose lead record it may write to; both the
    // id match and the email fallback are pinned to it, because email is
    // globally unique but a *lead* row with the same address can exist in more
    // than one institute.
    const { tenantIdOf } = require('../middleware/scope');
    const tenant = tenantIdOf(req.user);

    // Find the demo request for this user
    const result = await pool.query(
      `UPDATE demo_requests
       SET feedback_rating = $1,
           feedback_ready_to_join = $2,
           feedback_need_different_teacher = $3,
           feedback_notes = $4,
           feedback_submitted_at = NOW()
       WHERE demo_user_id = $5 AND tenant_id = $6
       RETURNING id`,
      [rating, ready_to_join || null, need_different_teacher || null, notes || null, req.user.id, tenant]
    );

    if (result.rows.length === 0) {
      // Fallback: match by email on the newest eligible request. PostgreSQL has
      // no `UPDATE ... ORDER BY ... LIMIT`, so the target row is picked in a
      // subquery — the previous statement threw on every call here.
      const fallback = await pool.query(
        `UPDATE demo_requests
         SET feedback_rating = $1,
             feedback_ready_to_join = $2,
             feedback_need_different_teacher = $3,
             feedback_notes = $4,
             feedback_submitted_at = NOW()
         WHERE id = (
           SELECT id FROM demo_requests
            WHERE email = $5 AND tenant_id = $6
              AND status IN ('approved','scheduled','demo_taken')
            ORDER BY created_at DESC
            LIMIT 1
         )
         RETURNING id`,
        [rating, ready_to_join || null, need_different_teacher || null, notes || null, req.user.email, tenant]
      );

      // Nothing matched in this institute: say the same thing a missing row
      // would say, and do not report success on a write that never happened.
      if (fallback.rows.length === 0) {
        return res.status(404).json({ error: 'No demo session found for this account' });
      }
    }

    res.json({ message: 'Feedback submitted successfully' });
  } catch (err) {
    console.error('Feedback error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Protected routes
router.get('/demo-dashboard', auth, demoRequestController.getDemoDashboard);
router.get('/available-teachers', auth, authorize('admin'), demoRequestController.getAvailableTeachers);
router.get('/teacher-demo-batches', auth, authorize('teacher', 'admin'), demoRequestController.getTeacherDemoBatches);

// ── Tenant gate on every :id route ───────────────────────────────────────────
// approve / reject / reschedule / schedule-with-batch / mark-taken / notes /
// mark-converted / delete all addressed `demo_requests WHERE id = $1` with no
// tenant predicate, so institute B could reschedule, rewrite notes on, or
// delete institute A's lead. Fixed once at the edge instead of nine times in the
// controller: the row is loaded, its tenant compared, and a foreign id answers
// exactly like a missing one.
const { assertSameTenant } = require('../middleware/scope');
const scopeDemoRequestToTenant = async (req, res, next) => {
  try {
    const pool = require('../config/database');
    const found = await pool.query(
      'SELECT id, tenant_id FROM demo_requests WHERE id = $1 AND deleted_at IS NULL',
      [req.params.id]
    );
    const check = assertSameTenant(req, found.rows[0]);
    if (!check.ok) {
      return res.status(check.status).json({ error: check.error });
    }
    req.demoRequest = found.rows[0];
    next();
  } catch (err) {
    console.error('Demo request tenant scope error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
};

const scoped = [auth, authorize('admin', 'sub_admin'), scopeDemoRequestToTenant];

// ── Read routes: admins, sub-admins AND channel partners ────────────────────
//
// The channel-partner scoping in getAllDemoRequests (an EXISTS over
// channel_partner_batches) existed but was DEAD: this route was
// authorize('admin','sub_admin'), so a partner could never call it. A
// franchise partner's entire job is to sell into their own batches, and every
// competitor CRM gives them exactly that view — the leads for their batches
// and nothing else.
//
// The controller already filters partner rows to batches assigned to them via
// channel_partner_batches, so enabling the role does not widen access beyond
// what that mapping already grants.
const readable = [auth, authorize('admin', 'sub_admin', 'channel_partner')];

// Admin only routes
router.get('/', ...readable, demoRequestController.getAllDemoRequests);
router.get('/:id/timeline', ...readable, scopeDemoRequestToTenant, demoRequestController.getLeadTimeline);
router.post('/:id/assign', ...scoped, requirePermission('demo_requests', 'write'), demoRequestController.assignLead);
router.get('/scheduled', auth, authorize('admin', 'sub_admin'), demoRequestController.getScheduledDemos);
// The funnel aggregates the WHOLE institute, so it is not a partner view — a
// partner sees the leads for their own batches (the list route), never the
// institute's total conversion numbers.
router.get('/funnel', auth, authorize('admin', 'sub_admin'), demoRequestController.getFunnelAnalytics);
router.post('/:id/approve', ...scoped, requirePermission('demo_requests', 'write'), demoRequestController.approveDemoRequest);
router.post('/:id/reject', ...scoped, requirePermission('demo_requests', 'write'), demoRequestController.rejectDemoRequest);
router.post('/:id/reschedule', ...scoped, requirePermission('demo_requests', 'write'), demoRequestController.rescheduleDemo);
router.post('/:id/schedule-with-batch', ...scoped, requirePermission('demo_requests', 'write'), demoRequestController.scheduleDemoWithBatch);
router.post('/:id/mark-taken', ...scoped, requirePermission('demo_requests', 'write'), demoRequestController.markDemoTaken);
router.put('/:id/notes', ...scoped, requirePermission('demo_requests', 'write'), demoRequestController.updateNotes);
router.post('/:id/mark-converted', ...scoped, requirePermission('demo_requests', 'write'), demoRequestController.markConvertedToUser);
router.delete('/:id', ...scoped, requirePermission('demo_requests', 'write'), demoRequestController.deleteDemoRequest);
// These two DELETE demo accounts and their records, so they are owner-only.
router.post('/cleanup-expired', auth, requireAdminOnly, demoRequestController.cleanupExpiredDemoAccounts);
router.post('/cleanup-old', auth, requireAdminOnly, demoRequestController.cleanupOldRequests);

module.exports = router;