/**
 * hardening.test.cjs — signed URLs, IST time, CSP, file-ownership registry.
 *
 * Covers the six priorities of the security pass without needing a database:
 *   - utils/signedUrl.js   round-trip, tampering, expiry, key rotation, no-secret
 *   - utils/timezone.js    IST anchoring and host-timezone independence
 *   - middleware/security  the CSP is built correctly and is OFF by default
 *   - utils/upload.js      stored-name safety and the registry SQL
 *   - routes/files.js      tenancy on the signing decision (mocked pool)
 *
 * Run: node backend/tests/hardening.test.cjs
 */

'use strict';

const path = require('path');
const crypto = require('crypto');

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');
const authPath = path.join(backendRoot, 'src', 'middleware', 'auth.js');

// `auth` is replaced with a fixture injector so the ROUTE and its authorization
// can be driven over a real socket without a JWT, a session table or a live
// database. middleware/auth.js has its own coverage; what is under test here is
// that /api/files/sign refuses to sign what the caller may not read.
let currentUser = null;
require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: {
    auth: (req, res, next) => {
      if (!currentUser) return res.status(401).json({ error: 'No authentication token provided' });
      req.user = currentUser;
      next();
    },
    authorize: () => (req, res, next) => next(),
    requirePermission: () => (req, res, next) => next(),
    requireAdminOnly: (req, res, next) => next(),
    isAdminOnly: (user) => user?.role === 'admin',
    hashToken: () => 'hash',
  },
};

// ── mock pool: answers by SQL fragment so nothing here opens a connection ─────
let nextRows = [];
let registryRow = null;
const seenSql = [];
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: async (sql, params) => {
      const flat = String(sql).replace(/\s+/g, ' ').trim();
      seenSql.push(flat);
      if (flat.includes('FROM file_registry')) return { rows: registryRow ? [registryRow] : [] };
      if (flat.includes('FROM class_recordings')) return { rows: nextRows };
      return { rows: nextRows };
    },
    connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
  },
};

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

const SECRET_A = 'a'.repeat(32) + '_acadynex_signing_key_for_tests_only';
const SECRET_B = 'b'.repeat(32) + '_acadynex_rotated_signing_key_for_tests';

const VALID_STORED_NAME = '1728446592031-0a1b2c3d4e5f6071.pdf';
const STUDENT = { id: 42, role: 'student', tenant_id: 7 };

