/**
 * rate-limit-matrix.test.cjs — key generators and limiter allow/deny paths.
 *
 * Covers the plan §15 account/tenant/device/room key hierarchy without needing
 * Redis or a database:
 *   - IPv6 /64 normalisation (rotation inside one /64 shares a key)
 *   - CF-Connecting-IP preference for the client IP
 *   - email hashing (no PII in keys), account/room/class scoping
 *   - socket flood guard allow/deny
 *   - live allow/deny + tenant isolation through real express middleware
 *
 * Run: node tests/rate-limit-matrix.test.cjs
 */

'use strict';

const http = require('http');

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

const security = require('../src/middleware/security');

function keyTests() {
  console.log('\nKey generators');

  const { normalizeIpForLimit, getRateLimitIp } = security;

  check('IPv4 passes through', normalizeIpForLimit('203.0.113.7') === '203.0.113.7');
  check('::ffff: prefix is stripped', normalizeIpForLimit('::ffff:203.0.113.7') === '203.0.113.7');
  const a = normalizeIpForLimit('2001:db8:abcd:12::5');
  const b = normalizeIpForLimit('2001:db8:abcd:12:0:0:0:9');
  check('same /64 collapses to one key', a === b, `${a} vs ${b}`);
  const c = normalizeIpForLimit('2001:db8:abcd:99::1');
  check('different /64 is a different key', a !== c);

  const cfReq = { headers: { 'cf-connecting-ip': '198.51.100.9' }, ip: '172.70.1.1' };
  check('CF-Connecting-IP wins over proxy ip', getRateLimitIp(cfReq) === '198.51.100.9');
  const directReq = { headers: {}, ip: '::ffff:192.0.2.44' };
  check('direct request falls back to req.ip', getRateLimitIp(directReq) === '192.0.2.44');
}

function socketTests() {
  console.log('\nSocket flood guard');

  const { checkSocketRate } = security;
  const socket = { data: {} };
  let allowed = 0;
  for (let i = 0; i < 5; i++) if (checkSocketRate(socket, 'send-batch-message', 3, 60000)) allowed++;
  check('first 3 events pass, rest are refused', allowed === 3, `${allowed}/5 passed`);
  check('other events have their own window', checkSocketRate(socket, 'batch-typing', 3, 60000) === true);
}

async function liveLimiterTests() {
  console.log('\nLive limiter allow/deny + isolation');

  const express = require('express');
  const { chatLimiter } = security;

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  // chatLimiter keys account+room from the bearer token when auth has not run.
  app.post('/api/batch-chat/:batchKey/messages', chatLimiter, (req, res) => res.json({ ok: true }));

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  const post = (token, room) => new Promise((resolve) => {
    const body = JSON.stringify({ text: 'hello' });
    const req = http.request(
      {
        host: '127.0.0.1', port, path: `/api/batch-chat/${room}/messages`, method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          Authorization: `Bearer ${token}`,
        },
      },
      (res) => {
        let out = '';
        res.on('data', (chunk) => (out += chunk));
        res.on('end', () => resolve({
          status: res.statusCode,
          retryAfter: res.headers['retry-after'],
          body: out,
        }));
      }
    );
    req.on('error', (e) => resolve({ status: 0, body: String(e) }));
    req.end(body);
  });

  // 60/min: hammer one account+room past the ceiling.
  let last;
  for (let i = 0; i < 61; i++) last = await post('token-account-a', 'room1');
  check('61st message in one account+room is throttled', last.status === 429, `got ${last.status}`);
  check('429 carries Retry-After', !!last.retryAfter, JSON.stringify(last));
  let parsed = {};
  try { parsed = JSON.parse(last.body); } catch (_) { /* asserted below */ }
  check('429 body is machine-readable', parsed.code === 'RATE_LIMITED' && Number.isFinite(parsed.retryAfterSec), last.body);

  // Isolation: another account in the same room is unaffected.
  const other = await post('token-account-b', 'room1');
  check('a second account in the same room is NOT throttled', other.status === 200, `got ${other.status}`);

  // Isolation: the same account in a different room is unaffected.
  const otherRoom = await post('token-account-a', 'room2');
  check('the same account in another room is NOT throttled', otherRoom.status === 200, `got ${otherRoom.status}`);

  await new Promise((resolve) => server.close(resolve));
}

(async () => {
  keyTests();
  socketTests();
  await liveLimiterTests();
  console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('Harness crashed:', err);
  process.exit(1);
});
