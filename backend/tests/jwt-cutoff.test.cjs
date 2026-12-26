/**
 * jwt-cutoff.test.cjs — the legacy "no iss/aud" JWT fallback must be a
 * time-boxed opt-in, not a permanent capability.
 *
 * Regression for F-42 / R-15: a token with a valid HS256 signature but no
 * issuer/audience used to be accepted forever, so any other service sharing
 * JWT_SECRET could mint a token this API would trust. The compatibility path
 * now only opens inside an explicitly configured window and ONLY for tokens
 * that genuinely omit iss/aud (a token with the *wrong* claims is not legacy).
 *
 * Run: node tests/jwt-cutoff.test.cjs
 */

'use strict';

let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed += 1; console.log(`  ✓ ${label}`); }
  else { failed += 1; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

const jwtLib = require('jsonwebtoken');
const path = require('path');

const ORIGINAL = {
  JWT_SECRET: process.env.JWT_SECRET,
  JWT_ISSUER: process.env.JWT_ISSUER,
  JWT_AUDIENCE: process.env.JWT_AUDIENCE,
  LEGACY_JWT_ACCEPT_UNTIL: process.env.LEGACY_JWT_ACCEPT_UNTIL,
};
function restore() {
  for (const [key, value] of Object.entries(ORIGINAL)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}
function setup() {
  process.env.JWT_SECRET = 'unit-test-jwt-secret';
  delete process.env.JWT_ISSUER;
  delete process.env.JWT_AUDIENCE;
  delete process.env.LEGACY_JWT_ACCEPT_UNTIL;
}

// Fresh module load so any "window open" decision cached at import time is
// re-evaluated per scenario (the production code must read the env at verify).
const jwtPath = path.resolve(__dirname, '..', 'src', 'utils', 'jwt.js');
function freshJwt() {
  delete require.cache[require.resolve(jwtPath)];
  return require(jwtPath);
}

function legacyToken() {
  // Explicitly omit issuer and audience — this is exactly the shim's use case.
  return jwtLib.sign({ id: 42 }, 'unit-test-jwt-secret', { algorithm: 'HS256', expiresIn: '1h' });
}
function wrongClaimsToken() {
  return jwtLib.sign({ id: 42 }, 'unit-test-jwt-secret', {
    algorithm: 'HS256', expiresIn: '1h', issuer: 'another-service', audience: 'another-app',
  });
}
function accepts(verify, token) {
  try { return verify(token); } catch { return null; }
}
const FUTURE = new Date(Date.now() + 60 * 60 * 1000).toISOString();
const PAST = new Date(Date.now() - 60 * 60 * 1000).toISOString();

(async () => {
  console.log('\n=== Legacy JWT accept-until cutoff ===\n');

  // 0. The cutoff helper must be exported for explicit testing.
  const first = freshJwt();
  check('jwt util exports legacyJwtWindowOpen', typeof first.legacyJwtWindowOpen === 'function');

  // 1. Normal, correctly issued tokens always work — no contract change there.
  setup();
  const normal = freshJwt();
  const goodToken = normal.generateToken(7);
  check('a normal iss/aud token verifies with the cutoff unset', !!accepts(normal.verifyToken, goodToken));

  // 2. In-window + explicitly set: legacy token accepted.
  setup();
  process.env.LEGACY_JWT_ACCEPT_UNTIL = FUTURE;
  const open = freshJwt();
  check('legacy token accepted while inside an explicit window', !!accepts(open.verifyToken, legacyToken()));
  if (typeof open.legacyJwtWindowOpen === 'function') {
    check('legacyJwtWindowOpen() is true in-window', open.legacyJwtWindowOpen() === true);
  }

  // 3. Out-of-window: reject.
  setup();
  process.env.LEGACY_JWT_ACCEPT_UNTIL = PAST;
  const closed = freshJwt();
  check('legacy token rejected after the cutoff', accepts(closed.verifyToken, legacyToken()) === null);
  if (typeof closed.legacyJwtWindowOpen === 'function') {
    check('legacyJwtWindowOpen() is false after the cutoff', closed.legacyJwtWindowOpen() === false);
  }

  // 4. Unset: reject (the whole point — default closed).
  setup();
  const unset = freshJwt();
  check('legacy token rejected when LEGACY_JWT_ACCEPT_UNTIL is unset', accepts(unset.verifyToken, legacyToken()) === null);
  if (typeof unset.legacyJwtWindowOpen === 'function') {
    check('legacyJwtWindowOpen() defaults to closed', unset.legacyJwtWindowOpen() === false);
  }

  // 5. Garbage value: fail closed, never inherit the shim by typo.
  setup();
  process.env.LEGACY_JWT_ACCEPT_UNTIL = 'not-a-date';
  const garbage = freshJwt();
  check('legacy token rejected when the cutoff is unparseable', accepts(garbage.verifyToken, legacyToken()) === null);

  // 6. A token from another service WITH claims is never "legacy", even in-window.
  setup();
  process.env.LEGACY_JWT_ACCEPT_UNTIL = FUTURE;
  const inWindow = freshJwt();
  check('a token with wrong iss/aud is rejected even inside the window',
    accepts(inWindow.verifyToken, wrongClaimsToken()) === null);

  // 7. Empty string is not an explicit opt-in.
  setup();
  process.env.LEGACY_JWT_ACCEPT_UNTIL = '   ';
  const blank = freshJwt();
  check('a blank cutoff is treated as unset (closed)', accepts(blank.verifyToken, legacyToken()) === null);

  restore();
  console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => {
  restore();
  console.error('jwt-cutoff test crashed:', err);
  process.exit(1);
});
