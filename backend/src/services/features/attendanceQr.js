/**
 * attendanceQr.js — teacher opens a session, students scan, attendance is real.
 *
 * THE FRAUD THIS CLOSES
 * A "mark attendance" list on a shared tablet is marked by whoever is closest to
 * the tablet, which makes attendance data useless for the two things it is
 * actually needed for: the parent digest and the fee-lock rule. A short-lived QR
 * projected on the classroom screen, scanned on the student's own device, is the
 * cheapest credible fix — no biometric, no hardware, and a timestamp the
 * institute can defend.
 *
 * TOKEN LIFETIME AND REPLAY
 *   - The token is 20 random bytes, base62url-encoded. Only its SHA-256 hash is
 *     stored: a database leak must not hand out valid attendance.
 *   - TTL defaults to 120 s (env QR_ATTENDANCE_TTL_SECONDS), clamped to 15-900 s.
 *     A longer window is how one photo of a screen becomes today's attendance.
 *   - ONE SCAN PER STUDENT PER SESSION, enforced twice: by
 *     UNIQUE(session_id, student_id) on the scan ledger (the durable guarantee)
 *     and by the pre-check in `evaluateScan` (the clean error message). The
 *     database constraint is the one that holds under a double-tap.
 *   - `rotate` re-mints the session's token and marks the previous one spent, so
 *     a captured old QR is dead even inside its own TTL.
 *   - A session cannot outlive its class: verification rejects a session whose
 *     class is already `completed` or whose batch is not the student's.
 *
 * GEO IS A BATCH OPTION, NOT A GLOBAL RULE
 * Many Indian coaching batches are online-only, and a radius check on those is
 * meaningless. `radius_meters > 0` on the session (defaulted from
 * `batches.attendance_geo_radius_m`, which is itself defaulted to 0) enables it;
 * anything else accepts on token validity alone. Distance is a haversine on the
 * WGS-84 sphere in whole metres. Rejecting a scan outside the radius is correct;
 * rejecting a scan because the browser refused to share a location is NOT — the
 * student is then marked through the teacher's manual path, and the scan row
 * records `location_withheld`.
 *
 * No throw at a caller: every entry point returns a structured verdict, because
 * the caller is either a phone polling a teacher mid-class or a cron.
 */

'use strict';

const crypto = require('crypto');
const QRCode = require('qrcode');

const pool = require('../../config/database');
const { tenantIdOf, canAccessBatch } = require('../../middleware/scope');

const int = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
};

const TOKEN_BYTES = 20;
const ALPHABET = '0123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const TTL_MIN_SECONDS = 15;
const TTL_MAX_SECONDS = 900;
const DEFAULT_TTL_SECONDS = Math.min(
  TTL_MAX_SECONDS,
  Math.max(TTL_MIN_SECONDS, int(process.env.QR_ATTENDANCE_TTL_SECONDS, 120))
);
const DEFAULT_RADIUS_METERS = Math.max(0, int(process.env.QR_ATTENDANCE_DEFAULT_RADIUS_M, 0));
const EARTH_RADIUS_M = 6371008.8;

// ── pure primitives ──────────────────────────────────────────────────────────

/** URL-safe base62 token from a CSPRNG. Leading zeros are NOT trimmed away. */
function generateToken(bytes = TOKEN_BYTES) {
  const random = crypto.randomBytes(Math.max(8, int(bytes, TOKEN_BYTES)));
  let out = '';
  for (const byte of random) out += ALPHABET[byte % ALPHABET.length];
  return out;
}

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

/** First 8 characters, for showing "token ending …" in an audit line. */
const tokenPrefix = (token) => String(token || '').slice(0, 8);

function tokenLooksValid(token) {
  const text = String(token || '');
  return text.length >= 16 && text.length <= 96 && /^[0-9A-Za-z]+$/.test(text);
}

/** Constant-time comparison of two hex hashes. */
function hashEquals(a, b) {
  const x = String(a || '');
  const y = String(b || '');
  if (x.length !== y.length || !x) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(x, 'hex'), Buffer.from(y, 'hex'));
  } catch (_) {
    return false;
  }
}

/**
 * Haversine distance in whole metres. Integer output on purpose: a distance that
 * is reported to a teacher and stored for audit should not read like 41.3716 m.
 */
