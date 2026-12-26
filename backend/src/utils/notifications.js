const pool = require('../config/database');
const { getIo } = require('./socketInstance');

/**
 * Create a notification for a user and emit via socket if online
 */
exports.createNotification = async ({ userId, title, message, type = 'info', autoEmail = true, referenceId = null, referenceType = null, tenantId = null, batchName = '' }) => {
  try {
    const res = await pool.query(
      `INSERT INTO notifications (user_id, title, message, type, reference_id, reference_type, tenant_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [userId, title, message, type, referenceId, referenceType, tenantId]
    );

    const notification = res.rows[0];

    // Every in-app notification mails too, unless the caller already owns the
    // email (notify with an explicit template) or the recipient opted out.
    if (autoEmail) {
      require('../services/activityEmail').queueActivityEmails({
        userIds: [userId], title, message, type, referenceType, tenantId, batchName,
      });
    }

    // Emit via socket
    const io = getIo();
    if (io) {
      io.to(`user-${userId}`).emit('notification', notification);
    }

    // Fire-and-forget encrypted VAPID web-push (skipped cleanly if VAPID is unconfigured)
    if (referenceType !== 'push_test' && referenceType !== 'push_fanout') {
      setImmediate(() => {
        try {
          require('../services/pushService').sendWebPushOnly({
            tenantId,
            userIds: [userId],
            title,
            message,
            tag: referenceType || undefined,
          }).catch(() => {});
        } catch { /* ignore */ }
      });
    }

    return notification;
  } catch (error) {
    console.error('[NOTIFICATION-ERROR] Failed to create notification:', error);
    return null;
  }
};

/**
 * Notify all students in a batch
 */
exports.notifyBatchStudents = async (batchId, { title, message, type = 'info', autoEmail = true, referenceId = null, referenceType = null, tenantId = null, batchName = '' }) => {
  try {
    const studentsRes = await pool.query(
      `SELECT student_id FROM batch_students WHERE batch_id = $1 AND status = 'active'`,
      [batchId]
    );

    if (studentsRes.rows.length === 0) return [];

    const userIds = studentsRes.rows.map(row => row.student_id);

    // One INSERT for the whole batch: this runs inside the class-creation HTTP request.
    const inserted = await pool.query(
      `INSERT INTO notifications (user_id, title, message, type, reference_id, reference_type, tenant_id)
       SELECT unnest($1::int[]), $2, $3, $4, $5, $6, $7
       RETURNING *`,
      [userIds, title, message, type, referenceId, referenceType, tenantId]
    );

    const io = getIo();
    if (io) {
      for (const notification of inserted.rows) {
        io.to(`user-${notification.user_id}`).emit('notification', notification);
      }
    }

    if (autoEmail) {
      require('../services/activityEmail').queueActivityEmails({
        userIds, title, message, type, referenceType, tenantId, batchName,
      });
    }

    setImmediate(() => {
      try {
        require('../services/pushService').sendWebPushOnly({
          tenantId,
          userIds,
          title,
          message,
          tag: referenceType || undefined,
        }).catch(() => {});
      } catch { /* ignore */ }
    });

    return inserted.rows;
  } catch (error) {
    console.error('[NOTIFICATION-ERROR] Failed to notify batch students:', error);
    return [];
  }
};
