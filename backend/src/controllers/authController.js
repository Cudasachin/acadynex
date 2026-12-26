const bcrypt = require('bcryptjs');
const pool = require('../config/database');
const { generateToken, hashToken, parseDuration } = require('../utils/jwt');
const { validatePassword } = require('../utils/passwordPolicy');
const { notify } = require('../services/notificationService');
const channels = require('../services/deviceChannels');

function readCookie(req, name) {
  const header = req?.headers?.cookie;
  if (!header || typeof header !== 'string') return '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      try { return decodeURIComponent(part.slice(idx + 1).trim()); } catch { return ''; }
    }
  }
  return '';
}

function setDeviceCookie(res, req, deviceToken) {
  if (!deviceToken) return;
  const isHttps = req.secure || req.headers['x-forwarded-proto'] === 'https' || process.env.NODE_ENV === 'production';
  const attrs = [
    `acadynex_dt=${encodeURIComponent(deviceToken)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${180 * 24 * 60 * 60}`,
  ];
  if (isHttps) attrs.push('Secure');
  res.append('Set-Cookie', attrs.join('; '));
}

function getClientIp(req) {
  // Use the Express `trust proxy` resolution (configureTrustProxy) instead of
  // parsing X-Forwarded-For here. The leftmost XFF entry is client-controlled
  // unless the edge proxy overwrites it, so reading it directly would let a
  // caller forge the IP recorded against a login, session or reset request.
  let ip = req.ip
    || req.socket?.remoteAddress
    || req.connection?.remoteAddress
    || null;
  if (ip && ip.startsWith('::ffff:')) {
    ip = ip.substring(7);
  }
  return ip;
}

/**
 * Where a step-up code goes, and what we may say about it.
 *
 * The account holder's own email/phone on the institute's roster is the
 * destination — never a number the person at the login screen types in, or the
 * control would be a way to hijack an account.
 */
function maskedDestination(user) {
  const email = String(user.email || '');
  const at = email.indexOf('@');
  if (at <= 0) return { channel: 'email', label: null };
  const name = email.slice(0, at);
  const shown = name.length <= 2 ? name[0] : name.slice(0, 2) + '***';
  return { channel: 'email', label: `${shown}${email.slice(at)}` };
}

/**
 * The student device gate.
 *
 * Returns one of:
 *   { action: 'allow', device }                 known device, continue signing in
 *   { action: 'verify', challengeId, label }    new device, code sent, not yet blocked
 *   { action: 'unavailable', reason }           nothing could be sent; do not hard-block
 *   { action: 'rate_limited', code }            code issuance capped; login must answer 429
 *
 * A student with NO enrolled devices is enrolled silently. That is both the
 * first-run experience and the migration path for everyone currently sitting
 * on a legacy `locked_device_id`, so no existing student has to be reset.
 */
