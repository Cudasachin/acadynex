/**
 * startup-guards.test.cjs — production must fail fast on placeholder secrets;
 * local development must keep working.
 *
 * Regression for F-33 / F-09 / R-09 / R-14: a production process booted with a
 * public CHANGE_ME secret either cannot join classes or lets an attacker sign
 * moderator tokens / Razorpay webhooks. The boot guard names the VARIABLES that
 * need rotating and never prints their values. Razorpay signature verification
 * also fails closed on a placeholder secret, independently of boot mode.
 *
 * Run: node tests/startup-guards.test.cjs
 */

'use strict';

const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed += 1; console.log(`  ✓ ${label}`); }
  else { failed += 1; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

const backendRoot = path.resolve(__dirname, '..');
const sigPath = path.join(backendRoot, 'src', 'utils', 'webhookSignature.js');
const sig = require(sigPath);

const PM_PLACEHOLDER = 'CHANGE_ME_startup_guard_test_placeholder';
const RP_PLACEHOLDER = 'secret_here_startup_guard_test';
const PM_REAL = 'prod_like_random_secret_9f3a7c2e1b8d4650';
const RP_REAL = 'whsec_prod_like_random_7d41c9b2e8a6f035';

function withEnv(env, fn) {
  const keys = Object.keys(env);
  const saved = keys.map((k) => [k, process.env[k]]);
  keys.forEach((k) => { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; });
  try { return fn(); } finally { saved.forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; }); }
}