// ── 1. signedUrl ─────────────────────────────────────────────────────────────
function signedUrlTests() {
  console.log('\nSigned URLs (utils/signedUrl.js)');

  const previousSecret = process.env.URL_SIGNING_SECRET;
  process.env.URL_SIGNING_SECRET = SECRET_A;
  const signedUrl = require('../src/utils/signedUrl');

  const FILE = `/uploads/${VALID_STORED_NAME}`;

  // Missing secret: sign() must throw, not return an unsigned/degraded URL.
  delete process.env.URL_SIGNING_SECRET;
  let threw = null;
  try {
    signedUrl.sign({ path: FILE, tenantId: 7, userId: 42 });
  } catch (error) {
    threw = error;
  }
  check('sign() throws when URL_SIGNING_SECRET is unset', threw !== null, String(threw));
  check('  …with the URL_SIGNING_SECRET_MISSING code', threw?.code === 'URL_SIGNING_SECRET_MISSING', threw?.code);
  check('  …and the message names the env key', /URL_SIGNING_SECRET/.test(threw?.message || ''), threw?.message);
  let verifyThrew = null;
  try {
    signedUrl.verify({ path: FILE, exp: 'abc', kid: 'deadbeef', sig: 'x'.repeat(43) });
  } catch (error) {
    verifyThrew = error;
  }
  check('verify() also refuses to run without a secret (fail closed)', verifyThrew !== null);

  process.env.URL_SIGNING_SECRET = SECRET_A;

  // Round trip.
  const minted = signedUrl.sign({ path: FILE, tenantId: 7, userId: 42, ttlSec: 120 });
  check('sign() returns a url', typeof minted.url === 'string' && minted.url.startsWith(`${FILE}?`), minted.url);
  check('  …with no JWT anywhere in it', !/[?&]token=/.test(minted.url) && !minted.url.includes('eyJ'), minted.url);
  check('  …and an expiry inside the requested window', minted.exp * 1000 - Date.now() > 100_000);

  const params = new URLSearchParams(minted.url.split('?')[1]);
  const asQuery = Object.fromEntries(params.entries());
  const good = signedUrl.verify(asQuery, { path: FILE });
  check('verify() accepts an untouched signature', good.ok === true, JSON.stringify(good));
  check('  …and reports who it was minted for', good.userId === 42 && good.tenantId === 7);
  check('  …and the same canonical path', good.path === FILE, good.path);

  // Tampering: swap the path.
  const tamperedPath = { ...asQuery, path: '/uploads/9999999999999-ffffffffffffffff.pdf' };
  const tampered = signedUrl.verify(tamperedPath);
  check('a signature cannot be reused for a different file',
    tampered.ok === false && tampered.code === 'BAD_SIGNATURE', JSON.stringify(tampered));

  // Tampering: move the expiry forward.
  const future = { ...asQuery, exp: ((Math.floor(Date.now() / 1000) + 86400) >>> 0).toString(36) };
  check('a pushed-forward expiry is rejected', signedUrl.verify(future).ok === false, JSON.stringify(signedUrl.verify(future)));

  // Tampering: change the subject.
  const otherUid = { ...asQuery, uid: '1' };
  check('a signature minted for user 42 cannot claim user 1',
    signedUrl.verify(otherUid).ok === false);

  // Path/expectation mismatch: a valid signature for A must not serve B.
  const mismatch = signedUrl.verify(asQuery, { path: '/uploads/9999999999999-ffffffffffffffff.pdf' });
  check('verify(path) refuses a signature for another path',
    mismatch.ok === false && (mismatch.code === 'BAD_SIGNATURE' || mismatch.code === 'PATH_MISMATCH'),
    JSON.stringify(mismatch));

  // Expiry: freeze the clock forward past the window.
  const realNow = Date.now;
  try {
    Date.now = () => realNow() + (5 * 60 * 1000);
    const late = signedUrl.verify(asQuery, { path: FILE });
    check('an expired signature is rejected', late.ok === false && late.code === 'EXPIRED', JSON.stringify(late));
  } finally {
    Date.now = realNow;
  }

  // Wrong secret (rotation without a second ring entry).
  process.env.URL_SIGNING_SECRET = SECRET_B;
  const wrongKey = signedUrl.verify(asQuery, { path: FILE });
  check('a signature from another secret is rejected',
    wrongKey.ok === false && (wrongKey.code === 'UNKNOWN_KEY_ID' || wrongKey.code === 'BAD_SIGNATURE'),
    JSON.stringify(wrongKey));
  const reminted = signedUrl.sign({ path: FILE, tenantId: 7, userId: 42 });
  check('  …but the new secret signs and verifies its own URLs',
    signedUrl.verify(Object.fromEntries(new URLSearchParams(reminted.url.split('?')[1]).entries()), { path: FILE }).ok === true);
  process.env.URL_SIGNING_SECRET = SECRET_A;

  // Key-id is self-identifying, so a second ring entry is all rotation needs.
  check('keyRing() is a list (rotation-ready) and signs with index 0',
    Array.isArray(signedUrl.keyRing()) && signedUrl.keyRing().length === 1 && !!signedUrl.keyRing()[0].kid);
  check('kid is derived from the secret, not hard-coded',
    signedUrl.keyId(SECRET_A) !== signedUrl.keyId(SECRET_B));

  // Path safety, refused at signing time.
  const refusals = [
    ['/uploads/../.env', 'PATH_TRAVERSAL'],
    ['/uploads/%2e%2e/etc/passwd', 'BAD_PATH'],
    ['/etc/passwd', 'UNSIGNED_ROOT'],
    ['http://evil.example/uploads/a.pdf', 'BAD_PATH'],
    ['uploads/a.pdf', 'BAD_PATH'],
    ['//uploads/a.pdf', 'BAD_PATH'],
    ['/uploads/', 'BAD_PATH'],
    ['/uploads/a/../../b.pdf', 'PATH_TRAVERSAL'],
    ['/uploads/.hidden', 'BAD_PATH'],
    ['/class-recordings/rec.mp4?token=abc', 'BAD_PATH'],
    ['/class-recordings/rec.exe', 'BAD_EXTENSION'],
  ];
  for (const [candidate, code] of refusals) {
    const out = signedUrl.normalizeStoragePath(candidate);
    check(`refuses '${candidate}' with ${code}`, out.ok === false && out.code === code, JSON.stringify(out));
  }
  check('accepts a nested recording path',
    signedUrl.normalizeStoragePath('/class-recordings/node_01/rec.webm').ok === true);
  check('sign() returns ok:false rather than a URL for a refused path',
    signedUrl.sign({ path: '/uploads/../.env', tenantId: 1, userId: 1 }).ok === false);

  // TTL is clamped, so a caller cannot mint a long-lived link.
  const long = signedUrl.sign({ path: FILE, tenantId: 1, userId: 1, ttlSec: 999_999 });
  check('ttlSec is clamped to MAX_TTL_SEC',
    long.exp - Math.floor(Date.now() / 1000) <= signedUrl.MAX_TTL_SEC + 1, String(long.exp));

  // Malformed signature shapes must not throw (timingSafeEqual throws on length).
  const shapes = ['x', 'x'.repeat(42), 'x'.repeat(44), '★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★★', 'a+bc'];
  const shapeOk = shapes.every((sig) => {
    const r = signedUrl.verify({ ...asQuery, sig });
    return r && r.ok === false;
  });
  check('a malformed signature is a clean rejection, never a thrown error', shapeOk);

  if (previousSecret === undefined) delete process.env.URL_SIGNING_SECRET;
  else process.env.URL_SIGNING_SECRET = previousSecret;
}

