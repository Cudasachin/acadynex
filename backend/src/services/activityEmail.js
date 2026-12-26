/**
 * activityEmail.js — the automatic email half of every in-app notification.
 *
 * Product rule: anything worth an in-app notification is worth an email, unless
 * the recipient switched that category off. Instead of patching fifty call
 * sites, utils/notifications.js fans out here whenever a notification row is
 * created (single user or whole batch), so every current and future notify()
 * caller mails automatically.
 *
 * Deliberately NOT requiring notificationService: that module requires utils,
 * and utils requires this one — going through the outbox table directly (the
 * same shape notifyBatch writes) keeps the graph acyclic. The drain worker
 * renders and delivers, with the normal retry/backoff and Brevo pacing.
 */

'use strict';

const pool = require('../config/database');
const { emailAllowedFor } = require('../email/preferences');

// referenceType wins over the free-form notification type: callers set it when
// they know what the notification is about, and it picks both the preference
// category and the deep link the mail's button opens.
const ROUTES = {
  assignment: { category: 'academic', path: '/dashboard/assignments', label: 'Open assignments' },
  assignment_due: { category: 'academic', path: '/dashboard/assignments', label: 'Open assignments' },
  assessment: { category: 'academic', path: '/dashboard/tests', label: 'Open tests' },
  test: { category: 'academic', path: '/dashboard/tests', label: 'Open tests' },
  result: { category: 'academic', path: '/dashboard/tests', label: 'View results' },
  study_material: { category: 'academic', path: '/dashboard/study-materials', label: 'Open study materials' },
  h5p: { category: 'academic', path: '/dashboard/h5p', label: 'Open interactive content' },
  h5p_content: { category: 'academic', path: '/dashboard/h5p', label: 'Open interactive content' },
  class: { category: 'academic', path: '/dashboard/classes', label: 'Open live classes' },
  live_class: { category: 'academic', path: '/dashboard/classes', label: 'Open live classes' },
  doubt: { category: 'academic', path: '/dashboard/doubts', label: 'Open doubts' },
  announcement: { category: 'announcement', path: '/dashboard', label: 'Open my portal' },
  notice: { category: 'announcement', path: '/dashboard', label: 'Open my portal' },
  payment: { category: 'fee', path: '/dashboard/my-payments', label: 'Open my payments' },
  fee: { category: 'fee', path: '/dashboard/my-payments', label: 'Open my payments' },
  default: { category: 'announcement', path: '/dashboard', label: 'Open my portal' },
};

function routeFor(type, referenceType) {
  return ROUTES[referenceType] || ROUTES[type] || ROUTES.default;
}

const CHUNK = 200;

/**
 * Queue one activity mail per recipient. Never throws: a mail failure must not
 * fail the action that produced the notification.
 *
 * @param {{userIds?: number[], batchId?: number, title: string, message: string,
 *          type?: string, referenceType?: string, tenantId?: number,
 *          batchName?: string}} opts
 * @returns {Promise<{queued: number, suppressed: number}>}
 */
async function queueActivityEmails({
  userIds = null,
  batchId = null,
  title,
  message,
  type = 'info',
  referenceType = null,
  tenantId = null,
  batchName = '',
}) {
  try {
    if (!title && !message) return { queued: 0, suppressed: 0 };

    let recipients;
    if (Array.isArray(userIds) && userIds.length) {
      const r = await pool.query(
        `SELECT id, name, email, tenant_id FROM users
          WHERE id = ANY($1::int[]) AND deleted_at IS NULL
            AND email IS NOT NULL AND email <> ''`,
        [userIds]
      );
      recipients = r.rows;
    } else if (batchId) {
      const r = await pool.query(
        `SELECT u.id, u.name, u.email, u.tenant_id
           FROM batch_students bs JOIN users u ON u.id = bs.student_id
          WHERE bs.batch_id = $1 AND bs.status = 'active' AND u.deleted_at IS NULL
            AND u.email IS NOT NULL AND u.email <> ''`,
        [batchId]
      );
      recipients = r.rows;
    } else {
      return { queued: 0, suppressed: 0 };
    }
    if (recipients.length === 0) return { queued: 0, suppressed: 0 };

    const route = routeFor(type, referenceType);
    const category = route.category;
    const ids = recipients.map((u) => u.id);
    const prefRes = await pool.query(
      `SELECT user_id, enabled FROM communication_preferences
        WHERE channel = 'email' AND category = $2 AND user_id = ANY($1::int[])`,
      [ids, category]
    );
    const decided = new Map(prefRes.rows.map((r) => [r.user_id, r.enabled]));

    const prepared = recipients.map((u) => {
      const allowed = emailAllowedFor(
        category,
        decided.has(u.id) ? { [category]: decided.get(u.id) } : {}
      );
      return {
        userId: u.id,
        tenantId: Number(u.tenant_id) || Number(tenantId) || 1,
        email: u.email,
        status: allowed ? 'pending' : 'suppressed',
        payload: JSON.stringify({
          userId: u.id,
          source: 'activity_auto',
          tenantId: Number(u.tenant_id) || Number(tenantId) || 1,
          data: {
            userId: u.id,
            name: u.name,
            subject: title,
            message,
            ctaPath: route.path,
            ctaLabel: route.label,
            batchName,
          },
          ...(allowed ? {} : { reason: 'preference_disabled' }),
        }),
      };
    });

    let queued = 0;
    let suppressed = 0;
    for (let i = 0; i < prepared.length; i += CHUNK) {
      const slice = prepared.slice(i, i + CHUNK);
      const params = [];
      const tuples = slice.map((row, n) => {
        const b = n * 7;
        params.push(row.userId, row.tenantId, row.email, 'direct_message', category, row.payload, row.status);
        return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6}::jsonb, $${b + 7})`;
      });
      const res = await pool.query(
        `INSERT INTO email_outbox (user_id, tenant_id, to_address, template, category, payload, status)
         VALUES ${tuples.join(', ')} RETURNING status`,
        params
      );
      for (const r of res.rows) {
        if (r.status === 'pending') queued++;
        else suppressed++;
      }
    }
    return { queued, suppressed };
  } catch (err) {
    console.error('[ACTIVITY-EMAIL] fan-out failed (action unaffected):', err.message);
    return { queued: 0, suppressed: 0, error: err.message };
  }
}

module.exports = { queueActivityEmails, routeFor };