(async () => {
  console.log('\n=== Production placeholder-secret guards ===\n');

  // 0. Required exports.
  check('webhookSignature exports isPlaceholderSecret', typeof sig.isPlaceholderSecret === 'function');
  check('webhookSignature exports assertProductionSecrets', typeof sig.assertProductionSecrets === 'function');

  if (typeof sig.isPlaceholderSecret === 'function') {
    check('CHANGE_ME is placeholder-like', sig.isPlaceholderSecret(PM_PLACEHOLDER) === true);
    check('secret_here is placeholder-like', sig.isPlaceholderSecret(RP_PLACEHOLDER) === true);
    check('an unset secret is placeholder-like', sig.isPlaceholderSecret(undefined) === true);
    check('a whitespace secret is placeholder-like', sig.isPlaceholderSecret('   ') === true);
    check('a rotated secret is not placeholder-like', sig.isPlaceholderSecret(PM_REAL) === false);
  }

  // 1. Razorpay verification must fail closed on placeholder secrets.
  {
    const raw = Buffer.from('{"event":"payment.captured"}', 'utf8');
    const goodSignature = crypto.createHmac('sha256', RP_REAL).update(raw).digest('hex');
    check('a correctly signed webhook verifies with a real secret',
      sig.verifyRazorpaySignature(raw, goodSignature, RP_REAL) === true);
    const placeholderSignature = crypto.createHmac('sha256', RP_PLACEHOLDER).update(raw).digest('hex');
    check('a correctly signed webhook is REJECTED with a placeholder secret',
      sig.verifyRazorpaySignature(raw, placeholderSignature, RP_PLACEHOLDER) === false);
    check('a wrong signature is still rejected with a real secret',
      sig.verifyRazorpaySignature(raw, '0'.repeat(64), RP_REAL) === false);
  }

  // 2. Boot guard: production + placeholders → throw, naming variables not values.
  if (typeof sig.assertProductionSecrets === 'function') {
    let error = null;
    withEnv({
      NODE_ENV: 'production',
      PLUGNMEET_API_SECRET: PM_PLACEHOLDER,
      RAZORPAY_WEBHOOK_SECRET: RP_PLACEHOLDER,
      RAZORPAY_KEY_ID: 'rzp_test_configured',
      RAZORPAY_KEY_SECRET: RP_REAL,
    }, () => {
      try { sig.assertProductionSecrets(); } catch (e) { error = e; }
    });
    check('production with both placeholders throws', error !== null);
    const msg = error ? String(error.message) : '';
    check('the error names PLUGNMEET_API_SECRET', msg.includes('PLUGNMEET_API_SECRET'), msg);
    check('the error names RAZORPAY_WEBHOOK_SECRET', msg.includes('RAZORPAY_WEBHOOK_SECRET'), msg);
    check('the error does NOT print the secret values',
      !msg.includes(PM_PLACEHOLDER) && !msg.includes(RP_PLACEHOLDER), msg);

    let unsetError = null;
    withEnv({ NODE_ENV: 'production', PLUGNMEET_API_SECRET: undefined, RAZORPAY_WEBHOOK_SECRET: '' }, () => {
      try { sig.assertProductionSecrets(); } catch (e) { unsetError = e; }
    });
    check('production with missing/unset secrets throws', unsetError !== null);

    let okError = null;
    withEnv({
      NODE_ENV: 'production',
      PLUGNMEET_API_SECRET: PM_REAL,
      RAZORPAY_WEBHOOK_SECRET: RP_REAL,
      RAZORPAY_KEY_ID: 'rzp_test_configured',
      RAZORPAY_KEY_SECRET: RP_REAL,
    }, () => {
      try { sig.assertProductionSecrets(); } catch (e) { okError = e; }
    });
    check('production with rotated secrets boots', okError === null, okError && okError.message);

    // SEC-006: Razorpay is optional. A payments-disabled deployment has no
    // key pair and no webhook secret; that must not block the classroom.
    let optionalError = null;
    withEnv({
      NODE_ENV: 'production',
      PLUGNMEET_API_SECRET: PM_REAL,
      RAZORPAY_WEBHOOK_SECRET: '',
      RAZORPAY_KEY_ID: undefined,
      RAZORPAY_KEY_SECRET: undefined,
    }, () => {
      try { sig.assertProductionSecrets(); } catch (e) { optionalError = e; }
    });
    check('production without Razorpay configured boots with no webhook secret',
      optionalError === null, optionalError && optionalError.message);

    // But once either Razorpay credential is present, the webhook secret is
    // mandatory: webhooks must never be verifiable with an empty key.
    let configuredMissing = null;
    withEnv({
      NODE_ENV: 'production',
      PLUGNMEET_API_SECRET: PM_REAL,
      RAZORPAY_WEBHOOK_SECRET: '',
      RAZORPAY_KEY_ID: 'rzp_test_configured',
      RAZORPAY_KEY_SECRET: RP_REAL,
    }, () => {
      try { sig.assertProductionSecrets(); } catch (e) { configuredMissing = e; }
    });
    check('a configured Razorpay requires RAZORPAY_WEBHOOK_SECRET', configuredMissing !== null);
    check('the Razorpay error names RAZORPAY_WEBHOOK_SECRET',
      configuredMissing !== null && String(configuredMissing.message).includes('RAZORPAY_WEBHOOK_SECRET'));

    let devError = null;
    withEnv({ NODE_ENV: 'development', PLUGNMEET_API_SECRET: PM_PLACEHOLDER, RAZORPAY_WEBHOOK_SECRET: RP_PLACEHOLDER }, () => {
      try { sig.assertProductionSecrets(); } catch (e) { devError = e; }
    });
    check('local development with placeholders still boots', devError === null, devError && devError.message);
  }

  // 3. Real server.js boot: the guard must run BEFORE listen/DB work.
  {
    const childEnv = {
      ...process.env,
      NODE_ENV: 'production',
      DB_HOST: '127.0.0.1', DB_PORT: '5432', DB_NAME: 'unit_test',
      DB_USER: 'unit_test', DB_PASSWORD: 'unit_test_db_password',
      JWT_SECRET: 'unit_test_jwt_secret_for_boot_guard', JWT_EXPIRE: '7d',
      FRONTEND_URL: 'http://localhost:3000', BACKEND_URL: 'http://localhost:4000',
      PLUGNMEET_API_KEY: 'unit-test-key',
      PLUGNMEET_API_SECRET: PM_PLACEHOLDER,
      RAZORPAY_WEBHOOK_SECRET: RP_PLACEHOLDER,
      RAZORPAY_KEY_ID: 'rzp_test_configured',
      RAZORPAY_KEY_SECRET: RP_REAL,
    };
    const result = spawnSync(process.execPath, [path.join(backendRoot, 'src', 'server.js')], {
      cwd: backendRoot,
      env: childEnv,
      encoding: 'utf8',
      timeout: 20000,
    });
    const out = `${result.stdout || ''}${result.stderr || ''}`;
    check('server.js exits non-zero in production with placeholders', result.status === 1, `status=${result.status}, signal=${result.signal}, stderr=${(result.stderr || '').slice(0, 300)}`);
    check('server.js boot output names PLUGNMEET_API_SECRET', out.includes('PLUGNMEET_API_SECRET'), out.slice(0, 300));
    check('server.js boot output names RAZORPAY_WEBHOOK_SECRET', out.includes('RAZORPAY_WEBHOOK_SECRET'), out.slice(0, 300));
    check('server.js boot output does not print secret values',
      !out.includes(PM_PLACEHOLDER) && !out.includes(RP_PLACEHOLDER), out.slice(0, 300));
  }

  console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => {
  console.error('startup-guards test crashed:', err);
  process.exit(1);
});
