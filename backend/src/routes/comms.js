/**
 * comms.js — communication settings, notification inbox, and template preview.
 *
 * Read routes are scoped to the caller's own rows; the only admin surface is
 * template preview, which renders without sending anything.
 */

const express = require('express');
const router = express.Router();
const pool = require('../config/database');
const { auth, authorize } = require('../middleware/auth');
const { tenantIdOf, canAccessBatch } = require('../middleware/scope');

const prefs = require('../email/preferences');
const templates = require('../email/templates');
const emailService = require('../services/emailService');

const CATEGORIES = prefs.CATEGORIES;

/** Delivery plumbing state, so the UI can say "email is not configured" honestly. */
router.get('/status', auth, (req, res) => {
  const configured = emailService.isEmailConfigured();
  res.json({
    email_configured: configured,
    transport_problem: configured ? null : emailService.configProblem(),
    whatsapp_configured: Boolean(process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID),
  });
});

/** The caller's per-category email switches. */
router.get('/preferences', auth, async (req, res) => {
  try {
    const map = await prefs.getPreferenceMap(req.user.id);
    res.json({
      channels: prefs.CHANNELS,
      preferences: CATEGORIES.map((category) => {
        const info = prefs.categoryInfo(category);
        return {
          category,
          label: info?.label || category,
          description: info?.description || '',
          blockable: Boolean(info && info.blockable),
          // emailAllowedFor() is the single suppression decision point and is
          // the ONLY thing that can answer this correctly: an unset row falls
          // back to the category default (engagement is opt-IN), so reading the
          // raw map with `!== false` showed the switch On while nothing sent.
          enabled: prefs.emailAllowedFor(category, map),
        };
      }),
    });
  } catch (error) {
    console.error('Comms preferences read error:', error);
    res.status(500).json({ error: 'Could not load your notification settings' });
  }
});

/**
 * Change one of the caller's own email switches.
 *
 * Only `blockable` categories can be turned off, and the refusal is done by
 * prefs.setPreference itself — this route must not re-implement that rule, or a
 * future category quietly becomes suppressible here first.
 */
router.put('/preferences', auth, async (req, res) => {
  try {
    const { category, enabled, channel = 'email' } = req.body || {};
    if (!category || !prefs.CATEGORIES.includes(category)) {
      return res.status(400).json({ error: 'Unknown notification category' });
    }
    if (typeof enabled !== 'boolean') {
      return res.status(400).json({ error: '`enabled` must be true or false' });
    }

    const outcome = await prefs.setPreference({
      userId: req.user.id,
      channel,
      category,
      enabled,
      consentSource: 'preference_screen',
    });

    if (outcome && outcome.ok === false) {
      return res.status(outcome.status || 400).json({ error: outcome.error || 'That category cannot be switched off' });
    }

    const map = await prefs.getPreferenceMap(req.user.id);
    res.json({
      category,
      enabled: prefs.emailAllowedFor(category, map),
      message: 'Preference saved',
    });
  } catch (error) {
    console.error('Update preference error:', error.message);
    res.status(500).json({ error: 'Could not save that preference' });
  }
});

router.patch('/preferences/:category', auth, async (req, res) => {
  try {
    const { category } = req.params;
    if (!CATEGORIES.includes(category)) {
      return res.status(400).json({ error: 'Unknown notification category' });
    }
    const info = prefs.categoryInfo(category);
    if (!info.blockable) {
      return res.status(400).json({ error: 'Account and payment messages cannot be turned off' });
    }
    if (typeof req.body?.enabled !== 'boolean') {
      return res.status(400).json({ error: 'enabled must be true or false' });
    }
    await prefs.setPreference(req.user.id, 'email', category, req.body.enabled, 'user_ui');
    res.json({ category, enabled: req.body.enabled });
  } catch (error) {
    console.error('Comms preference write error:', error);
    res.status(500).json({ error: 'Could not save that setting' });
  }
});

/** One-click unsubscribe: a signed token, not a logged-in session. */
router.get('/unsubscribe/:token', async (req, res) => {
  const userId = prefs.verifyUnsubscribeToken(req.params.token);
  if (!userId) return res.status(400).json({ error: 'This unsubscribe link is no longer valid' });
  try {
    for (const category of prefs.blockableCategories()) {
      await prefs.setPreference(userId, 'email', category, false, 'one_click_unsubscribe');
    }
    res.json({ unsubscribed: true });
  } catch (error) {
    console.error('Unsubscribe error:', error);
    res.status(500).json({ error: 'Could not process that request' });
  }
});

