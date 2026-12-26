/**
 * attendanceQr.js — the QR attendance endpoints.
 *
 * Split by WHO calls them, which is why the middleware differs per route:
 *   - a teacher (or admin) opens a session, rotates the code and closes it;
 *   - a STUDENT scans it. The scan route is `auth` only — no role gate — and it
 *     takes the student identity from req.user.id, never from the body. A scan
 *     endpoint that accepted `student_id` would let any student mark any other
 *     student present, which is the entire fraud the feature exists to stop.
 *   - a teacher may only open/close sessions for batches they teach, which is
 *     scope.js#canAccessBatch(), the same gate the live-class routes use.
 *
 * The token is returned to the teacher exactly once, in the response that also
 * carries the rendered QR. Only its SHA-256 hash is stored, so a database read
 * cannot mint a valid code.
 */

'use strict';

const express = require('express');
const router = express.Router();

const { auth, authorize, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf, canAccessBatch } = require('../middleware/scope');
const qr = require('../services/features/attendanceQr');

const positiveInt = (value, fallback = null) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
};

/** Teacher-or-admin gate for everything that CREATES attendance. */
const staffOnly = authorize('admin', 'sub_admin', 'teacher');

/** The caller must own this batch — the same rule as the live-class routes. */
async function batchOwnedBy(req, batchId) {
  if (!batchId) return false;
  return canAccessBatch(req.user, batchId);
}

// ── teacher: open / rotate / close ───────────────────────────────────────────

/**
 * POST /api/attendance-qr/sessions
 * { batch_id, class_id?, ttl_seconds?, radius_meters?, latitude?, longitude? }
 * Returns the token, a QR data URL, the PNG buffer and the expiry.
 */
