/**
 * deviceAdminController.js — the staff view of student device enrolment.
 *
 * The self-service half (`/auth/devices`) lets a student manage their own
 * machines. This is the other half: an administrator needs to see the whole
 * institute at once, and specifically the one pattern that actually indicates
 * credential sharing — a single IP carrying many different student accounts.
 *
 * A per-student device cap does not catch a reseller; a shared IP does.
 *
 * Tenant-scoped on every query. Nothing here exposes a device token, hashed or
 * otherwise: staff are shown labels, counts and timestamps, never a credential.
 */

'use strict';

const pool = require('../config/database');
const { tenantIdOf } = require('../middleware/scope');
const devices = require('../services/deviceIdentity');

/**
 * POST /api/admin/device-lock/:userId/reset
 *
 * Retire every enrolled device for one student. This is the support action a
 * real institute needs — a laptop was wiped, a phone was sold, a graduate's
 * number went dead — and it is deliberately NOT the legacy `reset-device`
 * route, which only clears the old unused column.
 *
 * Signing the student out everywhere is the point: after a reset every machine
 * has to come back through a code.
 */
exports.resetStudentDevices = async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const userId = Number(req.params.userId);
    if (!Number.isInteger(userId)) return res.status(400).json({ error: 'Invalid user id' });

    const account = await pool.query(
      "SELECT id, name, role FROM users WHERE id = $1 AND tenant_id = $2 AND role = 'student'",
      [userId, tenantId]
    );
    if (account.rows.length === 0) {
      return res.status(404).json({ error: 'No such student in this institute' });
    }

    const removed = await devices.resetAllForStudent(userId, tenantId, req.user.id);

    // The student must hear about this, because the next thing they do is try
    // to sign in and be asked for a code they were never told to expect.
    const { notify } = require('../services/notificationService');
    notify({
      userId,
      title: 'All your devices were signed out',
      message: `An administrator removed every registered device from your account${req.user.name ? ` (${req.user.name})` : ''}. `
        + 'The next time you sign in we will email you a 6-digit code to confirm it is you.',
      type: 'security',
      tenantId,
    }).catch((err) => console.error('[device-reset-notify]', err.message));

    res.json({
      reset: true,
      removed,
      message: removed === 1
        ? '1 device removed. The student will be asked for a code next sign-in.'
        : `${removed} devices removed. The student will be asked for a code next sign-in.`,
    });
  } catch (error) {
    console.error('Reset student devices error:', error);
    res.status(500).json({ error: 'Could not reset that student' });
  }
};

/**
 * GET /api/admin/device-lock/health
 *
 * The device gate fails open when no channel can deliver a code, so a broken
 * mailer degrades the control instead of breaking sign-in. That is the right
 * trade, but only if somebody can see it. This is the "see it".
 */
exports.health = async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const channels = require('../services/deviceChannels');
    const status = await channels.health(tenantId);
    res.json(status);
  } catch (error) {
    console.error('Device channel health error:', error);
    res.status(500).json({ error: 'Could not check the delivery channels' });
  }
};

/**
 * GET /api/admin/device-lock/overview
 *
 * Optional `?search=` matches student name, roll number or email.
 */