// ── In-app notification inbox ────────────────────────────────────────────────
router.get('/notifications', auth, async (req, res) => {
  try {
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 25));
    const before = req.query.before || null;
    const params = [req.user.id, limit];
    let where = 'user_id = $1';
    if (before) { params.push(before); where += ` AND created_at < $${params.length}`; }

    const rows = await pool.query(
      `SELECT id, type, title, message, is_read, reference_id, reference_type, created_at
         FROM notifications WHERE ${where} ORDER BY created_at DESC LIMIT $2`,
      params
    );
    const unread = await pool.query(
      'SELECT COUNT(*)::int AS c FROM notifications WHERE user_id = $1 AND is_read = false',
      [req.user.id]
    );
    res.json({
      notifications: rows.rows,
      unread_count: unread.rows[0].c,
      next_cursor: rows.rows.length === limit ? rows.rows[rows.rows.length - 1].created_at : null,
    });
  } catch (error) {
    console.error('Notification inbox error:', error);
    res.status(500).json({ error: 'Could not load notifications' });
  }
});

router.post('/notifications/:id/read', auth, async (req, res) => {
  try {
    const updated = await pool.query(
      'UPDATE notifications SET is_read = true WHERE id = $1 AND user_id = $2 RETURNING id',
      [req.params.id, req.user.id]
    );
    if (!updated.rows.length) return res.status(404).json({ error: 'Notification not found' });
    res.json({ read: true });
  } catch (error) {
    console.error('Mark notification read error:', error);
    res.status(500).json({ error: 'Could not update that notification' });
  }
});

router.post('/notifications/read-all', auth, async (req, res) => {
  try {
    const updated = await pool.query(
      'UPDATE notifications SET is_read = true WHERE user_id = $1 AND is_read = false',
      [req.user.id]
    );
    res.json({ marked: updated.rowCount || 0 });
  } catch (error) {
    console.error('Mark all read error:', error);
    res.status(500).json({ error: 'Could not update notifications' });
  }
});

// ── Admin: template review (renders, never sends) ────────────────────────────
router.get('/templates', auth, authorize('admin', 'sub_admin'), (req, res) => {
  res.json({ templates: templates.templateKeys() });
});

router.post('/templates/preview', auth, authorize('admin', 'sub_admin'), async (req, res) => {
  try {
    const { template, context } = req.body;
    if (!templates.getTemplate(template)) {
      return res.status(400).json({ error: 'Unknown email template' });
    }
    // Institute details come from the caller's tenant so a preview cannot be
    // used to read another institute's settings.
    const settings = await pool.query(
      `SELECT key, value FROM system_settings
        WHERE key LIKE 'institute_%' AND (tenant_id = $1 OR tenant_id = 1)
        ORDER BY tenant_id DESC`,
      [tenantIdOf(req.user)]
    );
    const institute = {};
    for (const row of settings.rows) institute[row.key.replace('institute_', '')] = row.value;

    const rendered = templates.renderEmail(template, { institute, ...(context || {}) });
    res.json({ template, subject: rendered.subject, html: rendered.html, text: rendered.text });
  } catch (error) {
    console.error('Template preview error:', error);
    res.status(500).json({ error: 'Could not render that template' });
  }
});

/**
 * One-click email from the roster, profile-modal, batch, payroll and payments
 * surfaces. A single click sends a complete branded mail: the default template
 * is a notice from the institute with a sensible body, and callers may pick a
 * lifecycle template (e.g. the fee reminder) instead.
 *
 * Scope: admins/sub-admins anywhere in their tenant; teachers only their own
 * batches' students or a student enrolled in one of them. Recipients always
 * resolve server-side — the browser never supplies addresses.
 */
