/**
 * logout-socket.test.cjs — logout / session revocation must disconnect live
 * sockets, and only the affected user's sockets.
 *
 * Regression for F-03 / R-11: the REST endpoints used to flip `is_active` in
 * user_sessions and stop there, leaving a handshake-authenticated socket open
 * (and able to keep emitting chat / receiving events) until its next reconnect.
 * The disconnect loop already lives in utils/sessions.js; this test pins that
 * every session-invalidating endpoint actually routes through it.
 *
 * Run: node tests/logout-socket.test.cjs
 */

'use strict';

const path = require('path');
const crypto = require('crypto');

let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed += 1; console.log(`  ✓ ${label}`); }
  else { failed += 1; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}
function hash(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');

// ── fake DB ─────────────────────────────────────────────────────────────────
const H_A = hash('token-a');
const H_B = hash('token-b');
const H_C = hash('token-c');

let sessionRows;
const queries = [];
function freshSessions() {
  sessionRows = [
    { id: 5, user_id: 1, token_hash: H_B, is_active: true },
    { id: 6, user_id: 1, token_hash: H_A, is_active: true },
    { id: 7, user_id: 2, token_hash: H_C, is_active: true },
  ];
}
freshSessions();

const fakePool = {
  query: async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    queries.push({ sql: s, params });
    // logout: one token hash
    if (/UPDATE user_sessions SET is_active = false WHERE token_hash = \$1/.test(s)) {
      const rows = sessionRows.filter((r) => r.token_hash === params[0]);
      rows.forEach((r) => { r.is_active = false; });
      return { rows: [], rowCount: rows.length };
    }
    // revokeSession: one row by id, returning its hash so sockets can be found
    if (/WHERE id = \$1 AND user_id = \$2 RETURNING token_hash/.test(s)) {
      const rows = sessionRows.filter((r) => String(r.id) === String(params[0]) && String(r.user_id) === String(params[1]));
      rows.forEach((r) => { r.is_active = false; });
      return { rows: rows.map((r) => ({ token_hash: r.token_hash })), rowCount: rows.length };
    }
    // revokeOtherSessions: everything except the current hash
    if (/WHERE user_id = \$1 AND token_hash <> \$2 AND is_active = true RETURNING token_hash/.test(s)) {
      const rows = sessionRows.filter((r) => String(r.user_id) === String(params[0]) && r.token_hash !== params[1] && r.is_active);
      rows.forEach((r) => { r.is_active = false; });
      return { rows: rows.map((r) => ({ token_hash: r.token_hash })), rowCount: rows.length };
    }
    // revokeUserSessions (password change/reset): all, optionally keep one
    if (/UPDATE user_sessions[\s\S]*is_active = false[\s\S]*user_id = \$1/.test(s)) {
      const rows = sessionRows.filter((r) => String(r.user_id) === String(params[0]) && (!params[1] || r.token_hash !== params[1]));
      rows.forEach((r) => { r.is_active = false; });
      return { rows: [], rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  },
};
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakePool };

const auth = require('../src/controllers/authController');
const sessions = require('../src/utils/sessions');
const { setIo } = require('../src/utils/socketInstance');

// ── fake io / userSocketMap ─────────────────────────────────────────────────
function makeSocket(id, userId, tokenHash) {
  return {
    id,
    data: { user: { id: userId }, tokenHash },
    disconnected: false,
    events: [],
    emit(event, payload) { this.events.push({ event, payload }); return true; },
    disconnect(close) { this.disconnected = true; this.close = close; return this; },
  };
}
function installIo() {
  const sockets = new Map([
    ['sa', makeSocket('sa', 1, H_A)],
    ['sb', makeSocket('sb', 1, H_B)],
    ['sc', makeSocket('sc', 2, H_C)],
  ]);
  // Mirrors server.js's userSocketMap — a second, independent user must survive.
  const userSocketMap = new Map([['1', 'sa'], ['2', 'sc']]);
  setIo({ sockets: { sockets }, userSocketMap });
  return { sockets, userSocketMap };
}
function reqWith(token, userId, extra = {}) {
  return {
    user: { id: userId },
    header: (name) => (name === 'Authorization' && token ? `Bearer ${token}` : undefined),
    headers: {},
    params: {},
    ...extra,
  };
}
function stubRes() {
  return {
    statusCode: 200,
    payload: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.payload = p; return this; },
  };
}

