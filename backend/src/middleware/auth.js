const pool = require('../config/database');
const { verifyToken, hashToken } = require('../utils/jwt');

// ── Per-request load reduction ─────────────────────────────────────────────
// Every authenticated request used to SELECT the full users row and UPDATE
// user_sessions.last_active. A dashboard load fans out into many parallel
// requests, so both fired once per request for the same user.
//
// The user row is cached for a few seconds only. That collapses the burst into
// one query while keeping the staleness window for a suspension / permission
// change tiny. It is deliberately NOT invalidated from the 20+ user-mutation
// sites: a short TTL bounds the worst case without a fragile, easy-to-miss
// invalidation contract on an auth path. The single-session check below still
// runs on every request, so session revocation stays immediate.
const USER_CACHE_TTL_MS = 5000;
const userCache = new Map(); // userId -> { user, expiresAt }

function getCachedUser(userId) {
  const hit = userCache.get(userId);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) { userCache.delete(userId); return null; }
  return hit.user;
}

function setCachedUser(userId, user) {
  // Bound memory: a sweep keeps the map to roughly the active users per window.
  if (userCache.size > 5000) {
    const now = Date.now();
    for (const [k, v] of userCache) if (v.expiresAt <= now) userCache.delete(k);
    if (userCache.size > 5000) userCache.clear();
  }
  userCache.set(userId, { user, expiresAt: Date.now() + USER_CACHE_TTL_MS });
}

// last_active is a presence heartbeat, not a security control, so it does not
// need per-request precision. Throttle the write to once per minute per session.
const LAST_ACTIVE_THROTTLE_MS = 60000;
const lastActiveWrite = new Map(); // tokenHash -> last write (ms)

// Short-TTL session validity cache reduces per-request DB load while preserving
// immediate invalidation via invalidateSessionCache on logout/revoke/login.
const SESSION_CACHE_TTL_MS = 5000;
const sessionCache = new Map(); // tokenHash -> { userId, isActive, expiresAtMs }

function getCachedSession(tokenHash) {
  if (!tokenHash) return null;
  const hit = sessionCache.get(tokenHash);
  if (!hit) return null;
  if (hit.expiresAtMs <= Date.now()) {
    sessionCache.delete(tokenHash);
    return null;
  }
  return hit;
}

function setCachedSession(tokenHash, userId, isActive) {
  if (!tokenHash) return;
  if (sessionCache.size > 10000) {
    const now = Date.now();
    for (const [k, v] of sessionCache) if (v.expiresAtMs <= now) sessionCache.delete(k);
    if (sessionCache.size > 10000) sessionCache.clear();
  }
  sessionCache.set(tokenHash, {
    userId: Number(userId),
    isActive: Boolean(isActive),
    expiresAtMs: Date.now() + SESSION_CACHE_TTL_MS,
  });
}

function invalidateSessionCache({ tokenHash = null, tokenHashes = null, userId = null, keepTokenHash = null } = {}) {
  if (tokenHash) sessionCache.delete(tokenHash);
  if (Array.isArray(tokenHashes)) {
    for (const h of tokenHashes) if (h) sessionCache.delete(h);
  }
  if (userId !== null && userId !== undefined) {
    const uid = Number(userId);
    for (const [k, v] of sessionCache) {
      if (v.userId === uid && (!keepTokenHash || k !== keepTokenHash)) {
        sessionCache.delete(k);
      }
    }
  }
}

async function verifyUserSession(userId, tokenHash, { useCache = false } = {}) {
  if (!tokenHash) {
    return { ok: false, status: 401, code: 'SESSION_INVALIDATED', error: 'Session expired. Please log in again.' };
  }
  if (useCache) {
    const cached = getCachedSession(tokenHash);
    if (cached && cached.userId === Number(userId)) {
      if (!cached.isActive) {
        return { ok: false, status: 401, code: 'SESSION_INVALIDATED', error: 'You have been logged in on another device. Please log in again.' };
      }
      return { ok: true, fromCache: true };
    }
  }

  try {
    const sessionResult = await pool.query(
      `SELECT id, is_active FROM user_sessions
       WHERE user_id = $1 AND token_hash = $2 AND expires_at > NOW()
       LIMIT 1`,
      [userId, tokenHash]
    );

    if (sessionResult.rows.length === 0) {
      const anySession = await pool.query(
        'SELECT id FROM user_sessions WHERE user_id = $1 LIMIT 1',
        [userId]
      );
      if (anySession.rows.length > 0) {
        setCachedSession(tokenHash, userId, false);
        return { ok: false, status: 401, code: 'SESSION_INVALIDATED', error: 'Session expired. Please log in again.' };
      }
      // Backward compatibility when no user_sessions rows exist for this account
      return { ok: true, fromCache: false };
    }

    if (!sessionResult.rows[0].is_active) {
      setCachedSession(tokenHash, userId, false);
      return { ok: false, status: 401, code: 'SESSION_INVALIDATED', error: 'You have been logged in on another device. Please log in again.' };
    }

    setCachedSession(tokenHash, userId, true);
    return { ok: true, fromCache: false };
  } catch (sessionErr) {
    const bypass = isTransientSessionError(sessionErr);
    console.warn(`[SESSION-CHECK] skipped (${bypass || 'unknown'}): ${sessionErr.message}`);
    if (!bypass) {
      return { ok: false, status: 401, code: 'SESSION_CHECK_FAILED', error: 'Session could not be verified. Please log in again.' };
    }
    return { ok: true, bypassed: bypass };
  }
}