exports.overview = async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const search = String(req.query.search || '').trim().replace(/[\\%_]/g, '\\$&');

    const where = search
      ? `AND (u.name ILIKE $2 ESCAPE '\\' OR u.email ILIKE $2 ESCAPE '\\' OR u.roll_number ILIKE $2 ESCAPE '\\')`
      : '';

    const students = await pool.query(
      `SELECT u.id, u.name, u.email, u.roll_number, u.is_active AS status,
              u.locked_device_id, u.device_name,
              (SELECT COUNT(*) FROM student_devices sd
                WHERE sd.user_id = u.id AND sd.tenant_id = $1 AND sd.revoked_at IS NULL)::int AS device_count,
              (SELECT MAX(sd.last_seen_at) FROM student_devices sd
                WHERE sd.user_id = u.id AND sd.tenant_id = $1 AND sd.revoked_at IS NULL) AS last_seen_at
         FROM users u
        WHERE u.role = 'student' AND u.tenant_id = $1 ${where}
        ORDER BY device_count DESC, u.name ASC
        LIMIT 500`,
      search ? [tenantId, `%${search}%`] : [tenantId]
    );

    const ids = students.rows.map((r) => r.id);
    const deviceRows = ids.length
      ? (await pool.query(
        `SELECT user_id, id, label, platform_hint, browser_hint, enrolment_source,
                first_seen_at, last_seen_at, last_ip, seen_count,
                (revoked_at IS NULL) AS active
           FROM student_devices
          WHERE tenant_id = $1 AND user_id = ANY($2::int[])
          ORDER BY user_id, last_seen_at DESC`,
        [tenantId, ids]
      )).rows
      : [];

    const byStudent = new Map();
    for (const d of deviceRows) {
      const key = Number(d.user_id);
      if (!byStudent.has(key)) byStudent.set(key, []);
      byStudent.get(key).push({
        id: d.id,
        label: d.label,
        platform: d.platform_hint,
        browser: d.browser_hint,
        source: d.enrolment_source,
        first_seen_at: d.first_seen_at,
        last_seen_at: d.last_seen_at,
        last_ip: d.last_ip,
        seen_count: d.seen_count,
        active: d.active,
      });
    }

    // The sharing signal: one IP, many students. Devices first (an enrolled
    // device that has been used from an IP shared across accounts is the real
    // case), then live sessions, which catch a sharer who has not enrolled.
    //
    // Students only. Including staff made this useless on any deployment where
    // an administrator and a student happen to sit on the same network — and a
    // signal an admin learns to ignore is worse than no signal.
    const STUDENT_ONLY = `AND u.role = 'student' AND COALESCE(u.is_demo, false) = false`;
    const sharedIps = await pool.query(
      `WITH ip_counts AS (
         SELECT sd.last_ip AS ip, sd.tenant_id, sd.user_id
           FROM student_devices sd JOIN users u ON u.id = sd.user_id
          WHERE sd.revoked_at IS NULL AND sd.last_ip IS NOT NULL AND sd.tenant_id = $1 ${STUDENT_ONLY}
         UNION
         SELECT us.ip_address, us.tenant_id, us.user_id
           FROM user_sessions us JOIN users u ON u.id = us.user_id
          WHERE us.is_active = true AND us.ip_address IS NOT NULL AND us.tenant_id = $1 ${STUDENT_ONLY}
       )
       SELECT ip, COUNT(DISTINCT user_id)::int AS user_count
         FROM ip_counts
        GROUP BY ip, tenant_id
       HAVING COUNT(DISTINCT user_id) > 1
        ORDER BY COUNT(DISTINCT user_id) DESC, ip ASC
        LIMIT 50`,
      [tenantId]
    );

    const sharedByIp = new Map();
    if (sharedIps.rows.length) {
      const ipList = sharedIps.rows.map((r) => r.ip);
      const names = await pool.query(
        `SELECT DISTINCT sub.ip, sub.user_id, sub.name, sub.roll_number FROM (
           SELECT sd.last_ip AS ip, sd.user_id, u.name, u.roll_number
             FROM student_devices sd JOIN users u ON u.id = sd.user_id
            WHERE sd.tenant_id = $1 AND sd.revoked_at IS NULL AND sd.last_ip = ANY($2::text[]) ${STUDENT_ONLY}
           UNION
           SELECT us.ip_address, us.user_id, u.name, u.roll_number
             FROM user_sessions us JOIN users u ON u.id = us.user_id
            WHERE us.tenant_id = $1 AND us.is_active = true AND us.ip_address = ANY($2::text[]) ${STUDENT_ONLY}
         ) sub`,
        [tenantId, ipList]
      );
      for (const row of names.rows) {
        const ip = row.ip;
        if (!sharedByIp.has(ip)) sharedByIp.set(ip, new Map());
        sharedByIp.get(ip).set(Number(row.user_id), {
          id: Number(row.user_id),
          name: row.name,
          roll_number: row.roll_number ?? null,
        });
      }
    }

    res.json({
      limit: devices.DEVICE_LIMIT,
      students: students.rows.map((r) => ({
        user_id: r.id,
        user_name: r.name,
        user_email: r.email,
        roll_number: r.roll_number ?? null,
        status: r.status,
        device_count: r.device_count,
        at_limit: r.device_count >= devices.DEVICE_LIMIT,
        last_seen_at: r.last_seen_at,
        // Named as legacy in the payload so the UI cannot present it as the
        // thing that currently decides sign-in. It does not.
        legacy_locked_device_id: r.locked_device_id,
        legacy_device_name: r.device_name,
        devices: byStudent.get(Number(r.id)) || [],
      })),
      shared_ips: sharedIps.rows.map((r) => ({
        ip: r.ip,
        user_count: r.user_count,
        users: [...(sharedByIp.get(r.ip)?.values() || [])],
      })),
      summary: {
        students: students.rows.length,
        at_limit: students.rows.filter((r) => r.device_count >= devices.DEVICE_LIMIT).length,
        shared_ip_groups: sharedIps.rows.length,
      },
    });
  } catch (error) {
    console.error('Device lock overview error:', error);
    res.status(500).json({ error: 'Could not load the device overview' });
  }
};

/**
 * POST /api/admin/device-lock/:userId/devices/:id/revoke
 * Staff retiring one student's device (lost or shared phone), without touching
 * the student's other machines.
 */
exports.revokeDevice = async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const userId = Number(req.params.userId);
    const deviceId = Number(req.params.id);
    if (!Number.isInteger(userId) || !Number.isInteger(deviceId)) {
      return res.status(400).json({ error: 'Invalid id' });
    }

    const removed = await devices.revokeDevice(userId, tenantId, deviceId, req.user.id);
    if (!removed) return res.status(404).json({ error: 'That device is not on that student' });

    await pool.query(
      `UPDATE user_sessions SET is_active = false
        WHERE user_id = $1
          AND device_token_hash = (SELECT token_hash FROM student_devices WHERE id = $2)`,
      [userId, deviceId]
    ).catch((err) => console.error('[admin-revoke-device-sessions]', err.message));

    res.json({ removed: true, message: 'Device removed. It will need a new code to sign in again.' });
  } catch (error) {
    console.error('Admin revoke device error:', error);
    res.status(500).json({ error: 'Could not remove that device' });
  }
};