// ── 2. timezone ──────────────────────────────────────────────────────────────
function timezoneTests() {
  console.log('\nIST time handling (utils/timezone.js)');

  const tz = require('../src/utils/timezone');

  check('daysFromCivil(1970-01-01) === 0', tz.daysFromCivil(1970, 1, 1) === 0);
  check('daysFromCivil(2000-03-01) === 11017', tz.daysFromCivil(2000, 3, 1) === 11017);
  // The March-adjusted year must be used for the era offset too: with the
  // calendar year here, every January and February date is one day off.
  check('daysFromCivil(1969-12-31) === -1', tz.daysFromCivil(1969, 12, 31) === -1);
  check('daysFromCivil agrees with Date.UTC for Jan/Feb',
    tz.daysFromCivil(2026, 1, 15) === Date.UTC(2026, 0, 15) / 86400000
    && tz.daysFromCivil(2024, 2, 29) === Date.UTC(2024, 1, 29) / 86400000
    && tz.daysFromCivil(2025, 2, 28) === Date.UTC(2025, 1, 28) / 86400000,
    `Jan=${tz.daysFromCivil(2026, 1, 15)} Feb29=${tz.daysFromCivil(2024, 2, 29)}`);
  check('IST offset is the fixed +05:30', tz.IST_OFFSET_MS === 330 * 60 * 1000 && tz.getISTOffset() === '+05:30');

  // Naive input from a datetime-local field is IST, not server-local.
  check('fromISTString("2026-04-22T18:09") is 12:39Z',
    tz.fromISTString('2026-04-22T18:09')?.toISOString() === '2026-04-22T12:39:00.000Z',
    tz.fromISTString('2026-04-22T18:09')?.toISOString());
  check('toUTCFromIST matches the controller rule it replaces',
    tz.toUTCFromIST('2026-04-22T18:09') === '2026-04-22T12:39:00.000Z',
    tz.toUTCFromIST('2026-04-22T18:09'));
  check('seconds are honoured', tz.fromISTString('2026-04-22T18:09:30')?.toISOString() === '2026-04-22T12:39:30.000Z');
  check('a date with no time is midnight IST', tz.fromISTString('2026-04-22')?.toISOString() === '2026-04-21T18:30:00.000Z');
  // Calendar edges: the +05:30 shift crosses month and year boundaries.
  check('IST midnight is the previous UTC evening',
    tz.fromISTString('2026-01-01T00:00')?.toISOString() === '2025-12-31T18:30:00.000Z',
    tz.fromISTString('2026-01-01T00:00')?.toISOString());
  check('IST 18:30 on 29 Feb 2024 is 13:00Z — no leap-day drift',
    tz.toISTString('2024-02-29T13:00:00Z') === '2024-02-29T18:30', tz.toISTString('2024-02-29T13:00:00Z'));
  check('IST midnight rolls over into the next month',
    tz.toISTString('2024-02-29T18:30:00Z') === '2024-03-01T00:00', tz.toISTString('2024-02-29T18:30:00Z'));

  // An explicit zone is trusted, never re-interpreted.
  check('an explicit Z is trusted', tz.fromISTString('2026-04-22T18:09:00Z')?.toISOString() === '2026-04-22T18:09:00.000Z');
  check('an explicit offset is trusted',
    tz.fromISTString('2026-04-22T18:09:00+05:30')?.toISOString() === '2026-04-22T12:39:00.000Z');
  check('hasExplicitZone detects both forms',
    tz.hasExplicitZone('2026-04-22T12:39:00Z') && tz.hasExplicitZone('2026-04-22T12:39:00+00:00')
    && !tz.hasExplicitZone('2026-04-22T12:39'));

  // Display side.
  check('toISTString(12:39Z) is the IST wall clock', tz.toISTString('2026-04-22T12:39:00Z') === '2026-04-22T18:09',
    tz.toISTString('2026-04-22T12:39:00Z'));
  check('round trip IST -> instant -> IST is stable',
    tz.toISTString(tz.fromISTString('2026-12-31T23:45')) === '2026-12-31T23:45');
  check('formatIST shows IST and keeps its existing en-IN shape',
    /18:09|06:09/.test(tz.formatIST('2026-04-22T12:39:00Z')), tz.formatIST('2026-04-22T12:39:00Z'));
  check('formatIST24 is locale-free arithmetic',
    tz.formatIST24('2026-04-22T12:39:00Z') === 'Wed, 22 Apr 2026 18:09', tz.formatIST24('2026-04-22T12:39:00Z'));
  check('empty/garbage inputs do not throw',
    tz.toISTString('') === '' && tz.fromISTString(null) === null && tz.formatIST('not a date') === ''
    && tz.isUpcoming(undefined) === false);

  // A naive DB value reads as UTC (the SET timezone='UTC' contract), and a naive
  // SCHEDULING value reads as IST — the two policies must not be confused.
  check('naive value reads as UTC for storage/display',
    tz.parseInstant('2026-04-22T12:39:00') === Date.parse('2026-04-22T12:39:00Z'));
  check('naive value reads as IST when the caller names the policy',
    tz.parseInstant('2026-04-22T12:39:00', tz.NAIVE_IST) === Date.parse('2026-04-22T07:09:00Z'));

  // Scheduling decisions. The margins are an hour wide on both sides so the
  // assertions cannot land exactly on `now`, which is what makes a time test flaky.
  const future = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
  const past = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  check('isUpcoming(future) is true', tz.isUpcoming(future) === true);
  check('isUpcoming(past) is false', tz.isUpcoming(past) === false);
  check('isPast(past, 60) is true', tz.isPast(past, 60) === true);
  check('isPast(future, 60) is false', tz.isPast(future, 60) === false);
  check('a numeric-string duration no longer poisons the comparison with NaN',
    tz.isPast(past, '60') === true);
  check('a garbage duration falls back to the 60-minute default',
    tz.isPast(past, 'soon') === true && tz.isPast(future, 'soon') === false);
  check('minutesBetween is sign-correct', tz.minutesBetween('2026-04-22T12:00:00Z', '2026-04-22T12:30:00Z') === 30);

  // THE regression this file exists for: results must not depend on the host clock.
  const sample = '2026-04-22T18:09';
  const zones = ['UTC', 'Asia/Kolkata', 'America/New_York', 'Pacific/Kiritimati'];
  const observed = zones.map((zone) => {
    const previous = process.env.TZ;
    process.env.TZ = zone;
    const value = {
      fromIST: tz.fromISTString(sample)?.toISOString(),
      toIST: tz.toISTString('2026-04-22T12:39:00Z'),
      format: tz.formatIST('2026-04-22T12:39:00Z'),
      naive: tz.parseInstant(sample),
    };
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
    return JSON.stringify(value);
  });
  const distinct = new Set(observed).size;
  check(`output is identical under ${zones.join(', ')} (P1 host-clock bug)`,
    distinct === 1, `got ${distinct} distinct results: ${observed[0]} vs ${observed[observed.length - 1]}`);
}