function shouldWriteLastActive(tokenHash) {
  const now = Date.now();
  const last = lastActiveWrite.get(tokenHash);
  if (last !== undefined && now - last < LAST_ACTIVE_THROTTLE_MS) return false;
  if (lastActiveWrite.size > 10000) lastActiveWrite.clear();
  lastActiveWrite.set(tokenHash, now);
  return true;
}

/**
 * Classify a single-session lookup failure. Only two classes skip revocation:
 * a missing user_sessions table (first boot before migrations) and transient
 * pool/network faults (which must never log a user out). Anything else fails
 * closed — an unexpected error is not evidence the session is valid.
 *
 * @returns {'missing-table'|'transient'|null}
 */
function isTransientSessionError(err) {
  const msg = String((err && err.message) || '');
  const code = String((err && err.code) || '');
  if (code === '42P01' || /relation .* does not exist/i.test(msg)) return 'missing-table';
  if (['ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET'].includes(code)
    || /timeout|connection (terminated|refused|reset)|pool/i.test(msg)) return 'transient';
  return null;
}

/**
 * Auth middleware — verifies JWT and enforces single active session.
 * If the token is valid but a newer session exists for this user, reject it.
 */
const auth = async (req, res, next) => {
  try {
    const token = req.header('Authorization')?.replace('Bearer ', '');

    if (!token) {
      return res.status(401).json({ error: 'No authentication token provided' });
    }

    // verifyToken now throws error on failure
    const decoded = verifyToken(token);

    let user = getCachedUser(decoded.id);
    const fromCache = !!user;
    if (!user) {
      const result = await pool.query(
        'SELECT id, email, name, role, tenant_id, is_demo, demo_expires_at, is_active, is_suspended, suspension_reason, permissions FROM users WHERE id = $1',
        [decoded.id]
      );
      if (result.rows.length === 0) {
        return res.status(401).json({ error: 'User not found' });
      }
      user = result.rows[0];
      // Every row in a tenant-less install belongs to tenant 1; normalising here means
      // downstream scope checks never have to handle NULL.
      user.tenant_id = Number(user.tenant_id) || 1;
    }

    // Block deactivated users
    if (user.is_active === false) {
      return res.status(401).json({
        error: 'Account has been deactivated. Please contact support.',
        code: 'ACCOUNT_DEACTIVATED',
      });
    }

    // Block suspended users
    if (user.is_suspended) {
      return res.status(401).json({
        error: user.suspension_reason || 'Your account has been suspended. Please contact administration.',
        code: 'ACCOUNT_SUSPENDED',
      });
    }

    // Block expired demo users — their 48-hour window has passed
    if (user.is_demo && user.demo_expires_at && new Date(user.demo_expires_at) < new Date()) {
      return res.status(401).json({
        error: 'Your demo account has expired. Please contact us to continue.',
        code: 'DEMO_EXPIRED',
      });
    }

    // Cache only a freshly-fetched row that passed every gate above. Caching on
    // a hit would slide the TTL and let a continuously-active user avoid refetch
    // forever; a fixed TTL guarantees suspension/permission changes propagate.
    if (!fromCache) setCachedUser(decoded.id, user);

    // Session validity check (cached for 5s, invalidated immediately on revoke/logout)
    const tokenHash = hashToken(token);
    const sessionCheck = await verifyUserSession(user.id, tokenHash);
    if (!sessionCheck.ok) {
      return res.status(sessionCheck.status || 401).json({
        error: sessionCheck.error,
        code: sessionCheck.code,
      });
    }
    if (!sessionCheck.bypassed && shouldWriteLastActive(tokenHash)) {
      pool.query(
        'UPDATE user_sessions SET last_active = NOW() WHERE user_id = $1 AND token_hash = $2 AND is_active = true',
        [user.id, tokenHash]
      ).catch(() => {});
    }

    req.user = user;
    next();
  } catch (error) {
    // Specific error handling for JWT
    if (error.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Token expired. Please log in again.' });
    }
    if (error.name === 'JsonWebTokenError') {
      return res.status(401).json({ error: 'Invalid authentication token' });
    }
    
    console.error(`❌ Auth Middleware Error: ${error.message}`);
    res.status(401).json({ error: error.message || 'Authentication failed' });
  }
};

/**
 * Role-based authorization.
 * sub_admin is treated as admin for most operations.
 */
const authorize = (...roles) => {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({ error: 'Not authenticated' });
    }

    const userRole = req.user.role ? req.user.role.toLowerCase() : '';
    // sub_admin gets admin-level access
    const effectiveRole = userRole === 'sub_admin' ? 'admin' : userRole;

    const normalizedRoles = roles.map(r => r.toLowerCase());

    if (!normalizedRoles.includes(userRole) && !normalizedRoles.includes(effectiveRole)) {
      return res.status(403).json({
        error: `Access denied. Required role: ${roles.join(' or ')}`,
      });
    }

    next();
  };
};