async function gateStudentDevice(req, user) {
  const devices = require('../services/deviceIdentity');
  const tenantId = Number(user.tenant_id) || 1;
  const ip = getClientIp(req);
  const userAgent = req.headers['user-agent'] || null;

  const presented = String(
    req.body?.device_token || req.headers['x-device-token'] || readCookie(req, 'acadynex_dt') || ''
  ).trim();

  // No token at all: this client has never been issued one. Hand it out and
  // treat the device as new. The client stores it and sends it from now on.
  const token = devices.looksLikeDeviceToken(presented) ? presented : devices.newDeviceToken();
  const tokenHash = devices.hashToken(token);

  const known = await devices.findDeviceByToken(user.id, tenantId, tokenHash);
  if (known) {
    await devices.touchDevice(known.id, ip);

    // Ratchet: hand this device a fresh token and forget the one it just used,
    // so a copy of it stops working at the owner's next sign-in.
    const rotated = devices.newDeviceToken();
    const newHash = await devices.rotateDeviceToken(known.id, devices.hashToken(rotated));
    if (newHash) {
      return { action: 'allow', device: known, deviceToken: rotated, tokenHash: newHash };
    }
    return { action: 'allow', device: known, deviceToken: null, tokenHash };
  }

  const active = await devices.listDevices(user.id, tenantId);
  if (active.length === 0) {
    const enrolled = await devices.enrolDevice({
      userId: user.id, tenantId, tokenHash, userAgent, ip, source: 'auto',
    });
    return {
      action: 'allow',
      device: enrolled.device || null,
      deviceToken: enrolled.ok ? token : null,
      tokenHash,
    };
  }

  // Recognised student, unrecognised device: check whether step-up channels are
  // enabled BEFORE creating OTP challenges (otherwise disabled channels burn OTP
  // rate limits and trigger phantom 429s).
  const chanStatus = await channels.channelStatus(tenantId).catch(() => ({ any: false, outbound_disabled: true }));
  if (!chanStatus.any || chanStatus.outbound_disabled) {
    const fallback = await devices.enrolDevice({
      userId: user.id, tenantId, tokenHash, userAgent, ip, source: 'auto-unverified',
    });
    return {
      action: 'allow',
      device: fallback.device || null,
      deviceToken: fallback.ok ? token : null,
      tokenHash,
    };
  }

  const destination = maskedDestination(user);
  if (!destination.label) {
    return { action: 'unavailable', reason: 'NO_CONTACT_ON_FILE' };
  }

  const hints = devices.describeDevice(userAgent);
  let challenge;
  try {
    challenge = await devices.createChallenge({
      userId: user.id, tenantId, pendingTokenHash: tokenHash,
      channel: destination.channel, ip,
    });
  } catch (err) {
    // Issuance caps (daily count, resend cooldown) answer 429, never a sign-in:
    // the password was correct but the new device is still unverified.
    if (err && err.status === 429) {
      return {
        action: 'rate_limited',
        code: err.code || 'OTP_RATE_LIMITED',
        message: err.message,
        retryAfterSec: err.retryAfterSec || 60,
      };
    }
    throw err;
  }

  // Ask the channel resolver, which knows the difference between "a transport
  // that is actually configured accepted this", "a row was written to the
  // outbox" and "we pretended". The first version of this gate trusted
  // queueEmail's ok flag, which is true even with SMTP_HOST empty — so a broken
  // mailer looked healthy and students were told to check an email that never
  // came.
  const sent = await channels.sendCode({
    user, tenantId, code: challenge.code,
    minutes: devices.CHALLENGE_TTL_MINUTES,
    deviceLabel: hints.label,
    ip,
  });

  if (!sent.ok) {
    // Fail open, deliberately: a mail outage must not lock an entire institute
    // out of its own platform. But never silently — the admin device page reads
    // deviceChannels.health() and shows a banner, so this state is visible, and
    // the row is marked 'auto-unverified' (migration 072) so the audit trail
    // distinguishes it from a first-run 'auto' enrolment.
    console.error('[device-gate] no sign-in code channel available for user ' + user.id
      + ' (' + JSON.stringify(sent.attempts) + ') — enrolling device without step-up');
    const fallback = await devices.enrolDevice({
      userId: user.id, tenantId, tokenHash, userAgent, ip, source: 'auto-unverified',
    });
    return {
      action: 'allow',
      device: fallback.device || null,
      deviceToken: fallback.ok ? token : null,
      tokenHash,
    };
  }

  // Record the channel that actually delivered it, not the one we guessed at
  // before asking. Staff auditing a sign-in need to know where the code went.
  await pool.query(
    'UPDATE device_enrolment_challenges SET channel = $2 WHERE id = $1',
    [challenge.challengeId, sent.channel]
  ).catch((err) => console.error('[device-challenge-channel]', err.message));

  return {
    action: 'verify',
    challengeId: challenge.challengeId,
    deviceToken: token,
    label: sent.destination,
    channel: sent.channel,
    expiresAt: challenge.expiresAt,
  };
}