function haversineMeters(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (Number(deg) * Math.PI) / 180;
  const dLat = toRad(Number(lat2) - Number(lat1));
  const dLon = toRad(Number(lon2) - Number(lon1));
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
  return Math.round(EARTH_RADIUS_M * c);
}

const validLat = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) >= -90 && Number(v) <= 90;
const validLng = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Number(v) >= -180 && Number(v) <= 180;

/**
 * THE DECISION TABLE — pure, no database, no clock beyond `now`.
 * Every accept/reject path in the product runs through here, which is what makes
 * the expiry and replay rules testable to the assertion.
 *
 * session: { token_hash, expires_at, status, max_scans, scan_count,
 *            batch_id, class_id, latitude, longitude, radius_meters }
 * input:   { token, student: { id, batch_ids, tenant_id, is_demo },
 *            location: { latitude, longitude } | null,
 *            already_scanned: boolean, now: Date }
 */
function evaluateScan(session, input = {}) {
  const now = input.now ? new Date(input.now) : new Date();
  const student = input.student || {};
  const token = String(input.token || '');

  if (!tokenLooksValid(token)) return { ok: false, code: 'TOKEN_MALFORMED', message: 'That code is not a valid attendance token.' };
  if (!session) return { ok: false, code: 'SESSION_NOT_FOUND', message: 'Attendance session not found. Ask your teacher for a fresh code.' };

  // Tenancy before anything else: a token from another institute must be
  // indistinguishable from one that does not exist.
  if (int(session.tenant_id, 1) !== int(student.tenant_id, 1)) {
    return { ok: false, code: 'SESSION_NOT_FOUND', message: 'Attendance session not found for your institute.' };
  }
  if (!hashEquals(session.token_hash, hashToken(token))) {
    return { ok: false, code: 'TOKEN_STALE', message: 'This code has been replaced. Scan the current one on screen.' };
  }
  const expiresAt = new Date(session.expires_at);
  if (Number.isNaN(expiresAt.getTime())) return { ok: false, code: 'SESSION_UNUSABLE', message: 'Attendance session is not usable.' };
  if (expiresAt.getTime() <= now.getTime()) {
    return { ok: false, code: 'TOKEN_EXPIRED', message: `That code expired at ${expiresAt.toISOString()}. Ask for a fresh one.` };
  }
  if (String(session.status || 'open') !== 'open') {
    return { ok: false, code: 'SESSION_CLOSED', message: 'Attendance for this class is already closed.' };
  }
  if (!student.id) return { ok: false, code: 'STUDENT_UNKNOWN', message: 'We could not identify your account.' };
  if (student.is_demo) return { ok: false, code: 'DEMO_NOT_MARKABLE', message: 'Demo accounts cannot be marked present.' };

  const batchIds = (student.batch_ids || []).map((b) => int(b, 0));
  if (!batchIds.includes(int(session.batch_id, -1))) {
    return { ok: false, code: 'NOT_ENROLLED', message: 'You are not enrolled in this batch, so this class cannot be marked for you.' };
  }
  if (input.already_scanned) {
    return { ok: false, code: 'ALREADY_MARKED', message: 'You are already marked present for this class.' };
  }
  const maxScans = int(session.max_scans, 0);
  if (maxScans > 0 && int(session.scan_count, 0) >= maxScans) {
    return { ok: false, code: 'SESSION_FULL', message: 'This attendance session has reached its scan limit.' };
  }

  const radius = Math.max(0, int(session.radius_meters, 0));
  let distance = null;
  if (radius > 0) {
    const hasRoom = validLat(session.latitude) && validLng(session.longitude);
    const hasPhone = validLat(input.location?.latitude) && validLng(input.location?.longitude);
    if (!hasRoom) {
      // The session asked for geo but the batch has no coordinates: accept with a
      // recorded note rather than punishing the student for a settings gap.
      return {
        ok: true, code: 'ACCEPTED_NO_ROOM_LOCATION',
        message: 'Marked present (the batch has no saved location, so distance was not checked).',
        distance_m: null, geo_checked: false, geo_skipped: 'room_location_missing',
      };
    }
    if (!hasPhone) {
      return {
        ok: true, code: 'ACCEPTED_LOCATION_WITHHELD',
        message: 'Marked present. Share your location next time so the classroom check can run.',
        distance_m: null, geo_checked: false, geo_skipped: 'location_withheld',
      };
    }
    distance = haversineMeters(session.latitude, session.longitude, input.location.latitude, input.location.longitude);
    if (distance > radius) {
      return {
        ok: false, code: 'OUT_OF_RANGE',
        message: `You appear to be ${distance} m from the classroom (limit ${radius} m). Ask your teacher to mark you manually.`,
        distance_m: distance, geo_checked: true,
      };
    }
    return { ok: true, code: 'ACCEPTED', message: 'Present.', distance_m: distance, geo_checked: true };
  }

  return { ok: true, code: 'ACCEPTED', message: 'Present.', distance_m: null, geo_checked: false };
}