router.post('/sessions', auth, staffOnly, async (req, res) => {
  try {
    const batchId = positiveInt(req.body?.batch_id, null);
    if (!batchId) return res.status(400).json({ error: 'batch_id is required' });
    if (!(await batchOwnedBy(req, batchId))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    const result = await qr.openSession({
      tenantId: tenantIdOf(req.user),
      batchId,
      classId: positiveInt(req.body?.class_id, null),
      ttlSeconds: positiveInt(req.body?.ttl_seconds, null),
      radiusMeters: req.body?.radius_meters === undefined ? null : Math.max(0, Number(req.body.radius_meters) || 0),
      latitude: req.body?.latitude,
      longitude: req.body?.longitude,
      createdBy: req.user.id,
      note: req.body?.note,
    });
    if (!result.ok) return res.status(result.status || 400).json({ error: result.error });

    // The raw token goes out once, to the screen that renders the QR. Every later
    // read of this session returns the prefix only.
    res.status(201).json({
      session_id: result.session.id,
      batch_id: result.session.batch_id,
      batch_name: result.session.batch_name,
      class_id: result.session.class_id,
      token: result.token,
      token_prefix: result.token_prefix,
      scan_url: result.scan_url,
      qr_data_url: result.qr_data_url,
      qr_png_base64: result.qr_png_bytes.toString('base64'),
      expires_at: result.expires_at,
      ttl_seconds: result.session.ttl_seconds,
      geo_required: result.geo_required,
      radius_meters: result.session.radius_meters,
      hint: 'Project this code and refresh it before it expires; one scan per student.',
    });
    return undefined;
  } catch (err) {
    console.error('[ATTENDANCE-QR] open failed:', err.message);
    return res.status(500).json({ error: 'Could not open the attendance session' });
  }
});

/**
 * GET /api/attendance-qr/sessions/:id/qr — mint a fresh token for the same
 * session, invalidating the one already on screen. The teacher's UI polls this.
 */
router.get('/sessions/:id/qr', auth, staffOnly, async (req, res) => {
  try {
    const sessionId = positiveInt(req.params.id, null);
    if (!sessionId) return res.status(400).json({ error: 'session id is required' });
    const result = await qr.rotateSession({ tenantId: tenantIdOf(req.user), sessionId });
    if (!result.ok) return res.status(result.status || 404).json({ error: result.error });
    if (!(await batchOwnedBy(req, result.session.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    if (req.query.format === 'png') {
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(result.qr_png_bytes);
      return undefined;
    }
    res.json({
      session_id: result.session.id,
      token: result.token,
      scan_url: result.scan_url,
      qr_data_url: result.qr_data_url,
      expires_at: result.expires_at,
      rotated: true,
    });
    return undefined;
  } catch (err) {
    console.error('[ATTENDANCE-QR] rotate failed:', err.message);
    return res.status(500).json({ error: 'Could not refresh the code' });
  }
});

/** GET /api/attendance-qr/sessions/:id — the session and who scanned. */
router.get('/sessions/:id', auth, staffOnly, async (req, res) => {
  try {
    const sessionId = positiveInt(req.params.id, null);
    if (!sessionId) return res.status(400).json({ error: 'session id is required' });
    const rows = await qr.sessionRoster({ tenantId: tenantIdOf(req.user), sessionId });
    if (!rows.length) return res.status(404).json({ error: 'Session not found' });
    const head = rows[0];
    if (!(await batchOwnedBy(req, head.batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    res.json({
      session: {
        id: head.session_id,
        class_id: head.class_id,
        class_title: head.class_title,
        batch_id: head.batch_id,
        batch_name: head.batch_name,
        status: head.status,
        token_prefix: head.token_prefix,
        expires_at: head.expires_at,
        scan_count: head.scan_count,
        radius_meters: head.radius_meters,
        created_at: head.created_at,
      },
      scans: rows.filter((r) => r.student_id && r.result === 'accepted').map((r) => ({
        student_id: r.student_id,
        name: r.student_name,
        roll_number: r.roll_number,
        scanned_at: r.scanned_at,
        distance_meters: r.distance_meters,
        marked: r.marked,
      })),
      rejected: rows.filter((r) => r.result === 'rejected').length,
    });
    return undefined;
  } catch (err) {
    console.error('[ATTENDANCE-QR] roster failed:', err.message);
    return res.status(500).json({ error: 'Could not read the session' });
  }
});

/** POST /api/attendance-qr/sessions/:id/close — the register is shut. */
router.post('/sessions/:id/close', auth, staffOnly, async (req, res) => {
  try {
    const sessionId = positiveInt(req.params.id, null);
    if (!sessionId) return res.status(400).json({ error: 'session id is required' });
    const existing = await qr.sessionRoster({ tenantId: tenantIdOf(req.user), sessionId });
    if (!existing.length) return res.status(404).json({ error: 'Session not found' });
    if (!(await batchOwnedBy(req, existing[0].batch_id))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    const result = await qr.closeSession({
      tenantId: tenantIdOf(req.user),
      sessionId,
      closedBy: req.user.id,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.json({ closed: true, session: result.session });
    return undefined;
  } catch (err) {
    console.error('[ATTENDANCE-QR] close failed:', err.message);
    return res.status(500).json({ error: 'Could not close the session' });
  }
});

// ── student: scan ────────────────────────────────────────────────────────────

/**
 * POST /api/attendance-qr/scan { token, latitude?, longitude? }
 * The ONLY endpoint a student needs for this feature. Identity is req.user.id;
 * anything resembling a student_id in the body is ignored rather than trusted.
 */
router.post('/scan', auth, async (req, res) => {
  try {
    const token = String(req.body?.token || '').trim();
    if (!token) return res.status(400).json({ error: 'token is required' });
    if (!qr.tokenLooksValid(token)) {
      return res.status(422).json({ error: 'That code is not a valid attendance token.', code: 'TOKEN_MALFORMED' });
    }

    const result = await qr.scan({
      tenantId: tenantIdOf(req.user),
      token,
      studentId: req.user.id,
      location: {
        latitude: req.body?.latitude,
        longitude: req.body?.longitude,
      },
      source: String(req.body?.source || 'qr').slice(0, 20),
    });

    if (!result.ok) {
      return res.status(result.status || 422).json({
        error: result.message,
        code: result.code,
        distance_m: result.distance_m ?? null,
      });
    }
    res.json({
      marked: true,
      code: result.code,
      message: result.message,
      class_id: result.class_id,
      session_id: result.session_id,
      geo_checked: result.geo_checked === true,
      distance_m: result.distance_m ?? null,
      // A scan accepted WITHOUT the location check must be visible to the
      // teacher, so the withheld-location case is not silently "fine".
      geo_skipped: result.code === 'ACCEPTED_LOCATION_WITHHELD' ? 'location_withheld'
        : result.code === 'ACCEPTED_NO_ROOM_LOCATION' ? 'room_location_missing' : null,
    });
    return undefined;
  } catch (err) {
    console.error('[ATTENDANCE-QR] scan failed:', err.message);
    return res.status(500).json({ error: 'Could not record your attendance. Try again in a moment.' });
  }
});

/**
 * POST /api/attendance-qr/sweep — expire stale open sessions. Manual mirror of
 * the cron body so an operator can run it without waiting for the tick.
 */
router.post('/sweep', auth, authorize('admin', 'sub_admin'), requireManagerPermission('attendance', 'write'), async (req, res) => {
  try {
    const result = await qr.expireStaleSessions();
    res.json(result);
    return undefined;
  } catch (err) {
    console.error('[ATTENDANCE-QR] sweep failed:', err.message);
    return res.status(500).json({ error: 'Could not sweep expired sessions' });
  }
});

module.exports = router;
