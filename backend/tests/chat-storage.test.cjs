/**
 * chat-storage.test.cjs — the scryptSync key-derivation cache, NO database.
 *
 * The perf fix memoizes crypto.scryptSync (a deliberately expensive KDF) per key
 * material. These checks prove it is behaviour-preserving:
 *   - encrypt/decrypt round-trip still works (v1 + legacy v0),
 *   - the cached key is byte-identical to a fresh scrypt derivation,
 *   - repeated encrypt/decrypt no longer re-runs scrypt.
 *
 * Run: node backend/tests/chat-storage.test.cjs
 */

'use strict';

// Must be set BEFORE requiring chatStorage (it captures the key at load and
// exits if neither CHAT_ENCRYPTION_KEY nor JWT_SECRET is present).
process.env.JWT_SECRET = 'test-chat-secret-for-unit-tests-only';
delete process.env.CHAT_ENCRYPTION_KEY;

const crypto = require('crypto');

let scryptCalls = 0;
const origScrypt = crypto.scryptSync;
crypto.scryptSync = function (...args) { scryptCalls += 1; return origScrypt.apply(this, args); };

const chat = require('../src/utils/chatStorage');

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n=== chat storage: scrypt key cache ===\n');

const secret = 'hello batch chat — unicode ✓';
const enc = chat._encrypt(secret);
check('encrypt emits the v1 format', enc.startsWith('v1:'));
check('decrypt round-trips', chat._decrypt(enc) === secret);

// Independently decrypt with a FRESH scrypt key: proves the cached key is
// byte-identical, i.e. the ciphertext format did not change.
const [ivHex, dataHex] = enc.slice(3).split(':');
const freshKey = origScrypt(process.env.JWT_SECRET, 'edusuite-salt', 32);
const d = crypto.createDecipheriv('aes-256-cbc', freshKey, Buffer.from(ivHex, 'hex'));
let independentlyDecrypted = d.update(dataHex, 'hex', 'utf8');
independentlyDecrypted += d.final('utf8');
check('cached key matches a fresh scrypt derivation (ciphertext unchanged)', independentlyDecrypted === secret);

// The whole point: repeated writes must not re-run the KDF.
const beforeEnc = scryptCalls;
for (let i = 0; i < 50; i += 1) chat._encrypt(`message ${i}`);
check('50 more encrypts do not re-derive the key', scryptCalls === beforeEnc, `scrypt ${beforeEnc} → ${scryptCalls}`);

const beforeDec = scryptCalls;
for (let i = 0; i < 50; i += 1) chat._decrypt(enc);
check('50 more decrypts do not re-derive the key', scryptCalls === beforeDec, `scrypt ${beforeDec} → ${scryptCalls}`);

// Legacy v0 (no 'v1:' prefix) still decrypts, and its key is cached too.
const legacyKey = origScrypt(process.env.JWT_SECRET, 'edusuite-salt', 32);
const liv = crypto.randomBytes(16);
const lc = crypto.createCipheriv('aes-256-cbc', legacyKey, liv);
let legacyHex = lc.update('legacy message', 'utf8', 'hex');
legacyHex += lc.final('hex');
const legacyBlob = `${liv.toString('hex')}:${legacyHex}`;
check('legacy v0 blob still decrypts', chat._decrypt(legacyBlob) === 'legacy message');

console.log(`\n${passed} passed, ${failed} failed (scrypt ran ${scryptCalls}× total)\n`);
process.exit(failed ? 1 : 0);