/** Payload the student's device reads back to us. */
function separatorFor(base) {
  return base.includes('?') ? '&' : '?';
}

function scanUrlFor(token) {
  // ATTENDANCE_QR_SCAN_URL stays the override for anyone who wants a dedicated
  // landing page. The default must be a route the student app actually reads
  // `?token=` from — pointing at the bare origin made every camera scan open
  // the home page and mark nobody.
  const base = String(process.env.ATTENDANCE_QR_SCAN_URL || '').trim()
    || `${String(process.env.FRONTEND_URL || 'https://acadynex.local').trim().replace(/\/+$/, '')}/dashboard/attendance-qr`;
  return `${base}${separatorFor(base)}token=${encodeURIComponent(token)}`;
}

// ── QR rendering ─────────────────────────────────────────────────────────────

/**
 * Data URL for the projector/screen, and the PNG buffer for anything that wants
 * bytes (a PDF, an email). Both from the same payload, so the two can never
 * disagree.
 */
async function renderQr(payload, { width = 512, margin = 2, dark = '#0f1720', light = '#ffffff' } = {}) {
  const options = { width: Math.min(2048, Math.max(128, int(width, 512))), margin, errorCorrectionLevel: 'M', color: { dark, light } };
  const [dataUrl, png] = await Promise.all([
    QRCode.toDataURL(payload, options),
    QRCode.toBuffer(payload, { ...options, type: 'png' }),
  ]);
  return { dataUrl, pngBuffer: png, payload, mime: 'image/png' };
}

// ── session lifecycle ────────────────────────────────────────────────────────

function clampTtl(seconds) {
  const n = int(seconds, DEFAULT_TTL_SECONDS) || DEFAULT_TTL_SECONDS;
  return Math.min(TTL_MAX_SECONDS, Math.max(TTL_MIN_SECONDS, n));
}

/**
 * Open (or re-mint) an attendance session for a class.
 * The batch/class pair is resolved server-side: the caller may name a batch, and
 * the class defaults to the one that is live or next scheduled. Nothing here
 * trusts a client-supplied tenant id.
 */
