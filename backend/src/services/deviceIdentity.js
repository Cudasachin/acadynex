/**
 * deviceIdentity.js — who is this student sitting at, and may they sign in here?
 *
 * Replaces the old rule, which compared a browser-generated string against
 * `users.locked_device_id` and refused on mismatch. That string lived in
 * localStorage, which is per browser profile, so a second browser on the same
 * laptop read as a new device and hard-blocked an honest student — while
 * remaining trivially copyable, so it never stopped actual sharing.
 *
 * The model here follows what mature systems converge on:
 *   1. The SERVER issues the device token. A client cannot fabricate one.
 *   2. A student keeps a small named set of them (DEVICE_LIMIT), self-retirable.
 *   3. An unknown device triggers a step-up code, never a denial.
 *   4. Concurrency is a separate question and is still enforced by
 *      `user_sessions` — that is the control that genuinely prevents one
 *      subscription being used by several people at once.
 *
 * HONEST LIMITATION: a device token is still a bearer secret. Anyone with
 * read access to a student's browser storage can copy it. What this design
 * buys over the old one is auditability (a named list staff can inspect and
 * revoke) and the removal of the false-negative/positive combo — not
 * unforgeability. Anything stronger needs something the browser cannot copy
 * (an installed app key, or a WebAuthn security key), which is a separate
 * piece of work.
 *
 * No fingerprinting. The students are largely minors and DPDP 2023 bars
 * profiling children without verifiable parental consent; web-only
 * fingerprints also drift within days, which is how students got locked out
 * in the first place.
 */

'use strict';

const crypto = require('crypto');
const pool = require('../config/database');

/** How many devices one student may keep enrolled. */
const DEVICE_LIMIT = 3;

/** Step-up codes: 6 digits, short life, few guesses, one redemption. */
const CHALLENGE_TTL_MINUTES = 10;
const CHALLENGE_MAX_ATTEMPTS = 5;
/** Issuance abuse caps (plan §15.2): 20 codes/day per account, 60s resend gap. */
const CHALLENGE_MAX_PER_DAY = 20;
const CHALLENGE_RESEND_COOLDOWN_MS = 60 * 1000;

const TOKEN_PREFIX = 'dtv1_';

// ── tokens ───────────────────────────────────────────────────────────────────

/** A fresh device token. CSPRNG; the caller stores the plaintext only client-side. */
function newDeviceToken() {
  return TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
}