/**
 * True admin-only gate.
 *
 * `authorize('admin')` also admits sub_admin (see the effectiveRole mapping
 * above), and too many routes depend on that mapping to change it globally.
 * Money movement and account-takeover primitives are therefore declared with
 * this helper instead: only role === 'admin' (the institute owner) passes.
 */
const isAdminOnly = (user) => !!user && user.role === 'admin';

const requireAdminOnly = (req, res, next) => {
  if (!req.user) {
    return res.status(401).json({ error: 'Not authenticated' });
  }
  if (!isAdminOnly(req.user)) {
    return res.status(403).json({
      error: 'Access denied. This action is restricted to the institute owner (admin).',
      code: 'ADMIN_ONLY',
    });
  }
  next();
};

/**
 * Permission-based access control for sub-admins.
 * Usage: requirePermission('payments', 'write')
 *
 * - Full admins always pass through.
 * - sub_admins must have the specified permission level.
 * - Permissions can be legacy boolean (true = read+write) or
 *   new object { read: bool, write: bool }.
 * - A NULL/absent permissions column means NO modules, not all of them.
 *   { all: true } is the explicit, auditable claim to full module access.
 *
 * @param {string} module  - e.g. 'payments', 'users', 'batches'
 * @param {'read'|'write'} level - required access level
 */
const requirePermission = (module, level = 'read') => {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Not authenticated' });

    // Full admins always have all permissions
    if (req.user.role === 'admin') return next();

    const deny = (detail) => res.status(403).json({
      error: `Access denied. ${detail}`,
      code: 'PERMISSION_DENIED',
    });

    // sub_admins must have the specified permission level
    if (req.user.role === 'sub_admin') {
      const perms = req.user.permissions;

      // Fail CLOSED. NULL used to be read as "full access"
      // (000_complete_schema.sql:79), so a sub_admin created without a
      // permissions payload silently had every module including payments.
      if (!perms || typeof perms !== 'object') {
        return deny(`No permissions are configured for your account, so ${level} access to ${module} is denied.`);
      }

      // Explicit escape hatch for accounts that really do hold every module.
      if (perms.all === true) return next();

      const val = perms[module];

      // No permission entry at all → denied
      if (val === null || val === undefined || val === false) {
        return deny(`You do not have ${level} access to ${module}.`);
      }

      // Legacy boolean true = full read+write access
      if (val === true) return next();

      // New object structure { read: bool, write: bool }
      if (typeof val === 'object') {
        // Announcements is a single Access/No Access toggle.
        // Backward compatible behavior: any truthy read OR write should be treated as access.
        if (module === 'announcements') {
          if (val.read === true || val.write === true) return next();
          return deny(`You do not have access to ${module}.`);
        }
        if (level === 'read' && val.read) return next();
        if (level === 'write' && val.write) return next();
        return deny(`You have ${val.read ? 'read-only' : 'no'} access to ${module}.`);
      }
    }

    // Task 34C: Channel Partners & Teachers can send notifications (announcements) 
    // without needing explicit sub_admin-style permissions object.
    // They are still restricted to their assigned batches in the controller logic.
    if ((req.user.role === 'channel_partner' || req.user.role === 'teacher') && module === 'announcements') {
      return next();
    }

    // Any other role (student, teacher, demo, channel_partner) should NOT be hitting 
    // permission-protected admin routes. 
    return res.status(403).json({ 
      error: 'Access denied. This action requires administrative permissions.', 
      code: 'PERMISSION_DENIED' 
    });
  };
};

/**
 * Gate a route for MANAGERS ONLY, leaving every other role exactly as it was.
 *
 * `requirePermission` answers 403 for teachers and students as well as managers,
 * which is correct on an admin-only route and catastrophic on a shared one:
 * report cards, the doubt board and attendance are all used by teachers, so
 * bolting `requirePermission` onto them would lock teachers out of their own
 * work. This wrapper applies the permission check only when the caller is a
 * sub_admin; admin and teacher/student behaviour is untouched, and any existing
 * `authorize(...)` in front of the route still decides who reaches it.
 *
 * That makes it safe to adopt incrementally, which is the only way this can be
 * rolled out across a live institute without a flag day.
 */
const requireManagerPermission = (module, level = 'read') => {
  const check = requirePermission(module, level);
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Not authenticated' });
    if (req.user.role !== 'sub_admin') return next();
    return check(req, res, next);
  };
};

module.exports = { auth, authorize, hashToken, requirePermission, requireManagerPermission, requireAdminOnly, isAdminOnly,
  verifyUserSession, invalidateSessionCache,
  _internals: { getCachedUser, setCachedUser, shouldWriteLastActive, isTransientSessionError, getCachedSession, setCachedSession, invalidateSessionCache, verifyUserSession, userCache, lastActiveWrite, sessionCache, USER_CACHE_TTL_MS, LAST_ACTIVE_THROTTLE_MS, SESSION_CACHE_TTL_MS } };
