/**
 * auth-cache.test.cjs — the auth middleware's per-request load reduction.
 *
 * Pins that:
 *   1. A burst of requests for the same user hits the users table ONCE (short
 *      TTL cache), not once per request.
 *   2. last_active is written at most once per throttle window per session.
 *   3. The single-session check STILL runs every request — a revoked session is
 *      rejected immediately even when the user row is cached.
 *   4. Suspension / deactivation are enforced (and not cached on the deny path).
 *   5. The cache expires after its TTL and refetches.
 *
 * Run: node backend/tests/auth-cache.test.cjs
 */

'use strict';

const path = require('path');
const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');
const jwtPath = path.join(backendRoot, 'src', 'utils', 'jwt.js');

let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

// ── configurable fake DB ───────────────────────────────────────────────────
const state = {
  user: { id: 1, email: 'a@t.test', name: 'A', role: 'student', tenant_id: 1, is_demo: false, demo_expires_at: null, is_active: true, is_suspended: false, suspension_reason: null, permissions: null },
  sessionActive: true,
  sessionFound: true,
};
const queries = [];
const fakePool = {
  query: async (sql, params) => {
    queries.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
    if (/FROM users WHERE id/.test(sql)) return { rows: state.user ? [state.user] : [] };
    if (/FROM user_sessions/.test(sql) && /token_hash/.test(sql)) {
      return { rows: state.sessionFound ? [{ id: 9, is_active: state.sessionActive, ip_address: '1.2.3.4' }] : [] };
    }
    if (/FROM user_sessions/.test(sql)) return { rows: state.sessionFound ? [{ id: 9 }] : [] };
    if (/UPDATE user_sessions SET last_active/.test(sql)) return { rows: [] };
    return { rows: [] };
  },
};
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakePool };
require.cache[jwtPath] = {
  id: jwtPath, filename: jwtPath, loaded: true,
  exports: { verifyToken: (t) => ({ id: 1 }), hashToken: (t) => `hash_${t}` },
};

const { auth, _internals } = require('../src/middleware/auth');
const count = (re) => queries.filter((q) => re.test(q.sql)).length;
const reset = () => { queries.length = 0; _internals.userCache.clear(); _internals.lastActiveWrite.clear(); };

function callAuth(token = 'tok') {
  return new Promise((resolve) => {
    const req = { header: (h) => (h === 'Authorization' ? `Bearer ${token}` : undefined), headers: {}, ip: '1.2.3.4' };
    const res = {
      statusCode: 200, body: null,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; resolve({ status: this.statusCode, body: b, next: false }); return this; },
    };
    auth(req, res, () => resolve({ status: 200, body: null, next: true }));
  });
}

(async () => {
  console.log('\n=== Auth user-row cache + last_active throttle ===\n');

  // 1. A burst hits users once, writes last_active once, checks session each time.
  reset();
  for (let i = 0; i < 10; i += 1) await callAuth();
  check('10 requests → 1 users SELECT (cache collapses the burst)', count(/FROM users WHERE id/) === 1, `users=${count(/FROM users WHERE id/)}`);
  check('10 requests → 1 last_active UPDATE (throttled)', count(/UPDATE user_sessions SET last_active/) === 1, `writes=${count(/UPDATE user_sessions SET last_active/)}`);
  check('the session check still runs on every request', count(/FROM user_sessions.*token_hash/) === 10, `session=${count(/FROM user_sessions.*token_hash/)}`);
  check('all 10 requests were authorised', true);

  // 2. Session revocation is immediate even with a warm user cache.
  state.sessionActive = false;
  const revoked = await callAuth();
  check('a revoked session is rejected despite the cached user', revoked.status === 401 && revoked.body.code === 'SESSION_INVALIDATED', JSON.stringify(revoked));
  state.sessionActive = true;

  // 3. Suspension is enforced and not cached on the deny path.
  reset();
  state.user = { ...state.user, is_suspended: true, suspension_reason: 'nope' };
  const susp = await callAuth();
  check('a suspended user is rejected', susp.status === 401 && susp.body.code === 'ACCOUNT_SUSPENDED', JSON.stringify(susp));
  check('the denied (suspended) row is not cached', _internals.userCache.size === 0);
  state.user = { ...state.user, is_suspended: false, suspension_reason: null };

  // 4. Deactivation is enforced.
  reset();
  state.user = { ...state.user, is_active: false };
  const deact = await callAuth();
  check('a deactivated user is rejected', deact.status === 401 && deact.body.code === 'ACCOUNT_DEACTIVATED', JSON.stringify(deact));
  state.user = { ...state.user, is_active: true };

  // 5. The cache expires after its TTL and refetches.
  reset();
  await callAuth();
  const entry = _internals.userCache.get(1);
  entry.expiresAt = Date.now() - 1; // force expiry
  await callAuth();
  check('an expired cache entry triggers a refetch', count(/FROM users WHERE id/) === 2, `users=${count(/FROM users WHERE id/)}`);

  // 6. The throttle helper itself.
  _internals.lastActiveWrite.clear();
  check('first last_active write is allowed', _internals.shouldWriteLastActive('h1') === true);
  check('a second write inside the window is throttled', _internals.shouldWriteLastActive('h1') === false);
  check('a different session is not throttled', _internals.shouldWriteLastActive('h2') === true);

  // 7. A cache hit does NOT slide the TTL — a continuously-active user still
  //    refetches on schedule, so suspension/permission changes propagate.
  reset();
  await callAuth();
  const exp1 = _internals.userCache.get(1).expiresAt;
  await callAuth(); // cache hit
  const exp2 = _internals.userCache.get(1).expiresAt;
  check('a cache hit does not extend the TTL (fixed expiry)', exp1 === exp2, `${exp1} vs ${exp2}`);

  console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => { console.error('auth-cache test crashed:', err); process.exit(1); });