(async () => {
  console.log('\n=== Logout / revocation socket disconnect ===\n');

  // 0. The helper must exist and be exported from utils/sessions.js.
  check('utils/sessions exports disconnectUserSockets', typeof sessions.disconnectUserSockets === 'function');

  // 1. logout: only the presented token's socket goes away.
  {
    const { sockets, userSocketMap } = installIo();
    freshSessions();
    queries.length = 0;
    const res = stubRes();
    await auth.logout(reqWith('token-a', 1), res);
    check('logout returns success', res.statusCode === 200 && /Logged out/.test(JSON.stringify(res.payload)), JSON.stringify(res.payload));
    check('logout marks the presented session inactive in the DB', sessionRows.find((r) => r.token_hash === H_A).is_active === false);
    check('logout disconnects that session\'s socket', sockets.get('sa').disconnected === true);
    check('logout emits session-invalidated before disconnecting', sockets.get('sa').events.some((e) => e.event === 'session-invalidated'));
    check('another session of the SAME user survives logout', sockets.get('sb').disconnected === false);
    check('another user\'s socket survives logout', sockets.get('sc').disconnected === false);
    check('another user\'s userSocketMap entry survives logout', userSocketMap.has('2'));
    check('logout issues exactly one session UPDATE', queries.filter((q) => /UPDATE user_sessions/.test(q.sql)).length === 1, `got ${queries.filter((q) => /UPDATE user_sessions/.test(q.sql)).length}`);
  }

  // 2. revokeSession: the row's token_hash identifies the socket to drop.
  {
    const { sockets } = installIo();
    freshSessions();
    queries.length = 0;
    const res = stubRes();
    await auth.revokeSession(reqWith(null, 1, { params: { id: '5' } }), res);
    check('revokeSession returns success', res.statusCode === 200, JSON.stringify(res.payload));
    check('revokeSession disconnects the revoked session\'s socket', sockets.get('sb').disconnected === true);
    check('revokeSession leaves the caller\'s other socket alone', sockets.get('sa').disconnected === false);
    check('revokeSession leaves another user alone', sockets.get('sc').disconnected === false);
  }

  // 3. revokeOtherSessions: everything except the caller's own hash.
  {
    const { sockets } = installIo();
    freshSessions();
    queries.length = 0;
    const res = stubRes();
    await auth.revokeOtherSessions(reqWith('token-a', 1, { headers: { authorization: 'Bearer token-a' } }), res);
    check('revokeOtherSessions returns success', res.statusCode === 200, JSON.stringify(res.payload));
    check('revokeOtherSessions disconnects the other session', sockets.get('sb').disconnected === true);
    check('revokeOtherSessions keeps the caller\'s socket', sockets.get('sa').disconnected === false);
    check('revokeOtherSessions leaves another user alone', sockets.get('sc').disconnected === false);
  }

  // 4. The shared helper itself: whole-user disconnect, other users untouched.
  if (typeof sessions.disconnectUserSockets === 'function') {
    const { sockets } = installIo();
    const count = sessions.disconnectUserSockets(1);
    check('disconnectUserSockets disconnects both of the user\'s sockets',
      sockets.get('sa').disconnected && sockets.get('sb').disconnected);
    check('disconnectUserSockets returns the number disconnected', count === 2, `got ${count}`);
    check('disconnectUserSockets never touches another user', sockets.get('sc').disconnected === false);
  }

  // 5. Password-change path still keeps the caller's own socket (regression).
  {
    const { sockets } = installIo();
    freshSessions();
    await sessions.revokeUserSessions(1, { keepTokenHash: H_A });
    check('revokeUserSessions keeps the current session\'s socket', sockets.get('sa').disconnected === false);
    check('revokeUserSessions drops the other socket', sockets.get('sb').disconnected === true);
    check('revokeUserSessions never touches another user', sockets.get('sc').disconnected === false);
  }

  console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => {
  console.error('logout-socket test crashed:', err);
  process.exit(1);
});
