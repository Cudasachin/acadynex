'use strict';

const pool = require('../config/database');
const { getIo } = require('./socketInstance');

/**
 * Disconnect live sockets for exactly one user.
 *
 * Socket auth is handshake-only, so flipping `is_active` in user_sessions is not
 * enough: an already-connected socket keeps emitting chat and receiving events
 * until it reconnects. Every session-invalidating path must call this helper.
 *
 * `tokenHash` / `tokenHashes` narrow the disconnect to specific sessions (one
 * device logging out must not sign out the user's other devices);
 * `keepTokenHash` preserves the caller's own socket. The user id check is
 * deliberate: another user's sockets are never touched.
 *
 * Returns the number of sockets actually disconnected (0 when io is not ready).
 */
function disconnectUserSockets(userId, {
  keepTokenHash = null,
  tokenHash = null,
  tokenHashes = null,
  message = 'Your session was signed out. Please sign in again.',
} = {}) {
  const io = getIo();
  if (!io) return 0;

  const only = Array.isArray(tokenHashes) ? new Set(tokenHashes.map(String)) : null;
  let disconnected = 0;

  for (const socket of io.sockets?.sockets?.values() || []) {
    if (String(socket.data?.user?.id) !== String(userId)) continue;
    const socketHash = socket.data?.tokenHash;
    if (tokenHash && socketHash !== tokenHash) continue;
    if (only && !only.has(String(socketHash))) continue;
    if (keepTokenHash && socketHash === keepTokenHash) continue;
    try {
      socket.emit('session-invalidated', { message });
      socket.disconnect(true);
      disconnected += 1;
    } catch {
      // A socket that is already gone cannot be disconnected again.
    }
  }
  return disconnected;
}

/**
 * Invalidate a user's sessions and disconnect every socket that belongs to
 * them. A password change is a credential rotation: a token stolen before it
 * must stop working, not merely be replaced by a new password on the next
 * login attempt.
 *
 * `keepTokenHash` keeps the caller's own session (self-service password
 * change); pass null/omit it for an admin reset, where every session goes.
 */
async function revokeUserSessions(userId, { keepTokenHash = null } = {}) {
  await pool.query(
    `UPDATE user_sessions
        SET is_active = false
      WHERE user_id = $1
        AND ($2::text IS NULL OR token_hash <> $2)`,
    [userId, keepTokenHash]
  );

  try {
    const { invalidateSessionCache } = require('../middleware/auth');
    if (typeof invalidateSessionCache === 'function') {
      invalidateSessionCache({ userId, keepTokenHash });
    }
  } catch { /* avoid circular require issues during minimal tests */ }

  disconnectUserSockets(userId, {
    keepTokenHash,
    message: 'Your password changed. Please sign in again.',
  });
}

module.exports = { revokeUserSessions, disconnectUserSockets };