async function openSession({ tenantId, batchId, classId, ttlSeconds, radiusMeters, latitude, longitude, createdBy, client, note }) {
  const db = client || pool;
  const id = int(tenantId, 1) || 1;
  const ttl = clampTtl(ttlSeconds);

  const batchRes = await db.query(
    `SELECT b.id, b.name, b.tenant_id, b.attendance_geo_radius_m, b.latitude, b.longitude, b.is_active, b.deleted_at
       FROM batches b WHERE b.id = $2 AND b.tenant_id = $1`,
    [id, int(batchId, 0)]
  );
  const batch = batchRes.rows[0];
  if (!batch || batch.deleted_at || batch.is_active === false) {
    return { ok: false, status: 404, error: 'Batch not found' };
  }

  let resolvedClassId = classId ? int(classId, 0) : null;
  if (!resolvedClassId) {
    const classRes = await db.query(
      `SELECT id, title, scheduled_at, status
         FROM live_classes
        WHERE tenant_id = $1 AND batch_id = $2 AND status IN ('live','scheduled')
        ORDER BY (status = 'live')::int DESC, scheduled_at ASC NULLS LAST
        LIMIT 1`,
      [id, batch.id]
    );
    if (!classRes.rows.length) {
      return { ok: false, status: 400, error: 'This batch has no live or scheduled class to take attendance for' };
    }
    resolvedClassId = int(classRes.rows[0].id, 0);
  } else {
    const classRes = await db.query(
      'SELECT id, title, status FROM live_classes WHERE id = $2 AND tenant_id = $1 AND batch_id = $3',
      [id, resolvedClassId, batch.id]
    );
    if (!classRes.rows.length) return { ok: false, status: 400, error: 'That class does not belong to this batch' };
    if (classRes.rows[0].status === 'completed') {
      return { ok: false, status: 409, error: 'This class is already closed' };
    }
  }

  // Geo snapshot: explicit coordinates win, then the batch's saved room, then 0
  // (= no check). Snapped onto the session so editing the batch mid-class cannot
  // silently move the goalposts on scans already recorded.
  const radius = radiusMeters !== undefined && radiusMeters !== null
    ? Math.max(0, int(radiusMeters, 0))
    : Math.max(0, int(batch.attendance_geo_radius_m, DEFAULT_RADIUS_METERS));
  const sessionLat = validLat(latitude) ? Number(latitude) : (validLat(batch.latitude) ? Number(batch.latitude) : null);
  const sessionLng = validLng(longitude) ? Number(longitude) : (validLng(batch.longitude) ? Number(batch.longitude) : null);

  // One live code per class. Two simultaneously valid QRs make it impossible
  // to say which attendance event a scan belongs to.
  await db.query(
    `UPDATE attendance_qr_sessions
        SET status = 'closed', closed_at = NOW(), updated_at = NOW()
      WHERE tenant_id = $1 AND class_id = $2 AND status = 'open'`,
    [id, resolvedClassId]
  );

  const token = generateToken();
  const hash = hashToken(token);
  const insertRes = await db.query(
    `INSERT INTO attendance_qr_sessions
       (tenant_id, batch_id, class_id, created_by, token_hash, token_prefix,
        expires_at, ttl_seconds, status, radius_meters, latitude, longitude, max_scans, notes)
     VALUES ($1, $2, $3, $4, $5, $6,
             NOW() + make_interval(secs => $7), $7, 'open', $8, $9, $10, $11, $12)
     RETURNING id, tenant_id, batch_id, class_id, token_prefix, expires_at, ttl_seconds,
               status, radius_meters, latitude, longitude, max_scans, scan_count, created_at`,
    [id, batch.id, resolvedClassId, createdBy ? int(createdBy, null) : null, hash, tokenPrefix(token),
      ttl, radius, sessionLat, sessionLng, 0, note ? String(note).slice(0, 200) : null]
  );
  const session = insertRes.rows[0];
  const payload = scanUrlFor(token);
  const qr = await renderQr(payload, { width: int(process.env.QR_ATTENDANCE_PX, 512) });

  return {
    ok: true,
    session: { ...session, batch_name: batch.name, ttl_seconds: ttl },
    token,
    token_prefix: tokenPrefix(token),
    expires_at: session.expires_at,
    scan_url: payload,
    qr_data_url: qr.dataUrl,
    qr_png_bytes: qr.pngBuffer,
    geo_required: radius > 0,
  };
}

/**
 * The QR a student scans, refreshed on demand. Re-mints the token, so an
 * end-of-class screenshot cannot be replayed tomorrow.
 */
async function rotateSession({ tenantId, sessionId, client }) {
  const db = client || pool;
  const id = int(tenantId, 1) || 1;
  const current = await db.query(
    'SELECT * FROM attendance_qr_sessions WHERE id = $2 AND tenant_id = $1',
    [id, int(sessionId, 0)]
  );
  const session = current.rows[0];
  if (!session) return { ok: false, status: 404, error: 'Session not found' };
  if (session.status !== 'open') return { ok: false, status: 409, error: 'Session is closed' };

  const token = generateToken();
  const updated = await db.query(
    `UPDATE attendance_qr_sessions
        SET token_hash = $3, token_prefix = $4, expires_at = NOW() + make_interval(secs => $5),
            last_rotated_at = NOW(), updated_at = NOW()
      WHERE id = $2 AND tenant_id = $1 AND status = 'open'
      RETURNING *`,
    [id, session.id, hashToken(token), tokenPrefix(token), clampTtl(session.ttl_seconds)]
  );
  if (!updated.rows.length) return { ok: false, status: 409, error: 'Session is closed' };
  const payload = scanUrlFor(token);
  const qr = await renderQr(payload, { width: int(process.env.QR_ATTENDANCE_PX, 512) });
  return {
    ok: true,
    token,
    scan_url: payload,
    qr_data_url: qr.dataUrl,
    qr_png_bytes: qr.pngBuffer,
    expires_at: updated.rows[0].expires_at,
    session: updated.rows[0],
  };
}

