/**
 * socket-origin.test.cjs — SEC-004.
 *
 * A browser tab can send `Origin: null` (sandboxed iframe, file://, some
 * WebViews). Accepting it unconditionally lets any sandboxed document open an
 * authenticated socket with the victim's cookies. Null must be an explicit
 * opt-in for the Android WebView only, never the default.
 *
 * Run: node tests/socket-origin.test.cjs
 */

'use strict';

const path = require('path');

let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed += 1; console.log(`  ok ${label}`); }
  else { failed += 1; console.log(`  FAIL ${label}${detail ? ` - ${detail}` : ''}`); }
}

const modPath = path.resolve(__dirname, '..', 'src', 'utils', 'socketOrigin.js');
let mod = null;
try { mod = require(modPath); } catch (err) {
  console.log(`\n  (module not loadable yet: ${err.message})\n`);
}

const ENV = {
  FRONTEND_URL: 'https://acadynex.vita-m.com',
  SOCKET_ALLOW_NULL_ORIGIN: undefined,
  SOCKET_CORS_STRICT: undefined,
};

function isAllowed(origin, overrides = {}) {
  if (!mod || typeof mod.isSocketOriginAllowed !== 'function') return null;
  return mod.isSocketOriginAllowed(origin, { ...ENV, ...overrides });
}

console.log('\n=== Socket.IO origin policy (SEC-004) ===\n');

check('socketOrigin exports isSocketOriginAllowed', mod && typeof mod.isSocketOriginAllowed === 'function');

// Null origin is the attack path this finding is about.
check('Origin: null is rejected by default', isAllowed('null') === false);
check('Origin: null is allowed only with SOCKET_ALLOW_NULL_ORIGIN=true',
  isAllowed('null', { SOCKET_ALLOW_NULL_ORIGIN: 'true' }) === true);

// Normal browser clients still work.
check('the configured FRONTEND_URL is allowed',
  isAllowed('https://acadynex.vita-m.com') === true);
check('a different origin is rejected',
  isAllowed('https://evil.example') === false);

// Native clients send no Origin header at all.
check('a missing Origin header is allowed (native clients)',
  isAllowed(undefined) === true);
check('an empty Origin header is allowed (native clients)',
  isAllowed('') === true);

// Incident-triage escape hatch stays available but explicit.
check('SOCKET_CORS_STRICT=false restores warn-and-allow',
  isAllowed('https://evil.example', { SOCKET_CORS_STRICT: 'false' }) === true);

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} ${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
