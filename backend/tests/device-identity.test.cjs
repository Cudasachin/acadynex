/**
 * device-identity.test.cjs — pure-logic guards for student device identity.
 *
 * No database and no network: creating a pg Pool does not open a connection, so
 * requiring the service is safe, and everything asserted here is the part that
 * is easy to get wrong and hard to see break — token shape, the legacy value
 * that must never be accepted as a token, human labels, and phone normalisation.
 *
 * The delivery-dependent behaviour (the 428 step-up, rotation, the cap) is
 * covered by live-e2e.test.cjs, which can see whether a channel is configured
 * and asserts the fail-open contract when it is not.
 */

'use strict';

const assert = require('assert');
const devices = require('../src/services/deviceIdentity');
const channels = require('../src/services/deviceChannels');

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } catch (error) {
    failed++;
    console.log(`  \x1b[31m✗ ${name}\x1b[0m\n    ${error.message}`);
  }
}

console.log('\n\x1b[1mDevice identity — pure logic\x1b[0m\n');

check('a minted token is opaque, prefixed and unguessable', () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const t = devices.newDeviceToken();
    assert.ok(t.startsWith('dtv1_'), `missing prefix: ${t}`);
    assert.ok(t.length > 40, `too short to carry entropy: ${t.length}`);
    assert.ok(/^[A-Za-z0-9_-]+$/.test(t), `not URL-safe: ${t}`);
    seen.add(t);
  }
  assert.strictEqual(seen.size, 200, 'tokens collided — not enough entropy');
});

check('the shape test rejects the legacy browser value', () => {
  // The old LoginPage generated 'web_' + Math.random().toString(36)... and any
  // client still holding one must not be treated as an enrolled device.
  const legacy = 'web_' + Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
  assert.strictEqual(devices.looksLikeDeviceToken(legacy), false, `accepted legacy value ${legacy}`);
  assert.strictEqual(devices.looksLikeDeviceToken(''), false);
  assert.strictEqual(devices.looksLikeDeviceToken(null), false);
  assert.strictEqual(devices.looksLikeDeviceToken(undefined), false);
  assert.strictEqual(devices.looksLikeDeviceToken('dtv1_short'), false, 'accepted a truncated token');
  assert.strictEqual(devices.looksLikeDeviceToken('dtv1_' + 'a'.repeat(43)), true);
});

check('hashing is stable, one-way and fixed width', () => {
  const token = devices.newDeviceToken();
  const hash = devices.hashToken(token);
  assert.strictEqual(hash, devices.hashToken(token), 'hash is not deterministic');
  assert.match(hash, /^[0-9a-f]{64}$/, `not a sha256 hex digest: ${hash}`);
  assert.ok(!hash.includes(token), 'the plaintext appears inside the hash');
  assert.notStrictEqual(hash, devices.hashToken(devices.newDeviceToken()));
  assert.strictEqual(devices.hashToken(''), null, 'empty input must not hash to a real digest');
  assert.strictEqual(devices.hashToken(null), null);
});

check('device labels are human and never invent a model', () => {
  const cases = [
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36', 'Chrome', 'Windows'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15', 'Safari', 'macOS'],
    ['Mozilla/5.0 (Linux; Android 13; Redmi Note 12) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128 Mobile Safari/537.36', 'Chrome', 'Android'],
    ['Mozilla/5.0 (Linux; Android 13; Redmi Note 12) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/128 Mobile Safari/537.36 wv', 'WebView', 'Android'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/128 Mobile/15E148 Safari/604.1', 'Chrome', 'iPhone'],
    ['Mozilla/5.0 (X11; Linux x86_64; rv:129.0) Gecko/20100101 Firefox/129.0', 'Firefox', 'Linux'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129 Safari/537.36 Edg/129.0.0.0', 'Edge', 'Windows'],
  ];
  for (const [ua, browser, platform] of cases) {
    const out = devices.describeDevice(ua);
    assert.strictEqual(out.browser, browser, `${ua.slice(0, 40)}… -> ${out.browser}, expected ${browser}`);
    assert.strictEqual(out.platform, platform, `${ua.slice(0, 40)}… -> ${out.platform}`);
    assert.strictEqual(out.label, `${browser} on ${platform}`);
    assert.ok(out.label.length <= 120, 'label must fit the column');
  }
});

check('an unrecognised user-agent degrades to a safe unknown', () => {
  for (const ua of ['', null, undefined, 'curl/8.4.0', 'Bot/1.0']) {
    const out = devices.describeDevice(ua);
    assert.strictEqual(out.platform, 'unknown');
    assert.strictEqual(out.browser, 'unknown');
    assert.ok(typeof out.label === 'string' && out.label.length > 0);
  }
});

check('the Android WebView is distinguished from the plain browser', () => {
  // The institute ships a wrapped Android app. Staff must be able to tell the
  // app apart from Chrome on the same phone, or "remove this device" is a guess.
  const app = devices.describeDevice('Mozilla/5.0 (Linux; Android 13; SM-A135F) AppleWebKit/537.36 Version/4.0 Chrome/128 Mobile Safari/537.36 wv');
  const browser = devices.describeDevice('Mozilla/5.0 (Linux; Android 13; SM-A135F) AppleWebKit/537.36 Chrome/128 Mobile Safari/537.36');
  assert.strictEqual(app.browser, 'WebView');
  assert.strictEqual(browser.browser, 'Chrome');
  assert.notStrictEqual(app.label, browser.label);
});

check('phone normalisation rejects unusable numbers', () => {
  assert.strictEqual(channels.normalizePhone('+91 99100 11223'), '+919910011223');
  assert.strictEqual(channels.normalizePhone('9910011223'), '9910011223');
  assert.strictEqual(channels.normalizePhone('12345'), null, 'a 5 digit value is not a phone');
  assert.strictEqual(channels.normalizePhone(''), null);
  assert.strictEqual(channels.normalizePhone(null), null);
  assert.strictEqual(channels.normalizePhone('not-a-phone'), null);
});

check('the published policy matches what the product promises', () => {
  // These three numbers are quoted in the UI and in the email copy. Changing
  // one without the other is how a student is told the wrong expiry.
  assert.strictEqual(devices.DEVICE_LIMIT, 3, 'the cap is stated to students as 3');
  assert.strictEqual(devices.CHALLENGE_TTL_MINUTES, 10, 'the email says 10 minutes');
  assert.strictEqual(devices.CHALLENGE_MAX_ATTEMPTS, 5, 'a 6-digit code must not be guessable');
});

check('a 6-digit code space is not brute-forceable within the attempt cap', () => {
  // 10^6 codes, 5 guesses per challenge: the ceiling has to stay negligible.
  const space = 900000; // randomInt(100000, 1000000)
  const odds = devices.CHALLENGE_MAX_ATTEMPTS / space;
  assert.ok(odds < 0.00001, `guessing odds per challenge are too high: ${odds}`);
});

console.log(`\n${failed === 0 ? '\x1b[32m✅' : '\x1b[31m❌'} ${passed} passed, ${failed} failed\x1b[0m\n`);
process.exit(failed === 0 ? 0 : 1);