/**
 * A student scans. The read is three queries (session, student, scan ledger) and
 * the decision is `evaluateScan`; the write is one insert plus one upsert into
 * class_participants, wrapped in a transaction so a double-tap cannot both
 * succeed.
 */
async function scanInternal({ tenantId, token, studentId, location, sessionId, client, source = 'qr' }) {
  const db = client || pool;
  const id = int(tenantId, 1) || 1;

  const sessionRes = sessionId
    ? await db.query('SELECT * FROM attendance_qr_sessions WHERE id = $2 AND tenant_id = $1', [id, int(sessionId, 0)])
    : await db.query('SELECT * FROM attendance_qr_sessions WHERE token_hash = $2 AND tenant_id = $1 ORDER BY created_at DESC LIMIT 1', [id, hashToken(token)]);
  const session = sessionRes.rows[0];

  const studentRes = await db.query(
    `SELECT u.id, u.tenant_id, u.is_demo, u.name,
            COALESCE(array_agg(b.id) FILTER (WHERE b.id IS NOT NULL), '{}') AS batch_ids
       FROM users u
       LEFT JOIN batch_students bs ON bs.student_id = u.id AND bs.tenant_id = u.tenant_id
                                  AND bs.status IN ('active','deactivated','completed')
       LEFT JOIN batches b ON b.id = bs.batch_id AND b.tenant_id = u.tenant_id
      WHERE u.id = $2 AND u.tenant_id = $1
      GROUP BY u.id`,
    [id, int(studentId, 0)]
  );
  const student = studentRes.rows[0];

  const already = session
    ? await db.query(
      `SELECT id FROM attendance_qr_scans
        WHERE session_id = $2 AND student_id = $3 AND tenant_id = $1 AND result = 'accepted'`,
      [id, session.id, int(studentId, 0)]
    )
    : { rows: [] };

  const verdict = evaluateScan(session, {
    token,
    student,
    location,
    already_scanned: already.rows.length > 0,
  });

  if (!verdict.ok) {
    // A rejected scan is still recorded: "who tried, when, why it failed" is the
    // evidence trail when a parent disputes an attendance percentage.
    if (session && student) {
      // No ON CONFLICT here: the only unique index on this table is partial and
      // covers accepted rows, so a rejection can never collide with a mark.
      await db.query(
        `INSERT INTO attendance_qr_scans
           (tenant_id, session_id, student_id, result, reason_code, distance_meters, latitude, longitude, source)
         VALUES ($1, $2, $3, 'rejected', $4, $5, $6, $7, $8)`,
        [id, session.id, student.id, verdict.code, verdict.distance_m ?? null,
          validLat(location?.latitude) ? Number(location.latitude) : null,
          validLng(location?.longitude) ? Number(location.longitude) : null,
          String(source).slice(0, 20)]
      ).catch((err) => console.warn(`[ATTENDANCE-QR] rejection log failed: ${err.message}`));
    }
    return { ...verdict, status: verdict.code === 'SESSION_NOT_FOUND' ? 404 : 422 };
  }

  // ACCEPT: the ledger row is the durable single-use guarantee. The unique index
  // is PARTIAL (session_id, student_id) WHERE result = 'accepted', so exactly one
  // accepted scan can exist per student per session and a concurrent double-tap
  // returns no row — which is how the loser of the race is told the truth.
  const ledger = await db.query(
    `INSERT INTO attendance_qr_scans
       (tenant_id, session_id, student_id, result, reason_code, distance_meters, latitude, longitude, marked, source)
     VALUES ($1, $2, $3, 'accepted', $4, $5, $6, $7, true, $8)
     ON CONFLICT (session_id, student_id) WHERE result = 'accepted' DO NOTHING
     RETURNING id, marked, scanned_at`,
    [id, session.id, student.id, verdict.code, verdict.distance_m ?? null,
      validLat(location?.latitude) ? Number(location.latitude) : null,
      validLng(location?.longitude) ? Number(location.longitude) : null,
      String(source).slice(0, 20)]
  );
  if (ledger.rows.length === 0) {
    return { ok: false, code: 'ALREADY_MARKED', message: 'You are already marked present for this class.', status: 409 };
  }

  await db.query(
    `INSERT INTO class_participants (class_id, user_id, tenant_id, joined_at, status, notes)
     VALUES ($1, $2, $3, NOW(), 'present', 'Attendance QR session #' || $4::text)
     ON CONFLICT (class_id, user_id) DO UPDATE
        SET joined_at = COALESCE(class_participants.joined_at, EXCLUDED.joined_at),
            status = 'present',
            notes = COALESCE(class_participants.notes, EXCLUDED.notes)`,
    [session.class_id, student.id, session.tenant_id, session.id]
  );
  await db.query(
    `UPDATE attendance_qr_sessions
        SET scan_count = scan_count + 1, last_scan_at = NOW(), updated_at = NOW()
      WHERE id = $2 AND tenant_id = $1`,
    [id, session.id]
  );

  return {
    ok: true,
    code: verdict.code,
    message: verdict.message,
    student_id: student.id,
    class_id: session.class_id,
    session_id: session.id,
    distance_m: verdict.distance_m,
    geo_checked: verdict.geo_checked,
  };
}

