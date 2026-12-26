/**
 * signedUrl.js — short-lived HMAC signed URLs for protected file reads.
 *
 * WHY THIS EXISTS
 * ---------------------------------------------------------------------------
 * `/uploads/:filename` and `/class-recordings/*` cannot be reached with an
 * `Authorization` header from `<img>`, `<video>` or `<a download>`, so the
 * frontend appended the user's 7-day JWT to the query string
 * (frontend/src/utils/fileUrl.js). Consequences, in order of severity:
 *
 *   1. The JWT landed in nginx `access_log` in cleartext on every image
 *      request — and access logs ship to aggregators and rotate onto backups.
 *   2. It landed in browser history, in the Referer header of every outbound
 *      link clicked from the app, and in every "share this recording" URL
 *      pasted into WhatsApp (which the UI actively encourages for support).
 *   3. It was a 7-day, full-account-capability credential. Leaking it is not a
 *      leaked video, it is an account takeover.
 *
 * A signed URL fixes all three because the signature is:
 *   - scoped  — it authorizes exactly one canonical path, nothing else;
 *   - short   — minutes, not days (clamped to MAX_TTL_SEC);
 *   - useless — it carries no JWT, so it cannot call the API at all.
 *
 * CONTRACT
 * ---------------------------------------------------------------------------
 *   sign({ path, tenantId, userId, ttlSec })  -> { url, path, exp, expiresAt }
 *   verify(query[, { path }])                 -> { ok:true, ...claims }
 *                                              | { ok:false, code, error }
 *
 * The canonical string is `v1 | GET | path | tenantId | userId | exp` and the
 * signature is HMAC-SHA256 over exactly that, compared with
 * crypto.timingSafeEqual after length normalisation (timingSafeEqual THROWS on
 * unequal lengths, and an exception vs. a `false` are different observable
 * outcomes — so the shape is checked first and compared as bytes).
 *
 * EXPIRY IS NOT OPTIONAL AND NOT EDITABLE
 * ---------------------------------------------------------------------------
 * `exp` is an integer epoch-second value serialised in base36 and it is inside
 * the HMAC input, so moving it forward changes the signature. verify() also
 * rejects any `exp` whose re-encoding differs from the submitted string:
 * without that check `01af` and `1af` would be two encodings of the same
 * expiry and the canonical string would no longer be canonical. Once `exp` has
 * passed, the URL is dead — replaying a captured link gets 401, not a file.
 *
 * ROTATION
 * ---------------------------------------------------------------------------
 * `keyRing()` reads the secret from the environment on EVERY call (never
 * captured at module load) and returns a LIST. Today the list holds exactly the
 * current secret, so rotating invalidates every outstanding URL immediately —
 * the correct fail-closed default for a 5-minute token. To make a rotation
 * zero-downtime later, append the retired secret as a second entry: sign() uses
 * index 0 and verify() already loops the ring matching on `kid`, so nothing
 * else in this file changes.
 *
 * FAIL CLOSED
 * ---------------------------------------------------------------------------
 * Without URL_SIGNING_SECRET, sign() throws. No code path here "degrades" to
 * an unsigned URL: a quiet fallback would reinstate exactly the vulnerability
 * this module removes.
 */

'use strict';

const crypto = require('crypto');

const VERSION = 'v1';
const METHOD = 'GET';
const ALGORITHM = 'sha256';

/** Recording/upload links are re-fetched on every re-render, so 5 min is plenty. */
const DEFAULT_TTL_SEC = 300;
/** A thief who steals a link must not be able to ask for a long-lived one. */
const MAX_TTL_SEC = 600;
/** Ceiling on links minted per /api/files/sign response. */
const MAX_BATCH_PATHS = 50;

/**
 * The only two storage roots this deployment serves from Node. Anything outside
 * them is refused before we touch the filesystem, which is what makes signing
 * safe to expose to every authenticated account.
 *
 *   uploads          flat, one segment, any extension multer accepted
 *   class-recordings up to 4 segments (node_01/...), video extensions only
 */
const STORAGE_ROOTS = Object.freeze([
  { prefix: '/uploads/', maxSegments: 1, extensions: null },
  { prefix: '/class-recordings/', maxSegments: 4, extensions: ['webm', 'mp4', 'mov', 'avi', 'mkv'] },
]);

class SignedUrlConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SignedUrlConfigError';
    this.code = 'URL_SIGNING_SECRET_MISSING';
  }
}

/**
 * Startup / first-use guard. server.js should call this during boot so the
 * deployment dies in the log with a readable line instead of 500ing on the
 * first thumbnail request.
 */