router.post('/direct-email', auth, authorize('admin', 'sub_admin', 'teacher'), async (req, res) => {
  try {
    const { userId, batchId, subject, message, template, data } = req.body || {};
    const tenantId = tenantIdOf(req.user);
    if (!userId && !batchId) {
      return res.status(400).json({ error: 'Pick a student, a teacher or a batch to email' });
    }

    const tplKey = template && templates.getTemplate(template) ? template : 'direct_message';
    let batchName = '';
    let recipients = [];

    if (userId) {
      const r = await pool.query(
        'SELECT id, name, email, tenant_id FROM users WHERE id = $1 AND deleted_at IS NULL',
        [userId]
      );
      if (r.rows.length === 0 || Number(r.rows[0].tenant_id) !== tenantId) {
        return res.status(404).json({ error: 'Recipient not found' });
      }
      if (req.user.role === 'teacher') {
        // The teacher must share a batch with this student. (An earlier
        // revision joined batches.instructor_id, a column that does not
        // exist — every teacher single-send died the same way bulk sends did.)
        const mine = await pool.query(
          `SELECT 1 FROM batch_students bs
             JOIN batches b ON b.id = bs.batch_id
             JOIN batch_teachers bt ON bt.batch_id = bs.batch_id AND bt.teacher_id = $2
            WHERE bs.student_id = $1 AND b.tenant_id = $3 LIMIT 1`,
          [userId, req.user.id, tenantId]
        );
        if (mine.rows.length === 0) {
          return res.status(403).json({ error: 'That student is not in one of your batches' });
        }
      }
      recipients = r.rows;
    } else {
      // NOTE: batches has NO instructor_id column (assignment lives in
      // batch_teachers) — an earlier revision selected it and every batch
      // send died here with a Postgres error, which is why bulk mailing
      // never worked while single sends did. Access now goes through the
      // canonical rule like every other batch-scoped handler.
      const b = await pool.query(
        'SELECT id, name, tenant_id FROM batches WHERE id = $1',
        [batchId]
      );
      if (b.rows.length === 0 || Number(b.rows[0].tenant_id) !== tenantId) {
        return res.status(404).json({ error: 'Batch not found' });
      }
      if (!(await canAccessBatch(req.user, batchId))) {
        return res.status(403).json({ error: 'You cannot email this batch' });
      }
      batchName = b.rows[0].name;
      const r = await pool.query(
        `SELECT u.id, u.name, u.email FROM batch_students bs JOIN users u ON u.id = bs.student_id
          WHERE bs.batch_id = $1 AND bs.status = 'active' AND u.deleted_at IS NULL`,
        [batchId]
      );
      recipients = r.rows;
    }

    if (recipients.length === 0) {
      return res.status(400).json({ error: 'No active recipients for that selection' });
    }

    const { notify } = require('../services/notificationService');
    let sent = 0;
    let failed = 0;
    let suppressed = 0;

    for (const u of recipients) {
      const payload = {
        name: u.name,
        email: u.email,
        subject,
        message,
        batchName,
        instituteName: undefined,
        ...(data || {}),
      };

      // The payments surface sends the fee reminder in one click; fill the
      // installment facts server-side so the button needs no compose step.
      if (tplKey === 'overdue_installment_reminder' && payload.amountDue === undefined) {
        const inst = await pool.query(
          `SELECT amount, due_date, status, installment_number FROM fee_installments
            WHERE student_id = $1 AND paid_at IS NULL
            ORDER BY (status = 'overdue') DESC, due_date ASC LIMIT 1`,
          [u.id]
        );
        if (inst.rows.length === 0) {
          failed++;
          continue;
        }
        const row = inst.rows[0];
        payload.amountDue = Number(row.amount);
        payload.dueDate = row.due_date;
        payload.installmentLabel = `Installment ${row.installment_number}`;
        payload.overdue = row.status === 'overdue';
        payload.accessLocked = false;
        payload.payPath = '/dashboard/my-payments';
      }

      const r = await notify({
        userId: u.id,
        tenantId,
        email: {
          template: tplKey,
          to: u.email,
          sendNow: true,
          source: 'one_click_email',
          data: payload,
        },
      });
      if (!r.email || r.email.ok === false) failed++;
      else if (r.email.suppressed) suppressed++;
      else if (r.email.delivery && r.email.delivery.ok === false) failed++;
      else sent++;
    }

    res.json({ ok: failed === 0, sent, failed, suppressed, recipients: recipients.length });
  } catch (error) {
    console.error('Direct email error:', error);
    res.status(500).json({ error: 'Could not send the email' });
  }
});

module.exports = router;