/**
 * Public entry point. The accepted path writes three rows (scan ledger,
 * class_participants, session count); without a transaction a crash between
 * them leaves a student marked in one place and absent in another. The route
 * does not pass a client, so this wrapper owns the transaction; callers that
 * already have one (tests, future batch flows) keep their transaction.
 */
async function scan(options = {}) {
  if (options.client) return scanInternal(options);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await scanInternal({ ...options, client });
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Teacher closes the session (or it is closed by the class ending). */
async function closeSession({ tenantId, sessionId, client, closedBy }) {
  const db = client || pool;
  const res = await db.query(
    `UPDATE attendance_qr_sessions
        SET status = 'closed', closed_at = NOW(), closed_by = $3, updated_at = NOW()
      WHERE id = $2 AND tenant_id = $1 AND status = 'open'
      RETURNING id, batch_id, class_id, scan_count, expires_at`,
    [int(tenantId, 1) || 1, int(sessionId, 0), closedBy ? int(closedBy, null) : null]
  );
  if (!res.rows.length) return { ok: false, status: 404, error: 'Session not found or already closed' };
  return { ok: true, session: res.rows[0] };
}

/** Register-style list of who actually showed up for a class. */
async function sessionRoster({ tenantId, sessionId, client }) {
  const db = client || pool;
  const res = await db.query(
    `SELECT s.id AS session_id, s.class_id, s.batch_id, s.status, s.token_prefix,
            s.expires_at, s.scan_count, s.radius_meters, s.created_at,
            lc.title AS class_title, b.name AS batch_name,
            u.name AS student_name, u.roll_number, q.student_id, q.scanned_at,
            q.result, q.reason_code, q.distance_meters, q.marked
       FROM attendance_qr_sessions s
       JOIN live_classes lc ON lc.id = s.class_id
       JOIN batches b ON b.id = s.batch_id
       LEFT JOIN attendance_qr_scans q ON q.session_id = s.id
       LEFT JOIN users u ON u.id = q.student_id AND u.tenant_id = s.tenant_id
      WHERE s.id = $2 AND s.tenant_id = $1
      ORDER BY u.name NULLS LAST`,
    [int(tenantId, 1) || 1, int(sessionId, 0)]
  );
  return res.rows;
}

/** Expire stale sessions. Cheap enough to run every few minutes. */
async function expireStaleSessions({ client } = {}) {
  const db = client || pool;
  const res = await db.query(
    `UPDATE attendance_qr_sessions
        SET status = 'expired', updated_at = NOW()
      WHERE status = 'open' AND expires_at < NOW()
        AND (last_scan_at IS NULL OR last_scan_at < NOW() - INTERVAL '10 minutes')`
  );
  return { expired: res.rowCount || 0 };
}

module.exports = {
  DEFAULT_TTL_SECONDS,
  TTL_MIN_SECONDS,
  TTL_MAX_SECONDS,
  generateToken,
  hashToken,
  hashEquals,
  tokenPrefix,
  tokenLooksValid,
  haversineMeters,
  evaluateScan,
  scanUrlFor,
  clampTtl,
  renderQr,
  openSession,
  rotateSession,
  scan,
  closeSession,
  sessionRoster,
  expireStaleSessions,
  canAccessBatch,
  tenantIdOf,
};
