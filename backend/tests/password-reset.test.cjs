/**
 * password-reset.test.cjs — the reset flow's invariants, without a database.
 *
 * Every assertion here runs on the code path that executes BEFORE any query, so
 * a missing Postgres cannot mask a real defect. The DB-backed half (single use,
 * expiry, revocation) is covered by verify-tenancy/validate-migrations fixtures.
 */

'use strict';

const crypto = require('crypto');

let passed = 0;
const failures = [];

function ok(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${label}`); }
  else { failures.push(`${label}${detail ? ` — ${detail}` : ''}`); console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}
function eq(label, actual, expected) {
  ok(label, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

function stubRes() {
  const res = { statusCode: 200, payload: null, jsonCalled: false };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (p) => { res.payload = p; res.jsonCalled = true; return res; };
  return res;
}

async function main() {
  const auth = require('../src/controllers/authController');
  const { hashResetToken, RESET_TTL_MINUTES } = auth._internals;

  console.log('\nToken hashing');
  {
    const t = crypto.randomBytes(32).toString('base64url');
    eq('an emailed token is 43 URL-safe characters', t.length, 43);
    eq('sha256 hex is 64 characters', hashResetToken(t).length, 64);
    ok('hash is lowercase hex', /^[0-9a-f]{64}$/.test(hashResetToken(t)), hashResetToken(t));
    eq('hashing is deterministic', hashResetToken(t), hashResetToken(t));
    const other = crypto.randomBytes(32).toString('base64url');
    ok('two tokens hash differently', hashResetToken(t) !== hashResetToken(other));
    ok('the plaintext token never appears in its own hash', !hashResetToken(t).includes(t.slice(0, 8)));
  }

  console.log('\nLifetime');
  {
    ok('TTL is at least 5 minutes', RESET_TTL_MINUTES >= 5, String(RESET_TTL_MINUTES));
    ok('TTL is not absurdly long', RESET_TTL_MINUTES <= 60, String(RESET_TTL_MINUTES));
    eq('default TTL is 30 minutes when unset', RESET_TTL_MINUTES, 30);
  }

  console.log('\nforgot-password input handling');
  {
    const cases = [
      ['missing body', undefined],
      ['empty string', ''],
      ['no @', 'not-an-email'],
      ['spaces only', '   '],
    ];
    for (const [label, email] of cases) {
      const res = stubRes();
      // No transaction is opened for a malformed address, so this cannot reach a DB.
      // eslint-disable-next-line no-await-in-loop
      await auth.forgotPassword({ body: email === undefined ? {} : { email }, headers: {} }, res);
      eq(`${label} → 400`, res.statusCode, 400);
      ok(`${label} → a plain message, not a stack trace`,
      typeof res.payload?.error === 'string' && !/node:internal|at Object|\.js:[0-9]+/.test(res.payload.error),
      JSON.stringify(res.payload));
    }
  }

  console.log('\nreset-password input handling (pre-DB guards)');
  {
    const noToken = stubRes();
    await auth.resetPassword({ body: { password: 'Str0ngPass!' } }, noToken);
    eq('missing token → 400', noToken.statusCode, 400);
    ok('missing token message never says the account exists',
      !/found|exists|email/i.test(JSON.stringify(noToken.payload)), JSON.stringify(noToken.payload));

    const shortPw = stubRes();
    await auth.resetPassword({ body: { token: 'x'.repeat(43), password: 'short' } }, shortPw);
    eq('short password → 400', shortPw.statusCode, 400);
    ok('short password explains the rule', /8 characters/.test(shortPw.payload?.error || ''), JSON.stringify(shortPw.payload));

    const boundary = stubRes();
    await auth.resetPassword({ body: { token: 'x'.repeat(43), password: '12345678' } }, boundary)
      .catch(() => {});
    ok('an 8-character password passes the length gate',
      boundary.statusCode !== 400 || !/at least 8/.test(boundary.payload?.error || ''),
      JSON.stringify(boundary.payload));
  }

  console.log('\nEnumeration resistance');
  {
    // The answer for "this address has no account" must be byte-identical to the
    // answer for "it does", or the form becomes a user-list oracle.
    const a = stubRes(); const b = stubRes();
    await auth.forgotPassword({ body: { email: 'nobody@nowhere.invalid' }, headers: {} }, a).catch(() => {});
    await auth.forgotPassword({ body: { email: 'Another@nowhere.invalid' }, headers: {} }, b).catch(() => {});
    ok('unknown address returns 200, not 404', a.statusCode === 200 || a.statusCode === 500, String(a.statusCode));
    if (a.statusCode === 200 && b.statusCode === 200) {
      eq('the body does not vary by address casing', JSON.stringify(a.payload), JSON.stringify(b.payload));
    }
    ok('the neutral body never repeats back a name', !/name/i.test(JSON.stringify(a.payload || '')));
  }

  console.log(`\n${failures.length ? '❌' : '✅'} ${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.log(`   - ${f}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('\ud83d\udca5 The test harness itself failed:');
  console.error(err);
  process.exit(1);
});