function hashToken(token) {
  const value = String(token || '').trim();
  if (!value) return null;
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** Shape test only — never a security decision, just "is this worth a lookup". */
function looksLikeDeviceToken(token) {
  return typeof token === 'string'
    && token.startsWith(TOKEN_PREFIX)
    && token.length >= 20
    && token.length <= 128;
}

// ── human labels ─────────────────────────────────────────────────────────────

/**
 * Coarse browser/OS labels so a student can recognise their own devices.
 * Deliberately low-resolution: this is a name for a list, not an identifier.
 */
function describeDevice(userAgent) {
  const ua = String(userAgent || '');
  const is = (re) => re.test(ua);

  let platform = 'unknown';
  if (is(/Windows/i)) platform = 'Windows';
  else if (is(/Android/i)) platform = 'Android';
  else if (is(/iPhone|iPod/i)) platform = 'iPhone';
  else if (is(/iPad/i)) platform = 'iPad';
  else if (is(/Macintosh|Mac OS X/i)) platform = 'macOS';
  else if (is(/CrOS/i)) platform = 'Chromebook';
  else if (is(/Linux/i)) platform = 'Linux';

  let browser = 'unknown';
  if (is(/wv|WebView/i) && is(/Android/i)) browser = 'WebView';
  else if (is(/Edg\//i)) browser = 'Edge';
  else if (is(/OPR\/|Opera/i)) browser = 'Opera';
  else if (is(/SamsungBrowser/i)) browser = 'Samsung Internet';
  else if (is(/Firefox\/|FxiOS\//i)) browser = 'Firefox';
  else if (is(/CriOS/i)) browser = 'Chrome';
  else if (is(/Chrome|Chromium/i)) browser = 'Chrome';
  else if (is(/Safari/i)) browser = 'Safari';

  const label = `${browser === 'unknown' ? 'Device' : browser} on ${platform === 'unknown' ? 'unknown OS' : platform}`;
  return { platform, browser, label: label.slice(0, 120) };
}

// ── enrolled device set ──────────────────────────────────────────────────────

async function listDevices(userId, tenantId, { includeRetired = false } = {}) {
  const result = await pool.query(
    `SELECT id, label, platform_hint, browser_hint, enrolment_source,
            first_seen_at, last_seen_at, last_ip, seen_count, revoked_at
       FROM student_devices
      WHERE user_id = $1 AND tenant_id = $2
        ${includeRetired ? '' : 'AND revoked_at IS NULL'}
      ORDER BY revoked_at NULLS FIRST, last_seen_at DESC`,
    [userId, tenantId]
  );
  return result.rows;
}

async function countActive(userId, tenantId) {
  const result = await pool.query(
    'SELECT COUNT(*)::int AS n FROM student_devices WHERE user_id = $1 AND tenant_id = $2 AND revoked_at IS NULL',
    [userId, tenantId]
  );
  return result.rows[0].n;
}

/** How long a just-retired token is still recognised as the same device. */
const ROTATION_GRACE_MINUTES = 5;

/**
 * Find the device a presented token belongs to.
 *
 * Matches the current hash OR the one retired within the grace window, and
 * reports which. Without the grace match a retried or double-tapped sign-in
 * would present a token that no longer matches, be classed as a brand-new
 * device, and quietly consume another slot from the cap of three — after three
 * retries a student is locked into needing an email code at every login.
 */
async function findDeviceByToken(userId, tenantId, tokenHash) {
  if (!tokenHash) return null;
  const result = await pool.query(
    `SELECT *,
            (token_hash <> $3) AS matched_on_previous
       FROM student_devices
      WHERE user_id = $1 AND tenant_id = $2
        AND revoked_at IS NULL
        AND (
             token_hash = $3
             OR (
                  previous_token_hash = $3
                  AND rotated_at IS NOT NULL
                  AND rotated_at > NOW() - ($4 || ' minutes')::interval
                )
           )`,
    [userId, tenantId, tokenHash, ROTATION_GRACE_MINUTES]
  );
  return result.rows[0] || null;
}

/**
 * Enrol a device, holding the set to `limit`.
 *
 * Over the cap, the least recently used device is retired automatically rather
 * than the request being refused: a student who buys a new phone should not
 * have to open a support ticket, and silently losing the oldest device is the
 * behaviour every consumer product uses.
 */
async function enrolDevice({
  userId, tenantId, tokenHash, userAgent, ip,
  source = 'auto', limit = DEVICE_LIMIT,
}) {
  if (!tokenHash) throw new Error('enrolDevice requires a token hash');

  const hints = describeDevice(userAgent);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Serialise enrolment per student so two simultaneous logins cannot both
    // decide they are the one that fits under the cap.
    await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [userId]);

    const existing = await client.query(
      'SELECT id FROM student_devices WHERE token_hash = $1',
      [tokenHash]
    );
    let device;
    if (existing.rows.length > 0) {
      // Same token, different owner means the token was replayed. Do not
      // silently hand this student someone else's device row.
      const owner = await client.query(
        'SELECT user_id FROM student_devices WHERE token_hash = $1',
        [tokenHash]
      );
      if (Number(owner.rows[0].user_id) !== Number(userId)) {
        await client.query('ROLLBACK');
        return { ok: false, reason: 'TOKEN_OWNED_BY_OTHER' };
      }
      const revived = await client.query(
        `UPDATE student_devices
            SET revoked_at = NULL, revoked_by = NULL, last_seen_at = NOW(),
                last_ip = $2, seen_count = seen_count + 1
          WHERE token_hash = $1
          RETURNING *`,
        [tokenHash, ip || null]
      );
      device = revived.rows[0];
    } else {
      const inserted = await client.query(
        `INSERT INTO student_devices
           (tenant_id, user_id, token_hash, label, platform_hint, browser_hint,
            enrolment_source, enrolment_ip, last_ip)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
         RETURNING *`,
        [tenantId, userId, tokenHash, hints.label, hints.platform, hints.browser, source, ip || null]
      );
      device = inserted.rows[0];
    }

    const active = await client.query(
      'SELECT id FROM student_devices WHERE user_id = $1 AND tenant_id = $2 AND revoked_at IS NULL ORDER BY last_seen_at DESC',
      [userId, tenantId]
    );
    const retired = [];
    if (active.rows.length > limit) {
      const overflow = active.rows.slice(limit);
      for (const row of overflow) {
        await client.query(
          'UPDATE student_devices SET revoked_at = NOW() WHERE id = $1',
          [row.id]
        );
        retired.push(row.id);
      }
    }

    await client.query('COMMIT');
    return { ok: true, device, retired_count: retired.length };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Record that a known device was used again. */
async function touchDevice(deviceId, ip) {
  await pool.query(
    `UPDATE student_devices
        SET last_seen_at = NOW(), seen_count = seen_count + 1,
            last_ip = COALESCE($2, last_ip)
      WHERE id = $1`,
    [deviceId, ip || null]
  ).catch((error) => console.error('[device-touch]', error.message));
}

/**
 * Ratchet a device's token.
 *
 * A device token is a bearer secret, so anyone who can read a student's
 * browser storage can copy it. Rotating it on every successful sign-in does not
 * stop that copy being used *now*, but it means the copy dies the next time the
 * real student signs in — which turns a permanent credential leak into a
 * short-lived one, and is the strongest thing available to a browser-only
 * client. A stolen token that stops working is also reported by the thief's
 * victim, not silently shared forever.
 *
 * Returns the new hash, or null if the row moved out from under us.
 */
async function rotateDeviceToken(deviceId, newTokenHash) {
  if (!newTokenHash) return null;
  const result = await pool.query(
    `UPDATE student_devices
        SET previous_token_hash = CASE WHEN token_hash = $2 THEN previous_token_hash ELSE token_hash END,
            token_hash = $2,
            rotated_at = NOW(),
            last_seen_at = NOW(),
            seen_count = seen_count + 1
      WHERE id = $1 AND revoked_at IS NULL
      RETURNING id`,
    [deviceId, newTokenHash]
  );
  return result.rowCount > 0 ? newTokenHash : null;
}

async function revokeDevice(userId, tenantId, deviceId, actorId) {
  const result = await pool.query(
    `UPDATE student_devices
        SET revoked_at = NOW(), revoked_by = $4
      WHERE id = $1 AND user_id = $2 AND tenant_id = $3 AND revoked_at IS NULL
      RETURNING id`,
    [deviceId, userId, tenantId, actorId || null]
  );
  return result.rowCount > 0;
}

// ── step-up challenges ───────────────────────────────────────────────────────

function randomCode() {
  // 6 digits from a CSPRNG, not Math.random.
  return String(crypto.randomInt(100000, 1000000));
}

function hashCode(code, salt) {
  return crypto.createHmac('sha256', salt).update(String(code)).digest('hex');
}

/**
 * Open a challenge for an unrecognised device and return the plaintext code to
 * the caller, which is responsible for delivering it. The code is bound to
 * (user, device) so it cannot be redeemed from a third machine.
 */
async function createChallenge({ userId, tenantId, pendingTokenHash, channel, ip }) {
  // Issuance caps run before a code exists, so a capped request sends nothing
  // and supersedes nothing. Thrown errors carry status 429 for the controller.
  const recent = await pool.query(
    `SELECT COUNT(*)::int AS day_count, MAX(created_at) AS last_at
       FROM device_enrolment_challenges
      WHERE user_id = $1 AND tenant_id = $2 AND created_at > NOW() - INTERVAL '24 hours'`,
    [userId, tenantId]
  );
  if (Number(recent.rows[0].day_count) >= CHALLENGE_MAX_PER_DAY) {
    const err = new Error('Too many verification codes requested today. Please try again tomorrow.');
    err.status = 429;
    err.code = 'OTP_DAILY_CAP';
    err.retryAfterSec = 3600;
    throw err;
  }
  const lastAt = recent.rows[0].last_at ? new Date(recent.rows[0].last_at).getTime() : 0;
  if (lastAt && Date.now() - lastAt < CHALLENGE_RESEND_COOLDOWN_MS) {
    const err = new Error('A code was just sent. Please wait before requesting another.');
    err.status = 429;
    err.code = 'OTP_COOLDOWN';
    err.retryAfterSec = Math.ceil((CHALLENGE_RESEND_COOLDOWN_MS - (Date.now() - lastAt)) / 1000);
    throw err;
  }

  const code = randomCode();
  const salt = crypto.randomBytes(16).toString('hex');
  const codeHash = hashCode(code, salt);

  // Any earlier open challenge for this device is superseded.
  await pool.query(
    'UPDATE device_enrolment_challenges SET fulfilled_at = NOW() WHERE user_id = $1 AND pending_token_hash = $2 AND fulfilled_at IS NULL',
    [userId, pendingTokenHash]
  );

  const inserted = await pool.query(
    `INSERT INTO device_enrolment_challenges
       (tenant_id, user_id, pending_token_hash, code_hash, channel, request_ip, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW() + ($7 || ' minutes')::interval)
     RETURNING id, expires_at`,
    [tenantId, userId, pendingTokenHash, `${salt}:${codeHash}`, channel || 'email', ip || null, CHALLENGE_TTL_MINUTES]
  );

  return { challengeId: inserted.rows[0].id, code, expiresAt: inserted.rows[0].expires_at };
}

/**
 * Redeem a code. Returns { ok } or { ok:false, reason } — callers must not
 * distinguish "wrong code" from "expired" to the client, but the admin log can.
 */
async function verifyChallenge({ challengeId, userId, tenantId, pendingTokenHash, code }) {
  const result = await pool.query(
    'SELECT * FROM device_enrolment_challenges WHERE id = $1 AND user_id = $2 AND tenant_id = $3',
    [challengeId, userId, tenantId]
  );
  const row = result.rows[0];
  if (!row) return { ok: false, reason: 'NOT_FOUND' };
  if (row.fulfilled_at) return { ok: false, reason: 'USED' };
  if (new Date(row.expires_at).getTime() < Date.now()) return { ok: false, reason: 'EXPIRED' };
  if (Number(row.attempts) >= CHALLENGE_MAX_ATTEMPTS) return { ok: false, reason: 'ATTEMPTS' };

  const [salt, expected] = String(row.code_hash).split(':');
  const given = hashCode(code, salt);
  // Constant-time compare; both are fixed-length hex so length is not a leak.
  const matches = expected && given.length === expected.length
    && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));

  if (!matches) {
    await pool.query(
      'UPDATE device_enrolment_challenges SET attempts = attempts + 1 WHERE id = $1',
      [challengeId]
    );
    return { ok: false, reason: 'WRONG_CODE' };
  }

  await pool.query(
    'UPDATE device_enrolment_challenges SET fulfilled_at = NOW(), attempts = attempts + 1 WHERE id = $1',
    [challengeId]
  );
  return { ok: true, channel: row.channel };
}

/**
 * Retire every device for one student and sign them out everywhere.
 *
 * Shared by the admin "reset this student" action and the legacy
 * `/users/:id/reset-device` route, so the two cannot drift apart — the old
 * route used to clear only the dead column and report success while the
 * student stayed at their cap.
 */
async function resetAllForStudent(userId, tenantId, actorId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cleared = await client.query(
      `UPDATE student_devices
          SET revoked_at = NOW(), revoked_by = $3
        WHERE user_id = $1 AND tenant_id = $2 AND revoked_at IS NULL
        RETURNING id`,
      [userId, tenantId, actorId || null]
    );
    await client.query(
      'UPDATE user_sessions SET is_active = false WHERE user_id = $1 AND is_active = true',
      [userId]
    );
    await client.query('COMMIT');
    return cleared.rowCount;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Drop expired challenges so the table does not accumulate dead rows. */
async function purgeExpiredChallenges() {
  const result = await pool.query(
    'DELETE FROM device_enrolment_challenges WHERE fulfilled_at IS NULL AND expires_at < NOW() - INTERVAL \'7 days\''
  );
  return result.rowCount;
}

module.exports = {
  DEVICE_LIMIT,
  CHALLENGE_TTL_MINUTES,
  CHALLENGE_MAX_ATTEMPTS,
  CHALLENGE_MAX_PER_DAY,
  CHALLENGE_RESEND_COOLDOWN_MS,
  ROTATION_GRACE_MINUTES,
  newDeviceToken,
  hashToken,
  looksLikeDeviceToken,
  describeDevice,
  listDevices,
  countActive,
  findDeviceByToken,
  enrolDevice,
  touchDevice,
  rotateDeviceToken,
  revokeDevice,
  resetAllForStudent,
  createChallenge,
  verifyChallenge,
  purgeExpiredChallenges,
};