// ── 3. CSP ───────────────────────────────────────────────────────────────────
function cspTests() {
  console.log('\nContent-Security-Policy (middleware/security.js)');

  const security = require('../src/middleware/security');

  check('CSP stays OFF when CSP_ENABLED is unset', security.cspEnabled() === false);
  check('  …so applySecurity() keeps passing contentSecurityPolicy:false', security.cspOption() === false);

  const previous = process.env.CSP_ENABLED;
  process.env.CSP_ENABLED = 'true';
  check('CSP_ENABLED=true is the only thing that switches it on',
    security.cspEnabled() === true && security.cspOption() !== false);
  if (previous === undefined) delete process.env.CSP_ENABLED;
  else process.env.CSP_ENABLED = previous;

  process.env.BACKEND_URL = 'https://acadynex.vita-m.com';
  process.env.FRONTEND_URL = 'https://acadynex.vita-m.com';
  process.env.PLUGNMEET_PUBLIC_URL = 'https://acadynex.vita-m.com/meet/';
  const directives = security.buildCspDirectives();
  const joined = (name) => (directives[name] || []).join(' ');

  check("default-src is 'self'", joined('defaultSrc') === "'self'", joined('defaultSrc'));
  check("object-src is 'none'", joined('objectSrc') === "'none'");
  check("base-uri is 'self'", joined('baseUri') === "'self'");
  check("frame-ancestors is 'self'", joined('frameAncestors') === "'self'");
  check('script-src allows the bundle origin and Razorpay only',
    joined('scriptSrc').includes("'self'") && joined('scriptSrc').includes('https://checkout.razorpay.com')
    && !joined('scriptSrc').includes('unsafe-eval'), joined('scriptSrc'));
  check('script-src has NO unsafe-inline (the one that enables XSS)',
    !joined('scriptSrc').includes('unsafe-inline'));
  check('style-src carries unsafe-inline, as the app genuinely needs it',
    joined('styleSrc').includes("'unsafe-inline'") && joined('styleSrc').includes('https://fonts.googleapis.com'));
  check('font-src covers the Google Fonts woff2 host',
    joined('fontSrc').includes('https://fonts.gstatic.com'));
  check('img-src covers data:/blob: (compressor, canvas watermark) and the QR host',
    joined('imgSrc').includes('data:') && joined('imgSrc').includes('blob:')
    && joined('imgSrc').includes('https://api.qrserver.com'), joined('imgSrc'));
  check('connect-src covers the API origin and the Socket.IO wss: twin',
    joined('connectSrc').includes('https://acadynex.vita-m.com')
    && joined('connectSrc').includes('wss://acadynex.vita-m.com')
    && joined('connectSrc').includes('https://api.razorpay.com'), joined('connectSrc'));
  check('frame-src covers the classroom iframe and the Razorpay checkout frame',
    joined('frameSrc').includes("'self'") && joined('frameSrc').includes('https://api.razorpay.com')
    && joined('frameSrc').includes('https://acadynex.vita-m.com'), joined('frameSrc'));
  check('media-src covers streamed recordings',
    joined('mediaSrc').includes("'self'") && joined('mediaSrc').includes('blob:'));

  const production = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  check('upgradeInsecureRequests appears only in production',
    security.buildCspDirectives().upgradeInsecureRequests === null
    && directives.upgradeInsecureRequests === undefined);
  if (production === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = production;

  const header = security.cspHeaderValue();
  check('the header renders as directive-name value pairs',
    header.includes("default-src 'self'") && header.includes("object-src 'none'"), header.slice(0, 120));

  // A cross-origin dev setup must not silently drop the API origin.
  delete process.env.BACKEND_URL;
  process.env.FRONTEND_URL = 'http://localhost:5173';
  const dev = security.buildCspDirectives();
  check('a local dev origin is ws:// not wss://',
    dev.connectSrc.some((v) => /^ws:\/\//.test(v)) || !dev.connectSrc.some((v) => /^wss?:\/\//.test(v)),
    dev.connectSrc.join(' '));
}

// ── 4. upload registry name safety + SQL ─────────────────────────────────────
function registryTests() {
  console.log('\nFile-ownership registry (utils/upload.js)');

  const upload = require('../src/utils/upload');

  check('a generated name is accepted', upload.isSafeStoredName(VALID_STORED_NAME) === true);
  check('  …including one with no extension', upload.isSafeStoredName('1728446592031-0a1b2c3d4e5f6071') === true);

  const unsafe = [
    '../.env',
    '..%2f.env',
    '..',
    '.',
    '/etc/passwd',
    '/uploads/1728446592031-0a1b2c3d4e5f6071.pdf',
    'a/../../b',
    '1728446592031-0a1b2c3d4e5f6071.pdf/../../x',
    'C:\\Windows\\System32\\config',
    '.hidden',
    '',
    'not-a-generated-name.pdf',
    '1728446592031-0a1b2c3d4e5f6071.pdf\u0000.exe',
    'x'.repeat(120),
    null,
    undefined,
    42,
  ];
  for (const candidate of unsafe) {
    check(`rejects stored name ${JSON.stringify(candidate)}`, upload.isSafeStoredName(candidate) === false);
  }

  const generated = upload.generateStoredName('Notes PDF.PDF');
  check('generateStoredName keeps the sanitised extension', /\.pdf$/.test(generated), generated);
  check('  …and its own output passes the safety check', upload.isSafeStoredName(generated) === true);
  check('a double extension is collapsed to the last one',
    upload.isSafeStoredName(upload.generateStoredName('invoice.pdf.exe')) === true);
  check('original_name is stripped of control bytes and capped',
    upload.sanitizeOriginalName('bad\u0000name'.padEnd(400, 'x')).length <= 255
    && !upload.sanitizeOriginalName('a\u0000b').includes('\u0000'));

  // SQL shape — mocked pool, so this asserts the query without a database.
  seenSql.length = 0;
  nextRows = [];
  registryRow = null;
  return upload.lookupFile('../etc/passwd').then((row) => {
    check('lookupFile refuses to query for an unsafe name', row === null && seenSql.length === 0);
    registryRow = { id: 1, stored_name: VALID_STORED_NAME, tenant_id: 7, uploaded_by: 42, kind: 'assignment' };
    seenSql.length = 0;
    return upload.lookupFile(VALID_STORED_NAME);
  }).then((row) => {
    check('lookupFile returns the owner row', row?.tenant_id === 7 && row?.uploaded_by === 42);
    check('  …with a stored_name equality predicate (indexed by the UNIQUE key)',
      /WHERE stored_name = \$1/.test(seenSql[0]), seenSql[0]);
    seenSql.length = 0;
    return upload.recordUpload({
      storedName: VALID_STORED_NAME,
      originalName: 'marksheet.pdf',
      tenantId: 7,
      uploadedBy: 42,
      kind: 'standard',
      bytes: 1234,
    });
  }).then((ok) => {
    check('recordUpload writes the row', ok === true);
    const insert = seenSql[0] || '';
    check('  …into file_registry with tenant_id and uploaded_by',
      /INSERT INTO file_registry/.test(insert) && /tenant_id/.test(insert) && /uploaded_by/.test(insert), insert);
    check('  …ON CONFLICT (stored_name) so a retry is idempotent',
      /ON CONFLICT \(stored_name\) DO UPDATE/.test(insert), insert);
    seenSql.length = 0;
    return upload.recordUpload({ storedName: '../etc/passwd', tenantId: 7, uploadedBy: 1 });
  }).then((ok) => {
    check('recordUpload will not insert a traversal name', ok === false && seenSql.length === 0);
  });
}

// ── 5. signing enforces tenancy (routes/files.js, mocked pool) ───────────────
function signAuthorizationTests() {
  console.log('\nSigning authorizes by tenant (routes/files.js)');

  const previous = process.env.URL_SIGNING_SECRET;
  process.env.URL_SIGNING_SECRET = SECRET_A;
  const files = require('../src/routes/files');
  const scopePath = path.join(backendRoot, 'src', 'middleware', 'scope.js');

  const otherTenantUser = { id: 99, role: 'student', tenant_id: 8 };
  const ownerUser = STUDENT;

  // A file owned by tenant 7 must not be signable for a tenant 8 student, and the
  // answer must be indistinguishable from "no such file".
  registryRow = { id: 3, stored_name: VALID_STORED_NAME, tenant_id: 7, uploaded_by: 42, kind: 'chat' };
  return files.authorizeUpload(otherTenantUser, `/uploads/${VALID_STORED_NAME}`).then((out) => {
    check("another tenant's upload is refused", out.ok === false);
    check('  …with 404, not 403 (existence is not leaked)', out.status === 404, JSON.stringify(out));

    registryRow = { id: 3, stored_name: VALID_STORED_NAME, tenant_id: 7, uploaded_by: 42, kind: 'chat' };
    return files.authorizeUpload({ id: 5, role: 'student', tenant_id: 7 }, `/uploads/${VALID_STORED_NAME}`);
  }).then((out) => {
    check("same-tenant chat media is signable", out.ok === true, JSON.stringify(out));

    // Assignment submissions are one student's work: a peer in the same tenant
    // is refused, the uploader and a teacher of that student are not.
    registryRow = { id: 4, stored_name: VALID_STORED_NAME, tenant_id: 7, uploaded_by: 42, kind: 'assignment' };
    return files.authorizeUpload({ id: 5, role: 'student', tenant_id: 7 }, `/uploads/${VALID_STORED_NAME}`);
  }).then((out) => {
    check('a same-tenant classmate cannot read another student’s submission', out.ok === false, JSON.stringify(out));

    registryRow = { id: 4, stored_name: VALID_STORED_NAME, tenant_id: 7, uploaded_by: 42, kind: 'assignment' };
    return files.authorizeUpload({ id: 42, role: 'student', tenant_id: 7 }, `/uploads/${VALID_STORED_NAME}`);
  }).then((out) => {
    check('the uploader can read their own submission', out.ok === true, JSON.stringify(out));

    nextRows = [{ ok: 1 }];
    return files.authorizeUpload({ id: 11, role: 'teacher', tenant_id: 7 }, `/uploads/${VALID_STORED_NAME}`);
  }).then((out) => {
    check('a teacher who can view that student can read the submission', out.ok === true, JSON.stringify(out));
    check('  …via the scope.js batch_teachers join, not a bespoke query',
      /batch_students/.test(seenSql[seenSql.length - 1]) && /batch_teachers/.test(seenSql[seenSql.length - 1]),
      seenSql[seenSql.length - 1]);

    const admin = { id: 1, role: 'admin', tenant_id: 7 };
    return files.authorizeUpload(admin, `/uploads/${VALID_STORED_NAME}`);
  }).then((out) => {
    check('an admin in the same tenant can read it', out.ok === true);

    // No registry row (uploaded before 017) => today's rule, never wider.
    registryRow = null;
    return files.authorizeUpload({ id: 5, role: 'student', tenant_id: 7 }, `/uploads/${VALID_STORED_NAME}`);
  }).then((out) => {
    check('a legacy file with no owner row still signs for its tenant', out.ok === true && out.legacy === true);

    // Recordings: an unindexed file is privileged-only, exactly like server.js.
    nextRows = [];
    return files.authorizeRecording({ id: 5, role: 'student', tenant_id: 7 }, '/class-recordings/abc.webm');
  }).then((out) => {
    check('an unindexed recording is refused for a student',
      out.ok === false && out.code === 'RECORDING_UNINDEXED', JSON.stringify(out));

    nextRows = [];
    return files.authorizeRecording({ id: 1, role: 'admin', tenant_id: 7 }, '/class-recordings/abc.webm');
  }).then((out) => {
    check('  …and allowed for an admin (server.js parity)', out.ok === true);

    nextRows = [{ class_id: 12, tenant_id: 9 }];
    return files.authorizeRecording({ id: 1, role: 'admin', tenant_id: 7 }, '/class-recordings/abc.webm');
  }).then((out) => {
    check("a recording from another tenant is refused with 404",
      out.ok === false && out.status === 404, JSON.stringify(out));

    if (previous === undefined) delete process.env.URL_SIGNING_SECRET;
    else process.env.URL_SIGNING_SECRET = previous;
    void scopePath;
  });
}

// ── 6. the signing route over a real socket (mocked pool, stubbed auth) ──────
async function signRouteTests() {
  console.log('\nGET /api/files/sign (routes/files.js over HTTP)');

  const http = require('http');
  const express = require('express');
  const previous = process.env.URL_SIGNING_SECRET;
  process.env.URL_SIGNING_SECRET = SECRET_A;

  const app = express();
  app.use('/api/files', require('../src/routes/files'));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  const get = (qs) => new Promise((resolve) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: `/api/files/sign${qs}`, method: 'GET' },
      (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => {
          let json = {};
          try {
            json = JSON.parse(out);
          } catch (_) {
            /* non-JSON body — status is the assertion here */
          }
          resolve({ status: res.statusCode, json });
        });
      }
    );
    req.on('error', (e) => resolve({ status: 0, json: { error: String(e) } }));
    req.end();
  });

  const FILE = `/uploads/${VALID_STORED_NAME}`;
  currentUser = { id: 42, role: 'student', tenant_id: 7 };
  registryRow = null;

  let res = await get(`?path=${encodeURIComponent(FILE)}`);
  check('200 for a same-tenant file', res.status === 200, JSON.stringify(res));
  check('  …returns { url, expiresAt }', typeof res.json.url === 'string' && !!res.json.expiresAt, JSON.stringify(res.json));
  check('  …the URL carries a signature', /[?&]sig=/.test(res.json.url) && /[?&]exp=/.test(res.json.url), res.json.url);
  check('  …and NEVER a JWT', !/[?&]token=/.test(res.json.url) && !res.json.url.includes('eyJ'), res.json.url);
  check('  …scoped to the file that was asked for', res.json.url.startsWith(`${FILE}?`), res.json.url);
  const verified = require('../src/utils/signedUrl').verify(
    Object.fromEntries(new URLSearchParams(res.json.url.split('?')[1]).entries()),
    { path: FILE }
  );
  check('  …and the answer verifies against the read path', verified.ok === true, JSON.stringify(verified));

  res = await get('');
  check('400 when path is missing', res.status === 400 && res.json.code === 'PATH_REQUIRED', JSON.stringify(res));

  res = await get(`?path=${encodeURIComponent('/etc/passwd')}`);
  check('400 for a path outside the storage roots', res.status === 400, JSON.stringify(res));

  res = await get(`?path=${encodeURIComponent('/uploads/../.env')}`);
  check('400 for a traversal path — and nothing was signed',
    res.status === 400 && (res.json.code === 'PATH_TRAVERSAL' || res.json.code === 'BAD_PATH'), JSON.stringify(res));

  res = await get(`?path=${encodeURIComponent('uploads/no-leading-slash.pdf')}`);
  check('400 for a relative path without a storage root', res.status === 400, JSON.stringify(res));

  // Cross-tenant: the row exists, so the answer must be a 404 shaped exactly like
  // "no such file", never a 403 that confirms the file is real.
  registryRow = { id: 5, stored_name: VALID_STORED_NAME, tenant_id: 8, uploaded_by: 77, kind: 'chat' };
  res = await get(`?path=${encodeURIComponent(FILE)}`);
  check("another tenant's file is refused", res.status === 404, JSON.stringify(res));
  check('  …with the not-found body, not an ownership hint', res.json.error === 'Not found', JSON.stringify(res.json));

  // Same tenant, assignment kind, different student.
  registryRow = { id: 6, stored_name: VALID_STORED_NAME, tenant_id: 7, uploaded_by: 99, kind: 'assignment' };
  nextRows = [];
  res = await get(`?path=${encodeURIComponent(FILE)}`);
  check("a classmate's assignment submission is refused", res.status === 403, JSON.stringify(res));

  // Batch: one request for a list, each path authorized on its own.
  registryRow = null;
  res = await get(`?path=${encodeURIComponent(`${FILE},/uploads/1728446592032-1111222233334444.png`)}`);
  check('a list signs in one request', res.status === 200 && Array.isArray(res.json.urls) && res.json.urls.length === 2,
    JSON.stringify(res.json).slice(0, 200));
  check('  …and every entry keeps the same no-token guarantee',
    res.json.urls.every((u) => u.url && !/token=/.test(u.url)));

  registryRow = null;
  res = await get(`?path=${encodeURIComponent(`${FILE},/etc/shadow`)}`);
  check('a mixed batch succeeds for the allowed path and reports the refused one',
    res.status === 200 && res.json.urls[0].url && res.json.urls[1].error, JSON.stringify(res.json.urls[1]));

  // TTL cannot be negotiated upwards.
  res = await get(`?path=${encodeURIComponent(FILE)}&ttl=99999`);
  const exp = Number(res.json.exp);
  check('ttl is clamped server-side', res.status === 200 && exp - Math.floor(Date.now() / 1000) <= 601, String(exp));

  // Recordings: fail closed for an unindexed file, exactly like the old handler.
  nextRows = [];
  res = await get(`?path=${encodeURIComponent('/class-recordings/rec-1.webm')}`);
  check('an unindexed recording is refused for a student',
    res.status === 403 && res.json.code === 'RECORDING_UNINDEXED', JSON.stringify(res.json));

  currentUser = { id: 1, role: 'admin', tenant_id: 7 };
  res = await get(`?path=${encodeURIComponent('/class-recordings/rec-1.webm')}`);
  check('  …and signed for an admin (server.js parity)', res.status === 200 && !!res.json.url, JSON.stringify(res.json));

  // Unauthenticated: the stub answers 401, which is the real middleware's job.
  currentUser = null;
  res = await get(`?path=${encodeURIComponent(FILE)}`);
  check('401 without an authenticated principal', res.status === 401, JSON.stringify(res));

  await new Promise((resolve) => server.close(resolve));
  if (previous === undefined) delete process.env.URL_SIGNING_SECRET;
  else process.env.URL_SIGNING_SECRET = previous;
}