// Login user
exports.login = async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: 'Please provide email and password' });
    }

    // Normalize email — case-insensitive login
    const normalizedEmail = email.trim().toLowerCase();

    const result = await pool.query(
      'SELECT * FROM users WHERE LOWER(email) = $1',
      [normalizedEmail]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const user = result.rows[0];

    const isPasswordValid = await bcrypt.compare(password, user.password);
    if (!isPasswordValid) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    // Block deactivated accounts
    if (user.is_active === false) {
      return res.status(401).json({
        error: 'Account has been deactivated. Please contact support.',
        code: 'ACCOUNT_DEACTIVATED',
      });
    }

    // Block suspended accounts
    if (user.is_suspended) {
      return res.status(401).json({
        error: user.suspension_reason || 'Your account has been suspended. Please contact administration.',
        code: 'ACCOUNT_SUSPENDED',
      });
    }

    // Block expired demo accounts — 48-hour window has passed
    if (user.is_demo && user.demo_expires_at && new Date(user.demo_expires_at) < new Date()) {
      return res.status(401).json({
        error: 'Your demo account has expired. Please contact us to continue.',
        code: 'DEMO_EXPIRED',
      });
    }

// Student device gate. This replaces a hard block that compared a
    // browser-generated localStorage string against users.locked_device_id: it
    // locked out any student who opened a second browser or cleared site data,
    // while staying copyable from devtools, so it stopped honest use and not
    // sharing. A new device now asks for a code instead of refusing.
    let issuedDeviceToken = null;
    let signedInDeviceHash = null;
    if (user.role === 'student') {
      const gate = await gateStudentDevice(req, user);

      if (gate.action === 'rate_limited') {
        res.set('Retry-After', String(gate.retryAfterSec || 60));
        return res.status(429).json({
          error: gate.message || 'Too many verification codes requested. Please try again later.',
          code: gate.code || 'OTP_RATE_LIMITED',
          retryAfterSec: gate.retryAfterSec || 60,
        });
      }

      if (gate.action === 'verify') {
        return res.status(428).json({
          error: 'This looks like a new device. Enter the code we sent to confirm it is you.',
          code: 'DEVICE_VERIFICATION_REQUIRED',
          challenge_id: gate.challengeId,
          device_token: gate.deviceToken,
          sent_to: gate.label,
          channel: gate.channel,
          expires_at: gate.expiresAt,
        });
      }

      if (gate.action === 'unavailable') {
        // There is no way to reach the account holder. Trapping the student is
        // worse than an unenrolled device, so sign them in and let the roster
        // show the gap.
        console.warn('[device-gate] user ' + user.id + ' could not be sent a code ('
          + gate.reason + '); allowing sign-in');
      } else if (gate.deviceToken) {
        issuedDeviceToken = gate.deviceToken;
      }
      if (gate.action === 'allow') signedInDeviceHash = gate.tokenHash || null;
    }

    const token = generateToken(user.id);
    const tokenHash = hashToken(token);

    // Bounded concurrent-session enforcement (default 2: keeps desktop + mobile
    // active together, while evicting oldest session(s) beyond MAX_CONCURRENT_SESSIONS).
    const maxSessions = Math.max(1, parseInt(process.env.MAX_CONCURRENT_SESSIONS, 10) || 2);
    let evictedTokenHashes = [];
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      
      // Lock the user row to prevent race conditions during concurrent logins
      await client.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [user.id]);

      const activeRes = await client.query(
        `SELECT id, token_hash FROM user_sessions
          WHERE user_id = $1 AND is_active = true AND expires_at > NOW()
          ORDER BY COALESCE(last_active, created_at) DESC, id DESC`,
        [user.id]
      );
      const keepCount = Math.max(0, maxSessions - 1);
      const toEvict = activeRes.rows.slice(keepCount);
      if (toEvict.length > 0) {
        await client.query(
          'UPDATE user_sessions SET is_active = false WHERE id = ANY($1::int[])',
          [toEvict.map((r) => r.id)]
        );
        evictedTokenHashes = toEvict.map((r) => r.token_hash).filter(Boolean);
      }

      // Calculate expiry from JWT_EXPIRE (e.g. "7d" → 7 days, "24h" → 24 hours)
      const expireStr = process.env.JWT_EXPIRE || process.env.JWT_EXPIRES_IN || '7d';
      const durationMs = parseDuration(expireStr);
      const expiresAt = new Date(Date.now() + durationMs);

      await client.query(
        `INSERT INTO user_sessions (user_id, token_hash, expires_at, ip_address, user_agent, is_active, device_token_hash)
         VALUES ($1, $2, $3, $4, $5, true, $6)`,
        [
          user.id,
          tokenHash,
          expiresAt,
          getClientIp(req),
          req.headers['user-agent'] || null,
          signedInDeviceHash,
        ]
      );
      
      await client.query('COMMIT');
    } catch (sessionErr) {
      await client.query('ROLLBACK');
      // user_sessions table may not exist yet — non-fatal
      if (!sessionErr.message?.includes('user_sessions')) {
        console.error('Session creation error:', sessionErr.message);
      }
    } finally {
      client.release();
    }

    if (evictedTokenHashes.length > 0) {
      try {
        const { invalidateSessionCache } = require('../middleware/auth');
        invalidateSessionCache?.({ tokenHashes: evictedTokenHashes });
      } catch { /* ignore */ }
      const { disconnectUserSockets } = require('../utils/sessions');
      disconnectUserSockets(user.id, {
        tokenHashes: evictedTokenHashes,
        message: 'You signed in on another device and exceeded the active session limit.',
      });
    }

    if (issuedDeviceToken) {
      setDeviceCookie(res, req, issuedDeviceToken);
    }

    res.json({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        avatar: user.avatar,
        photo: user.photo || null,
        bio: user.bio,
        phone: user.phone || null,
        is_demo: user.is_demo || false,
        demo_expires_at: user.demo_expires_at || null,
        demo_batch_id: user.demo_batch_id || null,
        permissions: user.permissions || null
      },
      token,
      // Present only when this sign-in enrolled a device, so the client can
      // persist it and stop looking like a new machine next time.
      device_token: issuedDeviceToken || undefined,
    });

    // ── Post-login cache warm (non-blocking) ─────────────────────────────────
    // Prefetch the user's most-needed data immediately after login so the
    // dashboard loads from cache on first render. Runs after res.json() so
    // it never delays the login response.
    if (user.role === 'student') {
      setImmediate(async () => {
        try {
          const cache = require('../utils/cache');
          const pool = require('../config/database');
          const cacheKey = `student-batches:${user.id}`;
          if (!cache.get(cacheKey)) {
            const result = await pool.query(
              `SELECT b.id, b.name, b.start_date, b.end_date, b.is_active,
                      b.total_classes, b.price, b.payment_months,
                      c.title as course_title, c.language, c.level,
                      bs.id as batch_student_id, bs.enrolled_at, bs.progress,
                      bs.status, bs.total_units, bs.remaining_units,
                      bs.granted_units, bs.used_units, bs.payment_type,
                      bs.payment_status, bs.total_course_price, bs.paid_amount,
                      bs.pending_amount, bs.access_status,
                      (SELECT json_agg(json_build_object('id', u2.id, 'name', u2.name))
                       FROM batch_teachers bt JOIN users u2 ON bt.teacher_id = u2.id
                       WHERE bt.batch_id = b.id) as teachers
               FROM batch_students bs
               JOIN batches b ON bs.batch_id = b.id
               JOIN courses c ON b.course_id = c.id
               WHERE bs.student_id = $1
                 AND bs.status NOT IN ('deactivated', 'dropped')
               ORDER BY b.start_date DESC`,
              [user.id]
            );
            cache.set(cacheKey, { batches: result.rows }, 60);
          }
        } catch (_) {
          // Non-fatal — prefetch failure never affects login
        }
      });
    }
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Server error during login' });
  }
};

