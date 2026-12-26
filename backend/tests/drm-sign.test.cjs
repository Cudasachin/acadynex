/**
 * drm-sign.test.cjs — POST /api/drm/sign must authorize before signing.
 *
 * Regression cover for a cross-tenant file/recording theft oracle: the static
 * /uploads and /class-recordings handlers treat a valid signature as full
 * authorization, but /sign used to mint a signature for ANY caller-supplied
 * path with no ownership/tenant check. Any authenticated user could therefore
 * stream any file or recording in any tenant. These tests pin the fix:
 *
 *   - a path the caller may NOT read is refused (403) and never signed
 *   - a path the caller MAY read is signed
 *   - the ownership policy (mayReadPath) is actually consulted with the user
 *   - a missing path is a 400
 *
 * No database: files.mayReadPath, signedUrl and drmService are replaced from
 * the module cache before the router is required (house style, see
 * payment-integrity.test.cjs). The real mayReadPath policy is covered by the
 * files/recording authz suites; here we pin that /sign ENFORCES it.
 *
 * Run: node tests/drm-sign.test.cjs
 */

'use strict';

const path = require('path');
const backendRoot = path.resolve(__dirname, '..');
const filesPath = path.join(backendRoot, 'src', 'routes', 'files.js');
const signedUrlPath = path.join(backendRoot, 'src', 'utils', 'signedUrl.js');
const drmServicePath = path.join(backendRoot, 'src', 'services', 'drmService.js');

let allow = true;
let mayReadCalls = [];
let signCalls = [];

require.cache[filesPath] = {
  id: filesPath, filename: filesPath, loaded: true,
  exports: {
    mayReadPath: async (user, p) => {
      mayReadCalls.push({ user, path: p });
      return allow ? { ok: true } : { ok: false, status: 403, error: 'Access denied', code: 'ACCESS_DENIED' };
    },
  },
};
require.cache[signedUrlPath] = {
  id: signedUrlPath, filename: signedUrlPath, loaded: true,
  exports: {
    normalizeStoragePath: (p) => (/^\/(uploads|class-recordings)\//.test(String(p))
      ? { ok: true, path: String(p) }
      : { ok: false, error: 'Bad path', code: 'BAD_PATH' }),
    DEFAULT_TTL_SEC: 300, MAX_BATCH_PATHS: 50,
  },
};
require.cache[drmServicePath] = {
  id: drmServicePath, filename: drmServicePath, loaded: true,
  exports: {
    signPlaybackUrl: ({ path: p }) => { signCalls.push(p); return { ok: true, url: `https://cdn.test${p}`, path: p }; },
  },
};

const router = require('../src/routes/drm');

// Pull the POST /sign handler out of the express router stack.
const layer = router.stack.find((l) => l.route && l.route.path === '/sign' && l.route.methods.post);
if (!layer) { console.error('❌ could not locate POST /sign'); process.exit(1); }
const handler = layer.route.stack[layer.route.stack.length - 1].handle;

function callSign(body, user = { id: 501, tenant_id: 1, role: 'student' }) {
  const res = {
    statusCode: 200, payload: null,
    status(c) { this.statusCode = c; return this; },
    json(d) { this.payload = d; return this; },
  };
  return Promise.resolve(handler({ body, user }, res)).then(() => res);
}

let passed = 0, failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

(async () => {
  console.log('DRM /sign authorization');

  mayReadCalls = []; signCalls = []; allow = false;
  let res = await callSign({ path: '/class-recordings/other-tenant.mp4' });
  check('unauthorized path refused with 403', res.statusCode === 403, `got ${res.statusCode}`);
  check('nothing signed', signCalls.length === 0);
  check('ownership policy consulted with the caller', mayReadCalls.length === 1 && mayReadCalls[0].user.id === 501);
  check('policy got the normalized path', mayReadCalls[0]?.path === '/class-recordings/other-tenant.mp4');

  mayReadCalls = []; signCalls = []; allow = true;
  res = await callSign({ path: '/uploads/my-assignment.pdf' });
  check('authorized path signed (200)', res.statusCode === 200, `got ${res.statusCode} ${JSON.stringify(res.payload)}`);
  check('exactly one signature minted', signCalls.length === 1);
  check('signed the authorized path', signCalls[0] === '/uploads/my-assignment.pdf');

  mayReadCalls = []; signCalls = []; allow = true;
  res = await callSign({});
  check('missing path is a 400', res.statusCode === 400, `got ${res.statusCode}`);
  check('nothing signed for a missing path', signCalls.length === 0);

  mayReadCalls = []; signCalls = []; allow = true;
  res = await callSign({ path: '../../etc/passwd' });
  check('non-storage path rejected before signing', res.statusCode === 400 && signCalls.length === 0, `got ${res.statusCode}`);

  console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('Test harness crashed:', e); process.exit(1); });