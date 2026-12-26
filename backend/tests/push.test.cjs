/**
 * push.test.cjs — pure push validation + payload shape. NO database.
 * Requires ONLY services/pushService.js pure helpers (validateSubscription,
 * buildPushPayload, vapid helpers). Run: node backend/tests/push.test.cjs
 */

'use strict';

// Deterministic VAPID assertions regardless of local env.
delete process.env.VAPID_PUBLIC_KEY;
delete process.env.VAPID_PRIVATE_KEY;

const {
  FLAG,
  validateSubscription,
  buildPushPayload,
  vapidConfigured,
  vapidPublicKey,
} = require('../src/services/pushService');

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

const GOOD = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/abc123',
  keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
};

console.log('\n=== push: flag + subscription validation ===\n');
check('flag is mobile.push', FLAG === 'mobile.push', FLAG);
check('valid subscription passes, platform defaults to web',
  (() => { const r = validateSubscription(GOOD); return r.ok && r.subscription.platform === 'web'; })());
check('missing endpoint rejected', validateSubscription({ keys: GOOD.keys }).ok === false);
check('non-https endpoint rejected',
  validateSubscription({ ...GOOD, endpoint: 'http://evil.example/push' }).ok === false);
check('localhost http rejected (SSRF)',
  validateSubscription({ ...GOOD, endpoint: 'http://localhost:3000/push' }).ok === false);
check('https loopback rejected (SSRF)',
  validateSubscription({ ...GOOD, endpoint: 'https://127.0.0.1/push' }).ok === false);
check('https localhost rejected (SSRF)',
  validateSubscription({ ...GOOD, endpoint: 'https://localhost/push' }).ok === false);
check('https private IP rejected (SSRF)',
  validateSubscription({ ...GOOD, endpoint: 'https://192.168.1.10/push' }).ok === false);
check('https metadata IP rejected (SSRF)',
  validateSubscription({ ...GOOD, endpoint: 'https://169.254.169.254/latest/meta-data/' }).ok === false);
check('https IPv6 loopback rejected (SSRF)',
  validateSubscription({ ...GOOD, endpoint: 'https://[::1]/push' }).ok === false);
check('public https push service still allowed',
  validateSubscription({ ...GOOD, endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/abc' }).ok === true);
check('keys missing p256dh rejected',
  validateSubscription({ ...GOOD, keys: { auth: 'x' } }).ok === false);
check('non-object keys rejected',
  validateSubscription({ ...GOOD, keys: 'nope' }).ok === false);
check('bad platform rejected',
  validateSubscription({ ...GOOD, platform: 'windows-phone' }).ok === false);

console.log('\n=== push: payload shape + vapid ===\n');
check('payload shape ok (title/body/url/tag)',
  (() => {
    const r = buildPushPayload({ title: ' Class live ', message: ' Join now ', url: '/dashboard/classes?id=1', tag: 'live' });
    return r.ok && r.payload.title === 'Class live' && r.payload.body === 'Join now'
      && r.payload.url === '/dashboard/classes?id=1' && r.payload.tag === 'live';
  })());
check('missing title rejected', buildPushPayload({ message: 'hi' }).ok === false);
check('overlong title rejected', buildPushPayload({ title: 'x'.repeat(121), message: 'hi' }).ok === false);
check('absolute url rejected', buildPushPayload({ title: 't', message: 'm', url: 'https://evil.example' }).ok === false);
check('vapid unconfigured when env absent', vapidConfigured() === false && vapidPublicKey() === null);
check('vapid configured when env set',
  (() => {
    process.env.VAPID_PUBLIC_KEY = 'pub';
    process.env.VAPID_PRIVATE_KEY = 'priv';
    const ok = vapidConfigured() === true && vapidPublicKey() === 'pub';
    delete process.env.VAPID_PUBLIC_KEY;
    delete process.env.VAPID_PRIVATE_KEY;
    return ok;
  })());

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