function assertConfigured() {
  const secret = process.env.URL_SIGNING_SECRET;
  if (typeof secret !== 'string' || secret.trim().length < 32) {
    throw new SignedUrlConfigError(
      'URL_SIGNING_SECRET is unset or shorter than 32 characters, so signed file URLs '
      + 'cannot be issued. Generate one with: '
      + 'node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))" '
      + 'and put it in backend/.env. Refusing to fall back to an unsigned or '
      + 'JWT-in-query URL.'
    );
  }
  return secret;
}

/** Read at call time, never cached — so tests and rotation both work. */
function currentSecret() {
  return assertConfigured();
}

/** Self-identifying key id, so verify() can pick the right ring entry. */
function keyId(secret) {
  return crypto.createHash('sha256').update(String(secret)).digest('hex').slice(0, 8);
}

/**
 * The verification set. A LIST on purpose: rotation is "append the retired
 * secret here", not "rewrite this module". Signing always uses index 0, so new
 * links migrate automatically while old ones age out inside their own TTL.
 */
function keyRing() {
  const secret = currentSecret();
  return [{ kid: keyId(secret), secret }];
}

/** Base36 keeps `exp` short, URL-safe and — critically — canonically encodable. */
function encodeExp(epochSeconds) {
  return Number(epochSeconds).toString(36);
}

function decodeExp(raw) {
  if (typeof raw !== 'string' || !/^[0-9a-z]+$/.test(raw)) return null;
  const value = parseInt(raw, 36);
  if (!Number.isInteger(value) || value <= 0) return null;
  // Reject non-canonical spellings (leading zeros, uppercase) so one expiry
  // cannot have two signature-valid encodings.
  if (encodeExp(value) !== raw) return null;
  return value;
}