// Get current user
exports.getMe = async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, email, name, role, avatar, photo, bio, phone, is_demo, demo_expires_at, demo_batch_id, permissions, created_at FROM users WHERE id = $1',
      [req.user.id]
    );
    
    const user = result.rows[0];
    
    res.json({ user });
  } catch (error) {
    console.error('Get me error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Update user profile
exports.updateProfile = async (req, res) => {
  try {
    const { name, bio, avatar } = req.body;
    
    const result = await pool.query(
      'UPDATE users SET name = COALESCE($1, name), bio = COALESCE($2, bio), avatar = COALESCE($3, avatar), updated_at = CURRENT_TIMESTAMP WHERE id = $4 RETURNING id, email, name, role, avatar, photo, bio, phone',
      [name, bio, avatar, req.user.id]
    );
    
    res.json({ user: result.rows[0] });
  } catch (error) {
    console.error('Update profile error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Upload the signed-in user's own profile photo. The route in routes/auth.js
// has already rejected non-images and oversized bodies with a 400.
exports.uploadMyPhoto = async (req, res) => {
  try {
    const photo = `/uploads/${req.file.filename}`;
    const result = await pool.query(
      `UPDATE users
          SET photo = $1,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $2
        RETURNING id, name, photo`,
      [photo, req.user.id]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({
      message: 'Profile photo updated successfully',
      photo,
      user: result.rows[0],
    });
  } catch (error) {
    console.error('Upload profile photo error:', error);
    res.status(500).json({ error: 'Server error updating profile photo' });
  }
};

// Change own password (any authenticated user — student, teacher, sub_admin)
exports.changePassword = async (req, res) => {
  try {
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current password and new password are required' });
    }
    const passwordCheck = validatePassword(newPassword);
    if (!passwordCheck.ok) {
      return res.status(400).json({ error: passwordCheck.error });
    }

    // Fetch current hashed password
    const result = await pool.query('SELECT password FROM users WHERE id = $1', [req.user.id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }

    const isValid = await bcrypt.compare(currentPassword, result.rows[0].password);
    if (!isValid) {
      return res.status(401).json({ error: 'Current password is incorrect' });
    }

    const hashed = await bcrypt.hash(newPassword, 10);
    await pool.query(
      'UPDATE users SET password = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
      [hashed, req.user.id]
    );

    // Keep the device that made this change; revoke every other session.
    const currentToken = req.header('Authorization')?.replace('Bearer ', '');
    const { revokeUserSessions } = require('../utils/sessions');
    await revokeUserSessions(req.user.id, {
      keepTokenHash: currentToken ? hashToken(currentToken) : null,
    });

    res.json({ message: 'Password changed successfully' });
  } catch (error) {
    console.error('Change password error:', error);
    res.status(500).json({ error: 'Server error' });
  }
};

// Logout — invalidate the current session and drop its live socket.
exports.logout = async (req, res) => {
  try {
    const token = req.header('Authorization')?.replace('Bearer ', '');
    if (token) {
      const tokenHash = hashToken(token);
      await pool.query(
        'UPDATE user_sessions SET is_active = false WHERE token_hash = $1',
        [tokenHash]
      ).catch(() => {});
      try {
        const { invalidateSessionCache } = require('../middleware/auth');
        invalidateSessionCache?.({ tokenHash });
      } catch { /* ignore */ }
      // Handshake-only socket auth means a logged-out socket stays usable.
      // Only this token's socket goes: other devices stay signed in.
      const { disconnectUserSockets } = require('../utils/sessions');
      disconnectUserSockets(req.user?.id, { tokenHash });
    }
    res.json({ message: 'Logged out successfully' });
  } catch (error) {
    res.json({ message: 'Logged out' });
  }
};

// ── Password reset ───────────────────────────────────────────────────────────
// The reset token is 32 random bytes. Only its SHA-256 is stored, so a database
// dump never contains a live login link, and the row is single-use with a short
// TTL because the link travels through an inbox the account owner may share.
const crypto = require('crypto');

const RESET_TTL_MINUTES = Math.max(5, parseInt(process.env.PASSWORD_RESET_TTL_MINUTES, 10) || 30);

function hashResetToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

exports.forgotPassword = async (req, res) => {
  // A deployment without SMTP cannot deliver a reset link at all. That is a fact
  // about the server, not about whether this email has an account, so reporting
  // it never enumerates — and without it a director would wait for a mail that
  // can never arrive, which is the failure this whole endpoint replaces.
  let mailConfigured = true;
  try {
    mailConfigured = require('../services/emailService').isEmailConfigured();
  } catch {
    mailConfigured = false;
  }

  const neutral = {
    message: 'If an account matches that address, a reset link has been sent.',
    mailConfigured,
  };

  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) {
      // A malformed address is not a secret and not a leak; reject it plainly so
      // the form can say what is wrong.
      return res.status(400).json({ error: 'Enter a valid email address' });
    }

    const found = await pool.query(
      `SELECT id, name, email, tenant_id, is_active, is_suspended, is_demo
         FROM users WHERE LOWER(email) = LOWER($1)`,
      [email]
    );
    const user = found.rows[0];

    // Deliberately the same answer for "no account", "suspended", "deactivated".
    if (!user || user.is_active === false || user.is_suspended) {
      if (user) console.warn(`[RESET] skipped for user ${user.id} (inactive or suspended)`);
      return res.json(neutral);
    }

    const token = crypto.randomBytes(32).toString('base64url');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Any earlier link for this account stops working the moment a new one is
      // asked for, so a forgotten-and-re-issued token cannot be used later.
      await client.query(
        'UPDATE password_resets SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL',
        [user.id]
      );
      await client.query(
        `INSERT INTO password_resets (user_id, tenant_id, token_hash, expires_at, request_ip)
         VALUES ($1, $2, $3, NOW() + ($4 || ' minutes')::interval, $5)`,
        [user.id, user.tenant_id, hashResetToken(token), RESET_TTL_MINUTES, getClientIp(req)]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    await notify({
      userId: user.id,
      tenantId: user.tenant_id,
      email: {
        template: 'password_reset',
        to: user.email,
        // A reset link that waits for the minute-drain cron is still fine, but a
        // locked-out user is exactly the person for whom one minute feels long.
        sendNow: true,
        data: {
          name: user.name,
          email: user.email,
          token,
          expiresInMinutes: RESET_TTL_MINUTES,
          requestedAt: new Date(),
        },
      },
    });

    return res.json(neutral);
  } catch (error) {
    console.error('Forgot password error:', error);
    // Never 500 on an unauthenticated form: the message would be a probe signal.
    return res.json(neutral);
  }
};

exports.resetPassword = async (req, res) => {
  const invalid = {
    error: 'This reset link is invalid or has expired. Please request a new one.',
  };

  try {
    const token = String(req.body?.token || '');
    const newPassword = String(req.body?.password || '');

    if (!token) return res.status(400).json(invalid);
    const passwordCheck = validatePassword(newPassword);
    if (!passwordCheck.ok) {
      return res.status(400).json({ error: passwordCheck.error });
    }

    const hashed = hashResetToken(token);
    let resetUserId = null;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const row = await client.query(
        `SELECT id, user_id, tenant_id
           FROM password_resets
          WHERE token_hash = $1 AND used_at IS NULL AND expires_at > NOW()
          FOR UPDATE`,
        [hashed]
      );
      if (row.rows.length === 0) {
        await client.query('ROLLBACK');
        return res.status(400).json(invalid);
      }
      const reset = row.rows[0];
      resetUserId = reset.user_id;

      const user = await client.query(
        'SELECT id, is_active, is_suspended FROM users WHERE id = $1 FOR UPDATE',
        [reset.user_id]
      );
      if (!user.rows[0] || user.rows[0].is_active === false || user.rows[0].is_suspended) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'This account cannot reset its password. Contact your institute administrator.' });
      }

      const bcryptHash = await bcrypt.hash(newPassword, 10);
      await client.query(
        'UPDATE users SET password = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2',
        [bcryptHash, reset.user_id]
      );
      await client.query('UPDATE password_resets SET used_at = NOW() WHERE id = $1', [reset.id]);
      // Rotate every remaining credential for the account: someone holding a
      // stolen link should not also keep a stolen session.
      await client.query(
        'UPDATE password_resets SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL',
        [reset.user_id]
      );
      // A reset link is the recovery path for a compromised account. Any token
      // issued before it must die with the old password.
      await client.query(
        'UPDATE user_sessions SET is_active = false WHERE user_id = $1',
        [reset.user_id]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    // Disconnect live sockets; the DB rows were already revoked in the
    // transaction above, but a connected socket would otherwise remain open
    // until its next event.
    try {
      const { revokeUserSessions } = require('../utils/sessions');
      await revokeUserSessions(resetUserId);
    } catch (revokeErr) {
      console.warn('[RESET] could not disconnect existing sessions:', revokeErr.message);
    }

    await notify({
      userId: resetUserId,
      title: 'Password changed',
      message: 'Your password was changed using a reset link. If this was not you, contact your institute immediately.',
      type: 'warning',
    });

    res.json({ message: 'Password reset successfully. Please sign in with your new password.' });
  } catch (error) {
    console.error('Reset password error:', error);
    res.status(500).json({ error: 'Could not reset the password. Please try again.' });
  }
};

/** Housekeeping: expired or spent reset rows are worthless and must not linger
 *  (DPDP data-minimisation — a hash of a dead token is still personal data). */
exports.purgeExpiredResetTokens = async () => {
  try {
    const res = await pool.query(
      `DELETE FROM password_resets
        WHERE COALESCE(used_at, expires_at) < NOW() - INTERVAL '7 days'`
    );
    return res.rowCount || 0;
  } catch (err) {
    console.error('[RESET] purge failed:', err.message);
    return 0;
  }
};

/** Exposed for tests only — the hash is the security boundary of the reset flow. */
exports._internals = { hashResetToken, RESET_TTL_MINUTES };

// ── Sessions ─────────────────────────────────────────────────────────────────
// `user_sessions` has been written by login for a long time and read by nothing,
// so a user could never see that their account was live on three other machines.
// These endpoints are the self-service half of device locking.

exports.listSessions = async (req, res) => {
  try {
    const currentHash = hashToken(
      req.headers.authorization?.split(' ')[1] || ''
    );

    const result = await pool.query(
      `SELECT id, created_at, last_active, expires_at, ip_address, user_agent, is_active,
              (token_hash = $2) AS is_current
         FROM user_sessions
        WHERE user_id = $1
        ORDER BY is_active DESC, last_active DESC NULLS LAST, id DESC
        LIMIT 50`,
      [req.user.id, currentHash]
    );

    // The token hash is never returned: it is the credential, and this list is
    // readable by the account owner in a UI that may be screenshared.
    res.json({
      sessions: result.rows.map((r) => ({
        id: r.id,
        createdAt: r.created_at,
        lastActive: r.last_active,
        expiresAt: r.expires_at,
        ip: r.ip_address,
        userAgent: r.user_agent,
        active: r.is_active,
        current: r.is_current,
      })),
    });
  } catch (error) {
    console.error('List sessions error:', error.message);
    res.status(500).json({ error: 'Could not load your sign-in history' });
  }
};

exports.revokeSession = async (req, res) => {
  try {
    const result = await pool.query(
      'UPDATE user_sessions SET is_active = false WHERE id = $1 AND user_id = $2 RETURNING token_hash',
      [req.params.id, req.user.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Session not found' });
    }
    // The returned hash is how a handshake-authenticated socket is identified.
    try {
      const { invalidateSessionCache } = require('../middleware/auth');
      invalidateSessionCache?.({ tokenHash: result.rows[0].token_hash });
    } catch { /* ignore */ }
    const { disconnectUserSockets } = require('../utils/sessions');
    disconnectUserSockets(req.user.id, { tokenHash: result.rows[0].token_hash });
    res.json({ message: 'Session signed out' });
  } catch (error) {
    console.error('Revoke session error:', error.message);
    res.status(500).json({ error: 'Could not sign that session out' });
  }
};

exports.revokeOtherSessions = async (req, res) => {
  try {
    const currentHash = hashToken(
      req.headers.authorization?.split(' ')[1] || ''
    );
    const result = await pool.query(
      `UPDATE user_sessions
          SET is_active = false
        WHERE user_id = $1 AND token_hash <> $2 AND is_active = true
        RETURNING token_hash`,
      [req.user.id, currentHash]
    );
    const evictedHashes = result.rows.map((r) => r.token_hash);
    try {
      const { invalidateSessionCache } = require('../middleware/auth');
      invalidateSessionCache?.({ tokenHashes: evictedHashes });
    } catch { /* ignore */ }
    const { disconnectUserSockets } = require('../utils/sessions');
    disconnectUserSockets(req.user.id, {
      tokenHashes: evictedHashes,
    });
    res.json({ message: 'Signed out everywhere else', revoked: result.rowCount || 0 });
  } catch (error) {
    console.error('Revoke other sessions error:', error.message);
    res.status(500).json({ error: 'Could not sign the other sessions out' });
  }
};

// ── Student device enrolment ────────────────────────────────────────────────
// A new device is a question, not a block. See services/deviceIdentity.js for
// why the old hard lock was both too strict and too weak.

/**
 * POST /auth/device/verify
 * body: { email, challenge_id, code, device_token }
 *
 * Unauthenticated by design — the student is not signed in yet. It is bound to
 * four things at once: the account, the challenge, the specific device the
 * challenge was issued to, and the code. A guessed challenge id is useless
 * without the device token that received it, and attempts are capped.
 */
exports.verifyDeviceEnrolment = async (req, res) => {
  try {
    const devices = require('../services/deviceIdentity');
    const email = String(req.body?.email || '').trim().toLowerCase();
    const challengeId = Number(req.body?.challenge_id);
    const code = String(req.body?.code || '').trim();
    const deviceToken = String(req.body?.device_token || '').trim();

    if (!email || !Number.isInteger(challengeId) || !/^\d{6}$/.test(code)
      || !devices.looksLikeDeviceToken(deviceToken)) {
      return res.status(400).json({ error: 'Enter the 6-digit code sent to you.' });
    }

    const account = await pool.query(
      'SELECT id, tenant_id, role, name, email FROM users WHERE LOWER(email) = $1',
      [email]
    );
    const user = account.rows[0];
    if (!user || user.role !== 'student') {
      // Same shape as a wrong code: this route must not confirm which
      // addresses exist.
      return res.status(400).json({ error: 'That code is not valid for this device.' });
    }

    const tenantId = Number(user.tenant_id) || 1;
    const verified = await devices.verifyChallenge({
      challengeId, userId: user.id, tenantId,
      pendingTokenHash: devices.hashToken(deviceToken), code,
    });

    if (!verified.ok) {
      return res.status(400).json({ error: 'That code is not valid for this device.' });
    }

    const enrolled = await devices.enrolDevice({
      userId: user.id,
      tenantId,
      tokenHash: devices.hashToken(deviceToken),
      userAgent: req.headers['user-agent'] || null,
      ip: getClientIp(req),
      source: 'otp',
    });

    if (!enrolled.ok) {
      console.warn('[device-enrol] refused for user ' + user.id + ': ' + enrolled.reason);
      return res.status(409).json({
        error: 'This device could not be registered. Please sign in from one of your known devices first.',
      });
    }

    // The account holder hears that a device was added, not the person at the
    // keyboard. Same channel the code went out on.
    notify({
      userId: user.id,
      title: 'A new device was added to your account',
      message: enrolled.device?.label || 'A new device'
        + ' can now sign in as you. If that was not you, remove it from My devices.',
      type: 'security',
      tenantId,
    }).catch((err) => console.error('[device-added-notify]', err.message));

    setDeviceCookie(res, req, deviceToken);
    return res.json({
      enrolled: true,
      device: { id: enrolled.device.id, label: enrolled.device.label },
      retired_count: enrolled.retired_count,
      message: 'Device registered. You can sign in now.',
    });
  } catch (error) {
    console.error('Verify device enrolment error:', error);
    return res.status(500).json({ error: 'Could not register this device' });
  }
};

/** GET /auth/devices — the student's own named device list. */
exports.listMyDevices = async (req, res) => {
  try {
    const devices = require('../services/deviceIdentity');
    const tenantId = Number(req.user.tenant_id) || 1;
    const rows = await devices.listDevices(req.user.id, tenantId, { includeRetired: true });

    res.json({
      limit: devices.DEVICE_LIMIT,
      active_limit: devices.DEVICE_LIMIT,
      devices: rows.map((d) => ({
        id: d.id,
        label: d.label,
        platform: d.platform_hint,
        browser: d.browser_hint,
        source: d.enrolment_source,
        first_seen_at: d.first_seen_at,
        last_seen_at: d.last_seen_at,
        last_ip: d.last_ip,
        seen_count: d.seen_count,
        active: d.revoked_at === null,
      })),
    });
  } catch (error) {
    console.error('List my devices error:', error);
    res.status(500).json({ error: 'Could not load your devices' });
  }
};

/** DELETE /auth/devices/:id — retire one of your own devices. */
exports.revokeMyDevice = async (req, res) => {
  try {
    const devices = require('../services/deviceIdentity');
    const tenantId = Number(req.user.tenant_id) || 1;
    const deviceId = Number(req.params.id);
    if (!Number.isInteger(deviceId)) return res.status(400).json({ error: 'Invalid device id' });

    const removed = await devices.revokeDevice(req.user.id, tenantId, deviceId, req.user.id);
    if (!removed) return res.status(404).json({ error: 'That device is not on your account' });

    // Sign out THAT device only. Killing every session would log the student
    // out of the machine they are standing at, which is how the old control
    // made a phone and a laptop fight each other.
    const target = await pool.query(
      'SELECT token_hash FROM student_devices WHERE id = $1 AND user_id = $2 AND tenant_id = $3',
      [deviceId, req.user.id, tenantId]
    );
    if (target.rows.length > 0) {
      const rev = await pool.query(
        'UPDATE user_sessions SET is_active = false WHERE user_id = $1 AND device_token_hash = $2 RETURNING token_hash',
        [req.user.id, target.rows[0].token_hash]
      ).catch((err) => { console.error('[device-revoke-sessions]', err.message); return { rows: [] }; });
      const revHashes = (rev?.rows || []).map((r) => r.token_hash).filter(Boolean);
      if (revHashes.length > 0) {
        try {
          const { invalidateSessionCache } = require('../middleware/auth');
          invalidateSessionCache?.({ tokenHashes: revHashes });
        } catch { /* ignore */ }
        const { disconnectUserSockets } = require('../utils/sessions');
        disconnectUserSockets(req.user.id, { tokenHashes: revHashes });
      }
    }

    res.json({ removed: true, message: 'Device removed. Sign in again from it to re-register.' });
  } catch (error) {
    console.error('Revoke my device error:', error);
    res.status(500).json({ error: 'Could not remove that device' });
  }
};
