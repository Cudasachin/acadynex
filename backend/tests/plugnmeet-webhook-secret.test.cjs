'use strict';

/**
 * plugnmeet-webhook-secret.test.cjs — the plugNmeet webhook must FAIL CLOSED
 * when PLUGNMEET_API_SECRET is unset or the public CHANGE_ME placeholder.
 *
 * A delivery signed with the committed placeholder is forgeable by anyone who
 * has read the source, so it must be rejected even though its JWT signature is
 * technically "valid". A properly rotated private secret still verifies.
 *
 * Run: node tests/plugnmeet-webhook-secret.test.cjs
 */

const path = require('path');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

let passed = 0;
let failed = 0;
function check(label, cond, detail) {
  if (cond) { passed += 1; console.log(`  ✓ ${label}`); }
  else { failed += 1; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');
const cucPath = path.join(backendRoot, 'src', 'controllers', 'classUnitController.js');
const ctrlPath = path.join(backendRoot, 'src', 'controllers', 'webhookController.js');

// Mock the pool + classUnitController so the controller loads without a DB.
const fakePool = {
  query: async () => ({ rows: [] }),
  connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
};
require.cache[require.resolve(dbPath)] = { id: dbPath, filename: dbPath, loaded: true, exports: fakePool };
require.cache[require.resolve(cucPath)] = {
  id: cucPath, filename: cucPath, loaded: true,
  exports: { processClassCompletion: async () => ({ ok: true }) },
};

const PLACEHOLDER = 'CHANGE_ME_acadynex_plugnmeet_secret_min_32_chars';
const REAL = 'acadynex_test_private_secret_32_chars_ok';
const API_KEY = 'ACADYNEX_PLUGNMEET_KEY';

function sign(bodyStr, secret) {
  const sha = crypto.createHash('sha256').update(bodyStr).digest('base64');
  return jwt.sign({ sha256: sha }, secret, {
    algorithm: 'HS256', issuer: API_KEY, expiresIn: '5m', jwtid: crypto.randomUUID(),
  });
}

// Fresh controller load per scenario so the captured secret matches the env.
async function deliver(secretEnv, signSecret) {
  delete require.cache[require.resolve(ctrlPath)];
  if (secretEnv === null) delete process.env.PLUGNMEET_API_SECRET;
  else process.env.PLUGNMEET_API_SECRET = secretEnv;
  process.env.PLUGNMEET_API_KEY = API_KEY;
  const ctrl = require(ctrlPath);
  const body = JSON.stringify({ event: 'recording_ready', room: { room_id: 'acadynex-class-1' } });
  const req = { rawBody: body, headers: { authorization: sign(body, signSecret) } };
  const res = {
    statusCode: 200, payload: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.payload = p; return this; },
  };
  await ctrl.handlePlugNmeetWebhook(req, res);
  return res;
}

(async () => {
  console.log('\n=== plugNmeet webhook secret hardening ===\n');

  const ph = await deliver(PLACEHOLDER, PLACEHOLDER);
  check('placeholder secret rejects a correctly-signed delivery (401)', ph.statusCode === 401, `got ${ph.statusCode}`);

  const unset = await deliver(null, PLACEHOLDER);
  check('unset secret rejects delivery (401)', unset.statusCode === 401, `got ${unset.statusCode}`);

  const real = await deliver(REAL, REAL);
  check('rotated private secret accepts a valid delivery (not 401)', real.statusCode !== 401, `got ${real.statusCode}`);

  const forged = await deliver(REAL, PLACEHOLDER);
  check('private secret rejects a placeholder-signed forgery (401)', forged.statusCode === 401, `got ${forged.statusCode}`);

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('Test harness crashed:', e); process.exit(1); });