function describeRoot(path) {
  return STORAGE_ROOTS.find((root) => path.startsWith(root.prefix)) || null;
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * Turn any client-supplied string into the canonical storage path that goes
 * inside the signature — or refuse it.
 *
 * The signature covers THIS value, so a caller who cannot produce a string that
 * normalises to two different paths cannot trade a signature between paths.
 * Rejecting `..`, absolute paths, backslashes, percent-escapes, `?`/`#` and
 * leading-dot segments here is what keeps the download endpoints honest even
 * after they resolve the path against a real directory.
 *
 * @returns {{ok:true, path:string, root:object}|{ok:false, code:string, error:string}}
 */
function normalizeStoragePath(input) {
  if (typeof input !== 'string') {
    return { ok: false, code: 'BAD_PATH', error: 'Path must be a string' };
  }
  const raw = input.trim();
  if (!raw || raw.length > 1024) {
    return { ok: false, code: 'BAD_PATH', error: 'Path is empty or too long' };
  }
  if (CONTROL_CHARS.test(raw)) {
    return { ok: false, code: 'BAD_PATH', error: 'Path contains control characters' };
  }
  // The canonical string joins on '|'; a path containing it could collide.
  if (raw.includes('|')) {
    return { ok: false, code: 'BAD_PATH', error: 'Path contains an illegal separator' };
  }
  // Percent-escapes are refused outright: Express already decoded req.query, so a
  // remaining '%' means a double-encoded traversal attempt.
  if (raw.includes('%')) {
    return { ok: false, code: 'BAD_PATH', error: 'Path contains a percent escape' };
  }
  if (raw.includes('\\') || raw.includes('?') || raw.includes('#')) {
    return { ok: false, code: 'BAD_PATH', error: 'Path must not contain \\ ? or #' };
  }
  if (raw.includes('://')) {
    return { ok: false, code: 'BAD_PATH', error: 'Absolute URLs are not signable' };
  }
  if (!raw.startsWith('/')) {
    return { ok: false, code: 'BAD_PATH', error: 'Path must be storage-root relative and start with /' };
  }
  // '//' would make the next character a hostname in a protocol-relative URL.
  if (raw.startsWith('//')) {
    return { ok: false, code: 'BAD_PATH', error: 'Protocol-relative path is not allowed' };
  }

  const root = describeRoot(raw);
  if (!root) {
    return {
      ok: false,
      code: 'UNSIGNED_ROOT',
      error: `Only ${STORAGE_ROOTS.map((r) => r.prefix).join(' and ')} paths can be signed`,
    };
  }

  const segments = raw.slice(root.prefix.length).split('/');
  if (segments.length === 0 || segments.some((s) => s === '')) {
    return { ok: false, code: 'BAD_PATH', error: 'Path has an empty segment' };
  }
  // Traversal is scanned across ALL segments BEFORE the segment-count limit, so
  // '/uploads/a/../../b.pdf' is refused as PATH_TRAVERSAL rather than as an
  // over-long path. The refusal reason matters to whoever reads the audit log:
  // "too many segments" hides an attack, "traversal" names it.
  if (segments.some((s) => s === '.' || s === '..')) {
    return { ok: false, code: 'PATH_TRAVERSAL', error: 'Path traversal is not allowed' };
  }
  if (segments.length > root.maxSegments) {
    return { ok: false, code: 'BAD_PATH', error: `Path may have at most ${root.maxSegments} segment(s)` };
  }
  for (const segment of segments) {
    // Hidden files (`.env`, `.git`) sit next to the storage roots; never signable.
    if (segment.startsWith('.')) {
      return { ok: false, code: 'BAD_PATH', error: 'Dotfiles are not signable' };
    }
    if (!/^[\w\-. ]{1,255}$/.test(segment)) {
      return { ok: false, code: 'BAD_PATH', error: `Illegal characters in segment '${segment}'` };
    }
  }

  if (root.extensions) {
    const last = segments[segments.length - 1];
    const ext = last.includes('.') ? last.split('.').pop().toLowerCase() : '';
    if (!root.extensions.includes(ext)) {
      return { ok: false, code: 'BAD_EXTENSION', error: `.${ext} is not a servable recording extension` };
    }
  }

  // Rebuild, so the signed value is byte-for-byte what the handler will recompute.
  return { ok: true, path: `${root.prefix}${segments.join('/')}`, root };
}

function canonicalString({ path, exp, tenantId, userId }) {
  return [VERSION, METHOD, path, String(tenantId), String(userId), String(exp)].join('|');
}

function computeSignature(secret, canonical) {
  return crypto.createHmac(ALGORITHM, secret).update(canonical).digest('base64url');
}

/** Fixed-length-safe comparison: shape first, then timingSafeEqual over bytes. */
function signaturesEqual(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Mint a signature. Throws SignedUrlConfigError when URL_SIGNING_SECRET is
 * missing (fail closed) and returns a `null`-bearing `ok:false` result only for
 * a path that is refused by normalizeStoragePath().
 *
 * @param {{path:string, tenantId?:number|string, userId:number|string, ttlSec?:number}} input
 */
function sign(input = {}) {
  const normalized = normalizeStoragePath(input.path);
  if (!normalized.ok) return { ok: false, ...normalized };

  const userId = input.userId === undefined || input.userId === null ? '' : String(input.userId);
  if (!/^\d{1,20}$/.test(userId)) {
    return { ok: false, code: 'BAD_SUBJECT', error: 'userId must be a numeric id' };
  }
  // No silent tenant default: every caller (files.js, drm.js) passes the
  // authenticated tenant, so a missing one is a caller bug, not tenant 1.
  const tenantId = String(input.tenantId ?? '');
  if (!/^\d{1,20}$/.test(tenantId)) {
    return { ok: false, code: 'BAD_SUBJECT', error: 'tenantId must be a numeric id' };
  }

  const requestedTtl = Number(input.ttlSec);
  const ttl = Number.isFinite(requestedTtl) && requestedTtl > 0
    ? Math.min(Math.floor(requestedTtl), MAX_TTL_SEC)
    : DEFAULT_TTL_SEC;

  // Signing always uses ring[0] — the current secret. Throws when unset.
  const ring = keyRing();
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = nowSec + ttl;
  const expEncoded = encodeExp(exp);
  const canonical = canonicalString({ path: normalized.path, exp: expEncoded, tenantId, userId });
  const sig = computeSignature(ring[0].secret, canonical);

  const query = `path=${encodeURIComponent(normalized.path)}`
    + `&exp=${expEncoded}&kid=${ring[0].kid}&tid=${tenantId}&uid=${userId}&sig=${encodeURIComponent(sig)}`;

  return {
    ok: true,
    path: normalized.path,
    root: normalized.root.prefix,
    tenantId: Number(tenantId),
    userId: Number(userId),
    exp,
    expiresAt: new Date(exp * 1000).toISOString(),
    query,
    url: `${normalized.path}?${query}`,
  };
}

/**
 * Verify a request's query object (`req.query`, a plain object, or a raw
 * querystring).
 *
 * Every rejection returns `{ ok:false, code }` — never throws for a bad
 * signature — so the handler can answer 401/403 uniformly. Only an unset secret
 * throws, because that is a deployment fault rather than a client fault.
 *
 * @param {object|string} query
 * @param {{path?:string}} [expected] canonical path the handler is about to serve
 */
function verify(query, expected = {}) {
  let params;
  try {
    if (typeof query === 'string') {
      params = Object.fromEntries(new URLSearchParams(query));
    } else if (query && typeof query === 'object') {
      // Express 5 can hand back arrays for repeated keys; take the first.
      params = {};
      for (const [k, v] of Object.entries(query)) params[k] = Array.isArray(v) ? v[0] : v;
    } else {
      return { ok: false, code: 'NO_SIGNATURE', error: 'No query parameters supplied' };
    }
  } catch (err) {
    return { ok: false, code: 'NO_SIGNATURE', error: 'Unparseable query' };
  }

  const { path, exp: rawExp, kid, tid, uid, sig } = params;

  // Fail closed on a missing secret BEFORE any other work: an unconfigured
  // server must not answer "signature invalid" (which a client would retry) when
  // the real fault is that nothing can be verified at all. This is the same
  // throw the sign path raises, so boot checks and request checks agree.
  const ring = keyRing();

  if (!path || !rawExp || !kid || !sig) {
    return { ok: false, code: 'NO_SIGNATURE', error: 'Signed URL is missing path/exp/kid/sig' };
  }
  // Shape checks before any crypto, so a wrong-length or non-base64url
  // signature is a `false` and not a thrown exception.
  if (typeof sig !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(sig)) {
    return { ok: false, code: 'BAD_SIGNATURE_FORMAT', error: 'Signature is malformed' };
  }
  if (!/^[0-9a-z]{1,13}$/.test(kid)) {
    return { ok: false, code: 'BAD_KEY_ID', error: 'Key id is malformed' };
  }

  const normalized = normalizeStoragePath(path);
  if (!normalized.ok) return normalized;

  if (expected && typeof expected.path === 'string') {
    const wanted = normalizeStoragePath(expected.path);
    if (!wanted.ok) return wanted;
    if (wanted.path !== normalized.path) {
      // A signature minted for one file must not serve another.
      return { ok: false, code: 'PATH_MISMATCH', error: 'Signature does not cover the requested path' };
    }
  }

  const exp = decodeExp(rawExp);
  if (exp === null) {
    return { ok: false, code: 'BAD_EXPIRY', error: 'Expiry is not canonically encoded' };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  // No grace period: an expired link is a replay window, which is the whole
  // thing this replaces.
  if (exp <= nowSec) {
    return { ok: false, code: 'EXPIRED', error: 'Signed URL expired', exp, expiresAt: new Date(exp * 1000).toISOString() };
  }
  // Absurdly far-future expiries cannot be produced by sign(), but a hand-built
  // query with a real-looking signature still has to fail.
  if (exp - nowSec > MAX_TTL_SEC + 60) {
    return { ok: false, code: 'BAD_EXPIRY', error: 'Signed URL TTL exceeds the maximum' };
  }

  const tenantId = String(tid ?? '');
  const userId = String(uid ?? '');
  // sign() always embeds both; a query without them is hand-built, not minted.
  if (!/^\d{1,20}$/.test(tenantId) || !/^\d{1,20}$/.test(userId)) {
    return { ok: false, code: 'BAD_SUBJECT', error: 'Signed URL is missing its tenant/user binding' };
  }
  const canonical = canonicalString({ path: normalized.path, exp: rawExp, tenantId, userId });

  // `ring` was built at the top of verify(); this loop is where rotation plugs in
  // — a second entry for a retired secret needs no other change.
  for (const entry of ring) {    if (entry.kid !== kid) continue;
    if (signaturesEqual(computeSignature(entry.secret, canonical), sig)) {
      return {
        ok: true,
        path: normalized.path,
        root: normalized.root.prefix,
        tenantId: Number(tenantId),
        userId: Number(userId),
        exp,
        expiresAt: new Date(exp * 1000).toISOString(),
        kid,
      };
    }
    return { ok: false, code: 'BAD_SIGNATURE', error: 'Signature does not match the signed path/expiry' };
  }
  return { ok: false, code: 'UNKNOWN_KEY_ID', error: 'Key id is not in the active key ring' };
}

module.exports = {
  VERSION,
  DEFAULT_TTL_SEC,
  MAX_TTL_SEC,
  MAX_BATCH_PATHS,
  STORAGE_ROOTS,
  SignedUrlConfigError,
  assertConfigured,
  keyRing,
  keyId,
  normalizeStoragePath,
  sign,
  verify,
  // exported for tests — internal helpers
  _canonicalString: canonicalString,
  _encodeExp: encodeExp,
  _decodeExp: decodeExp,
};
