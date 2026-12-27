'use strict';
/**
 * gen-nats-keys.cjs — Generate a fresh set of NATS nkey/xkey pairs for plugNmeet.
 *
 * NATS nkeys are base32(prefix || payload || crc16(payload-prefix)) with the
 * CRC16 stored LITTLE-endian — the order official nkeys.js/nats-server use
 * (binary.LittleEndian). This generator reproduces that encoding exactly:
 *
 *   - CRC16-CCITT (poly 0x1021, init 0, no reflection), appended LE;
 *   - ed25519 for user/account pairs;
 *   - **x25519** for the curve (xkey) pair — an earlier version wrongly used
 *     ed25519 there, and a big-endian CRC everywhere, so keys produced here
 *     were rejected by nats-server with "authorization error"/invalid
 *     checksum (docs/upgrade/04 F24).
 *
 * Every output is self-checked below by decoding it back and recomputing the
 * CRC the way nats-server does, so a future encoding drift fails loudly here
 * instead of at cluster boot.
 *
 * Usage:
 *   node gen-nats-keys.cjs
 *
 * Output: { user, account, curve } with `seed` and `public` keys each.
 *
 * The auth_callout issuer pair is an ACCOUNT key (SA seed / AC public) — the
 * issuer signs the authorization JWTs nats-server verifies; an operator (SO/O)
 * pair here is rejected.
 *   - config.yaml       nats_info: nkey / auth_callout_issuer_private / auth_callout_xkey_private  <- seeds
 *   - nats-server.conf  users[].nkey / auth_callout.issuer / auth_callout.xkey                    <- public keys
 *
 * For long-lived/prod installs prefer `nsc` (see infrastructure/plugnmeet/README.md);
 * this tool is the quick path for local and single-node setups.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PREFIX_BYTE_SEED     = 18 << 3; // 144 -> base32 'S'
const PREFIX_BYTE_USER     = 20 << 3; // 160 -> base32 'U'
const PREFIX_BYTE_ACCOUNT  = 0 << 3;  // 0 -> base32 'A' (auth_callout issuer is an ACCOUNT key)
const PREFIX_BYTE_CURVE    = 23 << 3; // 184 -> base32 'X'

const B32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32Encode(bytes) {
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function base32Decode(str) {
  let bits = 0, value = 0;
  const out = [];
  for (const ch of str.toUpperCase()) {
    const idx = B32_ALPHABET.indexOf(ch);
    if (idx === -1) throw new Error(`invalid base32 character: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

// CRC16-CCITT (poly 0x1021, init 0, no reflection) — matches the nkeys package.
function crc16(data) {
  let crc = 0;
  for (const b of data) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) {
      crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) : (crc << 1);
      crc &= 0xffff;
    }
  }
  return crc;
}

// CRC16 stored LITTLE-endian: low byte first (binary.LittleEndian in nats-server).
function crc16LE(data) {
  const crc = crc16(data);
  return Buffer.from([crc & 0xff, crc >> 8]);
}

// Public key: base32(prefix || payload || crc16LE(prefix||payload))
function encode(prefix, payload) {
  const body = Buffer.concat([Buffer.from([prefix]), payload]);
  return base32Encode(Buffer.concat([body, crc16LE(body)]));
}

// Seed: base32(b1 || b2 || payload || crc16LE(b1||b2||payload))
function encodeSeed(typePrefix, seedBytes) {
  const b1 = PREFIX_BYTE_SEED | (typePrefix >> 5);
  const b2 = (typePrefix & 31) << 3;
  const body = Buffer.concat([Buffer.from([b1, b2]), seedBytes]);
  return base32Encode(Buffer.concat([body, crc16LE(body)]));
}

/**
 * Decode any nkey/xkey and verify its CRC the way nats-server does.
 * Returns { prefix, payload } or throws.
 */
function decodeAndVerify(key) {
  const raw = base32Decode(key);
  if (raw.length < 3) throw new Error('key too short');
  const body = raw.subarray(0, raw.length - 2);
  const stored = raw.subarray(raw.length - 2);
  const expected = crc16LE(body);
  if (stored[0] !== expected[0] || stored[1] !== expected[1]) {
    throw new Error(
      `CRC mismatch (stored ${stored.toString('hex')}, expected ${expected.toString('hex')}) — ` +
      'not a valid nkey: check CRC byte order and payload'
    );
  }
  return { prefix: body[0], payload: body.subarray(1) };
}

function makeEd25519Pair(typePrefix) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const rawPriv = privateKey.export({ type: 'pkcs8', format: 'der' });
  const seed = rawPriv.subarray(rawPriv.length - 32);
  const pub = publicKey.export({ type: 'spki', format: 'der' });
  const pubRaw = pub.subarray(pub.length - 32);
  return { seed: encodeSeed(typePrefix, seed), public: encode(typePrefix, pubRaw) };
}

// The curve (xkey) pair MUST be x25519: nats-server derives the shared secret
// with X25519, so an ed25519 key here is structurally wrong even when the
// encoding is perfect (docs/upgrade/04 F24).
function makeX25519Pair(typePrefix) {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('x25519');
  const rawPriv = privateKey.export({ type: 'pkcs8', format: 'der' });
  const seed = rawPriv.subarray(rawPriv.length - 32);
  const pub = publicKey.export({ type: 'spki', format: 'der' });
  const pubRaw = pub.subarray(pub.length - 32);
  return { seed: encodeSeed(typePrefix, seed), public: encode(typePrefix, pubRaw) };
}

function assert(cond, msg) { if (cond === false) throw new Error(msg); }

const user     = makeEd25519Pair(PREFIX_BYTE_USER);
const account  = makeEd25519Pair(PREFIX_BYTE_ACCOUNT);
const curve    = makeX25519Pair(PREFIX_BYTE_CURVE);

assert(user.public.startsWith('U'), 'user public should start with U');
assert(user.seed.startsWith('SU'), 'user seed should start with SU');
assert(account.public.startsWith('A'), 'account public should start with A');
assert(account.seed.startsWith('SA'), 'account seed should start with SA');
assert(curve.public.startsWith('X'), 'curve public should start with X');
assert(curve.seed.startsWith('SX'), 'curve seed should start with SX');

// Self-check: every generated key must survive a nats-server-style CRC verify.
for (const [name, pair] of Object.entries({ user, account, curve })) {
  decodeAndVerify(pair.public);
  decodeAndVerify(pair.seed);
  // xkey payload must be a 32-byte X25519 public key
  if (name === 'curve') {
    assert(decodeAndVerify(pair.public).payload.length === 32, 'curve public payload must be 32 bytes');
  }
}

// Cross-check against the keys already deployed: if nats-server.conf sits next
// to this tool, every committed public nkey must verify under the SAME LE rule
// — that is the empirical proof the byte order matches production.
const confPath = path.join(__dirname, '..', 'nats-server.conf');
if (fs.existsSync(confPath)) {
  const conf = fs.readFileSync(confPath, 'utf8');
  const committed = [...conf.matchAll(/\b([UOSX][A-Z2-7]{20,})\b/g)].map((m) => m[1]);
  for (const key of committed) {
    try {
      decodeAndVerify(key);
    } catch (err) {
      console.error(`✗ committed key in nats-server.conf failed verification: ${key.slice(0, 8)}… — ${err.message}`);
      process.exit(1);
    }
  }
  if (committed.length > 0) console.error(`✓ ${committed.length} committed public key(s) verify under the LE rule`);
}

console.log(JSON.stringify({ user, account, curve }, null, 2));