// ── 7. The security stack, over a real socket ────────────────────────────────
// Everything above calls functions. This issues actual HTTP requests through the
// middleware server.js installs, because a TypeError inside compression's filter
// made every route answer 500 — /api/health included — while all of those unit
// checks stayed green. Middleware that is never executed cannot fail a test.
async function liveStackTests() {
  console.log('\nThe security stack, over a real socket');

  const express = require('express');
  const http = require('http');
  const { applySecurity } = require('../src/middleware/security');

  const app = express();
  applySecurity(app);
  app.get('/ping', (req, res) => res.json({ ok: true }));
  app.get('/big', (req, res) => res.type('text/plain').send('compress me '.repeat(4096)));
  app.get('/class-recordings/clip.mp4', (req, res) => res.type('video/mp4').send('x'.repeat(60 * 1024)));

  const server = http.createServer(app).listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address();

  const get = (path) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers: { 'Accept-Encoding': 'gzip' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buffer: Buffer.concat(chunks) }));
    }).on('error', reject);
  });

  try {
    const r = await get('/ping');
    check('a request through the stack answers 200, not 500', r.status === 200, `status=${r.status}`);
    check('  \u2026and the route actually ran', r.buffer.toString().includes('"ok":true'));
    check('helmet is mounted (X-Content-Type-Options: nosniff)',
      r.headers['x-content-type-options'] === 'nosniff', String(r.headers['x-content-type-options']));

    const big = await get('/big');
    check('a compressible response is gzipped',
      big.status === 200 && big.headers['content-encoding'] === 'gzip',
      `status=${big.status} encoding=${big.headers['content-encoding']}`);

    const video = await get('/class-recordings/clip.mp4');
    check('a recording stream is NOT gzipped (never buffer an MP4)',
      video.status === 200 && !video.headers['content-encoding'],
      `encoding=${video.headers['content-encoding']}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// ── 8. verifyToken's return contract ─────────────────────────────────────────
// `verifyToken()` hands back the decoded payload, and the id lives inside it. Two
// call sites treated the payload as the id and passed it to `WHERE id = $1`:
// routes/languages.js (every admin got 403 on ?all=true) and the Socket.IO
// handshake in server.js (every websocket connection died, so chat, doubts,
// notifications and live-class events were silently dead). Both swallowed the
// Postgres error in a catch, so nothing surfaced except a wrong answer.
function verifyTokenContractTests() {
  console.log('\nverifyToken() return contract');

  const previous = process.env.JWT_SECRET;
  process.env.JWT_SECRET = 'c'.repeat(48) + '_acadynex_jwt_contract_test_key';
  const { generateToken, verifyToken } = require('../src/utils/jwt');

  const decoded = verifyToken(generateToken(4242));
  check('verifyToken returns the payload object, not the id',
    decoded && typeof decoded === 'object' && decoded.id === 4242, JSON.stringify(decoded));

  const fs = require('fs');
  const path = require('path');
  // Absolute, because this file is run as `node tests/x.cjs` from the backend root
  // — a relative '../src' would resolve against the process cwd, not this module.
  const SRC = path.join(__dirname, '..', 'src');
  const files = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  })(SRC);

  const offenders = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    // Both shapes matter: `const id = verifyToken(...)` and, as in the Socket.IO
    // handshake, a bare reassignment to a variable declared a few lines earlier.
    for (const m of src.matchAll(/(?:(?:const|let|var)\s+)?(\w+)\s*=\s*verifyToken\s*\(/g)) {
      const name = m[1];
      // A variable assigned the payload is only safe once something reads .id off it.
      if (!new RegExp(name + '\\??\\.id\\b').test(src)) offenders.push(`${path.relative(SRC, f)}: ${name}`);
    }
  }
  check('no call site passes a raw verifyToken() payload into a query',
    offenders.length === 0, offenders.join(', '));

  if (previous === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = previous;
}

// ── 9. Cache invalidation actually finds what caching wrote ──────────────────
// The store namespaces keys as `t<id>:<name>`, and invalidateTenant() deletes that
// prefix. A route that builds its own key with the tenant as a SUFFIX
// (`languages:public:t1`) writes something invalidation can never match — so the
// write succeeds, the cache keeps serving the old rows for the whole TTL, and the
// UI shows "created" next to an empty list.
async function cacheContractTests() {
  console.log('\ncache invalidation contract');

  const fs = require('fs');
  const cache = require('../src/utils/cache');

  cache.setFor(3, 'languages:public', { marker: 'before' }, 60);
  check('setFor/getFor round-trip works', cache.getFor(3, 'languages:public')?.marker === 'before');
  cache.invalidateTenant(3, 'languages:');
  check('invalidateTenant removes what setFor wrote',
    cache.getFor(3, 'languages:public') === null, 'the stale entry survived invalidation');

  // And the same trap, caught statically, before it ships again.
  const offenders = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) {
        const src = fs.readFileSync(full, 'utf8');
        const usesInvalidateTenant = /cache\.invalidateTenant\(/.test(src);
        const handBuiltTenantSuffix = /`[^`]*:t\$\{[^}]+\}`/.test(src);
        if (usesInvalidateTenant && handBuiltTenantSuffix) {
          offenders.push(path.relative(path.join(__dirname, '..'), full));
        }
      }
    }
  })(path.join(__dirname, '..', 'src'));
  check('no file mixes a hand-built tenant-suffix key with invalidateTenant()',
    offenders.length === 0, offenders.join(', '));
}

(async () => {
  signedUrlTests();
  verifyTokenContractTests();
  await cacheContractTests();
  timezoneTests();
  cspTests();
  await registryTests();
  await signAuthorizationTests();
  await signRouteTests();
  await liveStackTests();
  console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('Harness crashed:', err);
  process.exit(1);
});
