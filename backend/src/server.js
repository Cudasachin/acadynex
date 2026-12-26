const express = require('express');
const cors = require('cors');
const http = require('http');
const socketIo = require('socket.io');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const pool = require('./config/database');
const { isSocketOriginAllowed } = require('./utils/socketOrigin');

// ============================================================
// ENVIRONMENT VALIDATION
// ============================================================
const requiredEnvVars = [
  'DB_HOST', 'DB_PORT', 'DB_NAME', 'DB_USER', 'DB_PASSWORD',
  'JWT_SECRET', 'JWT_EXPIRE', 'FRONTEND_URL'
];

const missingEnvVars = requiredEnvVars.filter(varName => !process.env[varName]);

if (missingEnvVars.length > 0) {
  console.error('❌ CRITICAL: Missing required environment variables:');
  missingEnvVars.forEach(varName => console.error(`   - ${varName}`));
  console.error('\nPlease configure these in your .env file before starting the server.');
  process.exit(1);
}

// Warn about optional but recommended variables
const recommendedEnvVars = [
  'BACKEND_URL', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET'
];

const missingRecommended = recommendedEnvVars.filter(varName => !process.env[varName]);
if (missingRecommended.length > 0) {
  console.warn('⚠️  WARNING: Missing recommended environment variables:');
  missingRecommended.forEach(varName => console.warn(`   - ${varName}`));
  console.warn('Some features may not work correctly.\n');
}

// plugNmeet is the only meeting engine. Missing keys are always fatal.
// A placeholder value is now fatal in production (assertProductionSecrets below):
// a publicly known signing secret lets anyone mint moderator tokens. In local
// development a matching placeholder is still allowed with a loud warning.
if (!process.env.PLUGNMEET_API_KEY) {
  console.error('❌ CRITICAL: PLUGNMEET_API_KEY is not set.');
  console.error('   It must match `api_key:` in infrastructure/plugnmeet/config.yaml.\n');
  process.exit(1);
}
if (!process.env.PLUGNMEET_API_SECRET) {
  console.error('❌ CRITICAL: PLUGNMEET_API_SECRET is not set — join tokens cannot be signed.');
  console.error('   It must match `secret:` in infrastructure/plugnmeet/config.yaml.\n');
  process.exit(1);
}
if (process.env.PLUGNMEET_API_SECRET.startsWith('CHANGE_ME')) {
  console.warn('⚠️  WARNING: PLUGNMEET_API_SECRET is still the CHANGE_ME placeholder.');
  console.warn('   This works only while config.yaml carries the same value. Rotate both');
  console.warn('   together to a random >=32 char string. See PLUGNMEET_INTEGRATION.md §4.\n');
}

// Placeholder-secret gate. Off by default because the current deployment boots
// with CHANGE_ME keys that still match config.yaml — flipping this to refusing
// to boot would take the live classroom down. Set STRICT_SECRETS=true in .env
// immediately after rotating the plugNmeet key/secret pair, and it will refuse
// to start if any credential is still a placeholder.
const PLACEHOLDER_SECRETS = ['PLUGNMEET_API_KEY', 'PLUGNMEET_API_SECRET', 'JWT_SECRET', 'DB_PASSWORD', 'TURN_CREDENTIAL'];
if (String(process.env.STRICT_SECRETS).toLowerCase() === 'true') {
  const stillPlaceholders = PLACEHOLDER_SECRETS.filter(
    (k) => !process.env[k] || /CHANGE_ME|changeme|secret_here|your_password/i.test(process.env[k])
  );
  if (stillPlaceholders.length > 0) {
    console.error('❌ STRICT_SECRETS=true but these are missing or placeholders:');
    stillPlaceholders.forEach((k) => console.error(`   - ${k}`));
    console.error('Rotate them, then start again.\n');
    process.exit(1);
  }
  console.log('✅ STRICT_SECRETS: no placeholder credentials detected.');
}

// R-09 / R-14: in production a public CHANGE_ME / placeholder secret is not a
// credential. Fail before any listener or migration starts. The guard reports
// variable names only, so a boot log cannot leak a value. Local development
// (NODE_ENV != production) deliberately still boots with placeholders.
try {
  require('./utils/webhookSignature').assertProductionSecrets();
} catch (err) {
  console.error(`❌ ${err.message}`);
  process.exit(1);
}

// Import routes
const authRoutes = require('./routes/auth');
const courseRoutes = require('./routes/courses');
const assignmentRoutes = require('./routes/assignments');
const liveClassRoutes = require('./routes/liveClasses');
const announcementRoutes = require('./routes/announcements');
const adminRoutes = require('./routes/admin');
const paymentRoutes = require('./routes/payment');
const paymentLinkRoutes = require('./routes/paymentLinks');
const payRoutes = require('./routes/pay');
const recordingRoutes = require('./routes/recordings');
const demoRequestRoutes = require('./routes/demoRequest');
const batchRoutes = require('./routes/batches');
const batchChatRoutes = require('./routes/batchChat');
const languageRoutes = require('./routes/languages');
const h5pRoutes = require('./routes/h5p');
const studyMaterialRoutes = require('./routes/studyMaterials');
const classUnitRoutes = require('./routes/classUnits');
const branchRoutes = require('./routes/branches');
const whatsappRoutes = require('./routes/whatsapp');
const doubtRoutes = require('./routes/doubts');
const assessmentRoutes = require('./routes/assessments');
const commsRoutes = require('./routes/comms');
const { autoExpireClasses, consumeUnitsForClass } = require('./controllers/liveClassController');
const { runMigrations } = require('./migrations/runner');
const { setIo } = require('./utils/socketInstance');
const webhooksRoutes = require('./routes/webhooks');

const app = express();
const server = http.createServer(app);
// False until migrations and startup repairs have completed. The server used to
// accept HTTP while `runMigrations()` was still running, so a health check could
// pass and a request could hit a schema that did not exist yet.
let appReady = false;
const io = socketIo(server, {
  pingInterval: 30000,
  // A dead connection used to linger for 20 minutes (1200000ms) before the
  // heartbeat gave up on it, holding a socket, its rooms and its auth state the
  // whole time. 90s detects a dropped client promptly while still tolerating a
  // couple of missed pings on a flaky mobile network. Idle-but-live clients are
  // unaffected: the ping/pong heartbeat runs regardless of application traffic.
  pingTimeout: 90000,
  cors: {
    // The web frontend, the shipped hosts, local dev, and the Android native
    // socket.io client (which sends no Origin header or "null"). Anything else
    // is rejected: credentials:true with an open origin would let any site open
    // an authenticated socket in the victim's browser context.
    // SOCKET_CORS_STRICT=false restores warn-and-allow for incident triage only.
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      const allowed = [
        process.env.FRONTEND_URL,
        'https://acadynex.vita-m.com',
        'http://localhost:3000',
        'http://localhost:5173',
      ].filter(Boolean);
      if (allowed.includes(origin)) return callback(null, true);
      // SEC-004: Origin: null is a sandboxed iframe / file:// document, not a
      // native client. It is rejected unless SOCKET_ALLOW_NULL_ORIGIN=true.
      if (isSocketOriginAllowed(origin)) return callback(null, true);
      if (origin === 'null') {
        console.warn('Socket.IO: rejecting Origin: null (set SOCKET_ALLOW_NULL_ORIGIN=true only for the Android WebView)');
        return callback(new Error('Origin not allowed'), false);
      }
      if (String(process.env.SOCKET_CORS_STRICT || 'true').toLowerCase() === 'false') {
        console.warn(`⚠️  Socket.IO: unexpected origin "${origin}" — allowed by SOCKET_CORS_STRICT=false`);
        return callback(null, true);
      }
      console.warn(`⛔ Socket.IO: rejecting unexpected origin "${origin}"`);
      return callback(new Error('Origin not allowed'), false);
    },
    methods: ['GET', 'POST'],
    credentials: true,
  },
  allowEIO3: true,
});

// Make io available to controllers (e.g. liveClassController emits units-updated)
setIo(io);

// NOTE: the '/meeting' (mediasoup SFU signalling) and '/mobile-share' namespaces
// were removed with the mediasoup engine. plugNmeet is served over plain HTTP +
// WebRTC, so the only namespace is the default one, which now also carries
// class-lifecycle events (join-class / class-ended) for the embedded classroom.

// Middleware
// Fail closed: with FRONTEND_URL unset no cross-origin caller is allowed.
const frontendCorsOrigin = String(process.env.FRONTEND_URL || '').trim();
app.use(cors({
  origin: frontendCorsOrigin ? frontendCorsOrigin : false,
  credentials: true,
}));

const { configureTrustProxy, applySecurity, apiBurstLimiter, accountReadLimiter, accountWriteLimiter, uploadCountLimiter, aiLimiter, checkSocketRate, rateLimitMetrics } = require('./middleware/security');
configureTrustProxy(app);
applySecurity(app);

// Capture the RAW body for the plugNmeet and Razorpay webhooks BEFORE
// express.json() consumes the stream. Both sign the exact raw bytes (LiveKit
// uses a JWT with a sha256 claim; Razorpay uses an HMAC of the body), so
// re-serialising the parsed object is not a safe substitute. The middleware
// also parses the JSON and marks it consumed, so controllers can use req.body;
// both payment mounts are covered because the router is mounted twice, plus
// the subscriptions router's own Razorpay webhook (exact-byte HMAC verify).
const { rawBodyCapture } = require('./middleware/rawBody');
app.use(['/api/webhooks', '/api/payment/webhook', '/api/payments/webhook', '/api/subscriptions/webhooks/razorpay'], rawBodyCapture());

// Express' default 100 KB JSON ceiling made a 500-student bulk import 413
// before it ever reached the handler — the whole payload is one JSON body.
app.use(express.json({ limit: '5mb' }));
app.use(express.urlencoded({ extended: true, limit: '5mb' }));

// Express 5 leaves `req.body` UNDEFINED when no body parser matched the
// request — a POST with no body, no Content-Type, or a type we do not parse.
// Twenty controllers destructure `req.body` directly, so every one of them
// threw a TypeError on such a request and the error handler answered 500
// "Server error" instead of the handler's own 400. Normalising it to an empty
// object here keeps the validation messages the handlers already wrote.
app.use((req, _res, next) => {
  if (req.body === undefined || req.body === null) req.body = {};
  next();
});

// Abuse backstops. apiBurst is the coarse per-IP ceiling; the account limiters
// key on the bearer token here (auth has not run yet) so one institute NAT
// cannot exhaust another's budget. Real per-endpoint limits live in the route
// files, after `auth`, where the tenant is known.
app.use('/api', apiBurstLimiter, accountReadLimiter, accountWriteLimiter, uploadCountLimiter);

// Readiness gate: everything except the health probe is refused with 503 until
// the boot sequence has applied migrations and completed its repairs.
app.use((req, res, next) => {
  if (appReady || req.path === '/api/health') return next();
  res.set('Retry-After', '5');
  return res.status(503).json({ status: 'starting', error: 'The service is starting up. Please retry shortly.' });
});

// Static files
// Serve uploaded files inline (open in browser, not download).
//
// These URLs used to be world-readable: any student's homework submission,
// any receipt or chat image could be fetched with no credentials at all, and
// filenames were derived from Date.now() + Math.random(). Access now requires a
// live account token, and anything that can carry script (SVG, HTML) is forced
// to download and served with a null CSP so it cannot execute on our origin.
const INLINE_SAFE_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp',
  'application/pdf', 'text/plain', 'text/csv', 'application/json',
  'audio/mpeg', 'audio/wav', 'audio/ogg', 'audio/mp4', 'audio/x-m4a', 'audio/aac',
  'video/mp4', 'video/webm', 'video/quicktime', 'video/x-msvideo', 'video/x-matroska',
]);

// ?token=<jwt> deprecation signal: the shipped Android WebView still builds file
// URLs this way. Counted for the migration decision; throttled to one log line
// per minute so an image-heavy page does not flood the log.
let queryJwtHits = 0;
let queryJwtWarnedAt = 0;
function noteQueryJwtFileRead(which, filename) {
  queryJwtHits += 1;
  const now = Date.now();
  if (now - queryJwtWarnedAt < 60000) return;
  queryJwtWarnedAt = now;
  console.warn(`[DEPRECATION] ?token=<jwt> ${which} read (${queryJwtHits} total): ${filename} — migrate caller to GET /api/files/sign`);
}

app.get('/uploads/:filename', async (req, res) => {
  const filename = req.params.filename;
  // Validate filename — alphanumeric, dashes, dots only. `.` and `..` pass the
  // character class but are directory references, not files, so reject them
  // explicitly: path.join() below would otherwise resolve `..` to the parent
  // directory (defence in depth — no slash is reachable through a single
  // Express param, so this is not itself a read primitive).
  if (!/^[\w\-\.]+$/.test(filename) || filename === '.' || filename === '..') {
    return res.status(400).json({ error: 'Invalid filename' });
  }

  // Two credentials are accepted, in this order:
  //   1. an HMAC signed URL minted seconds ago by GET /api/files/sign. That
  //      endpoint already proved this caller may read this file, so a valid,
  //      unexpired signature IS the authorization. Preferred because nothing
  //      long-lived travels through a query string and the check is local.
  //   2. `?token=<jwt>` / Authorization header — kept only because the shipped
  //      Android WebView still builds file URLs this way. Delete this branch when
  //      mobile moves to signing.
  // A signature that is present but invalid is a refusal, never a fallthrough.
  let signed;
  try {
    signed = require('./utils/signedUrl').verify(req.query, { path: `/uploads/${filename}` });
  } catch (err) {
    // URL_SIGNING_SECRET unset is a deployment fault. The signing endpoint
    // already refuses with 503; here we degrade to the JWT path instead of
    // breaking every image in the app.
    console.warn('[SIGNATURE] verification unavailable, falling back to token:', err.message);
    signed = { ok: false, code: 'NO_SIGNATURE' };
  }
  if (signed.ok === false && signed.code !== 'NO_SIGNATURE') {
    return res.status(403).json({ error: signed.error, code: signed.code });
  }

  let viewer = null;
  if (!signed.ok) {
    const { verifyToken, hashToken } = require('./utils/jwt');
    const { verifyUserSession } = require('./middleware/auth');
    const token = req.query.token
      || (req.headers.authorization && req.headers.authorization.split(' ')[1]);
    if (req.query.token) noteQueryJwtFileRead('upload', filename);
    if (!token) {
      return res.status(401).json({ error: 'Authentication required to view this file' });
    }
    let decoded;
    try {
      decoded = verifyToken(token);
    } catch (err) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    const viewerRes = await pool.query(
      'SELECT id, is_active, is_suspended, tenant_id, role, permissions FROM users WHERE id = $1',
      [decoded.id]
    );
    viewer = viewerRes.rows[0];
    if (!viewer) return res.status(401).json({ error: 'Account no longer exists' });
    if (viewer.is_active === false || viewer.is_suspended) {
      return res.status(403).json({ error: 'Account is not active' });
    }
    const sessCheck = await verifyUserSession(viewer.id, hashToken(token));
    if (!sessCheck.ok) {
      return res.status(401).json({ error: sessCheck.error || 'Session expired', code: sessCheck.code || 'SESSION_INVALIDATED' });
    }

    // A valid JWT is not an authorization decision. This branch used to accept
    // "the account exists and is active" and nothing else, so any signed-in
    // account could read ANY uploaded file in ANY institute by guessing the
    // filename — including another student's assignment submission. The
    // signing endpoint (`GET /api/files/sign`) applies the real policy; this
    // branch now applies the same one instead of a weaker one.
    const { authorizeUpload } = require('./routes/files');
    const fileAuth = await authorizeUpload(viewer, `/uploads/${filename}`);
    if (!fileAuth.ok) {
      return res.status(fileAuth.status || 403).json({
        error: fileAuth.error || 'Access denied',
        code: fileAuth.code,
      });
    }
  }

  const filePath = path.join(__dirname, '../uploads', filename);
  const fs = require('fs');
  if (!fs.existsSync(filePath)) {
    return res.status(404).json({ error: 'File not found' });
  }

  const ext = path.extname(filename).toLowerCase();
  const mimeMap = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.webp': 'image/webp', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
    '.pdf': 'application/pdf', '.txt': 'text/plain', '.csv': 'text/csv', '.json': 'application/json',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.m4a': 'audio/mp4',
    '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
    '.avi': 'video/x-msvideo', '.mkv': 'video/x-matroska',
  };
  const mime = mimeMap[ext] || 'application/octet-stream';

  res.setHeader('Content-Type', mime);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (!INLINE_SAFE_TYPES.has(mime)) {
    // SVG/HTML/anything unknown: never render in our origin context.
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  } else {
    res.setHeader('Content-Disposition', 'inline');
  }
  res.sendFile(filePath);
});

// The stream lease is a retention guard, not a per-request metric: stamp
// last_accessed_at at most once per minute per recording. The 120-minute lease
// is refreshed well inside its window for as long as somebody is watching.
const STREAM_LEASE_STAMP_MS = 60000;
const streamLeaseStamp = new Map(); // recordingId -> last stamp (ms)
function shouldStampStreamLease(recordingId) {
  const now = Date.now();
  const last = streamLeaseStamp.get(recordingId);
  if (last !== undefined && now - last < STREAM_LEASE_STAMP_MS) return false;
  if (streamLeaseStamp.size > 10000) streamLeaseStamp.clear();
  streamLeaseStamp.set(recordingId, now);
  return true;
}

// Serve class recordings — inline for students (no download), attachment for admins with ?download=1
app.get(/^\/class-recordings\/(.*)$/, async (req, res) => {
  // Path shape is pure input validation, so it runs before either credential
  // path: a valid signature skips the JWT lookup entirely.
  const filename = req.params[0];
  if (!filename || filename.includes('..') || !/^[\w\-\.\/]+\.(webm|mp4|mov|avi|mkv)$/i.test(filename)) {
    return res.status(400).json({ error: 'Invalid filename' });
  }

  // Signed URL (preferred) or JWT (Android WebView legacy). GET /api/files/sign
  // applies the same per-class scope rules below before it mints a signature, so
  // an unexpired signature already IS that authorization decision — and unlike a
  // JWT it can be pasted into a chat without leaking an account token.
  let signed;
  try {
    signed = require('./utils/signedUrl').verify(req.query, { path: `/class-recordings/${filename}` });
  } catch (err) {
    console.warn('[SIGNATURE] verification unavailable, falling back to token:', err.message);
    signed = { ok: false, code: 'NO_SIGNATURE' };
  }
  if (signed.ok === false && signed.code !== 'NO_SIGNATURE') {
    return res.status(403).json({ error: signed.error, code: signed.code });
  }

  // A valid JWT alone is NOT authorization. This route used to stream any
  // recording file to any authenticated user — including a student who is
  // enrolled elsewhere, has fees locked, or belongs to another batch.
  let viewer = null;
  if (!signed.ok) {
    const { verifyToken, hashToken } = require('./utils/jwt');
    const { verifyUserSession } = require('./middleware/auth');
    const token = req.query.token || (req.headers.authorization && req.headers.authorization.split(' ')[1]);
    if (req.query.token) noteQueryJwtFileRead('recording', filename);

    if (!token) {
      return res.status(401).json({ error: 'Authentication required to view recording' });
    }
    let decoded;
    try {
      decoded = verifyToken(token);
    } catch (err) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }

    const viewerRes = await pool.query(
      'SELECT id, role, is_demo, is_active, is_suspended, tenant_id, permissions FROM users WHERE id = $1',
      [decoded.id]
    );
    if (viewerRes.rows.length === 0) {
      return res.status(401).json({ error: 'Account no longer exists' });
    }
    viewer = viewerRes.rows[0];
    if (viewer.is_active === false || viewer.is_suspended) {
      return res.status(403).json({ error: 'Account is not active' });
    }
    const sessCheck = await verifyUserSession(viewer.id, hashToken(token));
    if (!sessCheck.ok) {
      return res.status(401).json({ error: sessCheck.error || 'Session expired', code: sessCheck.code || 'SESSION_INVALIDATED' });
    }
  }

  const recordingBaseName = path.basename(filename);
  let classIdForScope = null;
  let recordingS3Synced = false;
  let recordingId = null;
  try {
    // Equality first so the lookup uses the file_name / file_path indexes. The
    // leading-wildcard LIKE is kept only as a fallback for historical rows whose
    // file_path is a longer path ending in the basename — it runs on a miss, not
    // on every range request a seeking player makes.
    let recRes = await pool.query(
      `SELECT id, class_id, s3_synced FROM class_recordings
        WHERE file_name = $1 OR file_path = $2
        ORDER BY id DESC LIMIT 1`,
      [recordingBaseName, filename]
    );
    if (recRes.rows.length === 0) {
      recRes = await pool.query(
        `SELECT id, class_id, s3_synced FROM class_recordings
          WHERE file_path LIKE '%' || $1
          ORDER BY id DESC LIMIT 1`,
        [recordingBaseName]
      );
    }
    if (recRes.rows[0]) {
      recordingId = recRes.rows[0].id;
      classIdForScope = recRes.rows[0].class_id;
      recordingS3Synced = recRes.rows[0].s3_synced === true;
    }
  } catch (err) {
    console.error('Recording lookup failed:', err.message);
  }

  // The scope rules only apply on the JWT path — a signature was minted by
  // /api/files/sign, which ran these same checks before signing.
  let isPrivilegedViewer = Boolean(viewer && (viewer.role === 'admin' || viewer.role === 'sub_admin'));
  if (viewer) {
    const { canReadClassRecordings } = require('./controllers/recordingController');

    if (classIdForScope !== null) {
      const scope = await canReadClassRecordings(viewer, classIdForScope);
      if (!scope.ok) {
        return res.status(scope.status || 403).json({ error: scope.error || 'Access denied', code: scope.code });
      }
    } else if (!isPrivilegedViewer) {
      // Unindexed/untracked file: fail closed for anyone who is not an admin.
      console.warn(`Recording '${filename}' has no class_recordings row — access denied for user ${viewer.id}`);
      return res.status(403).json({ error: 'Recording is not available yet', code: 'RECORDING_UNINDEXED' });
    }
  }

  const isDownload = req.query.download === '1';
  if (isDownload && !viewer && signed && signed.ok && signed.userId) {
    try {
      const roleRes = await pool.query('SELECT role FROM users WHERE id = $1', [signed.userId]);
      const signedRole = roleRes.rows[0]?.role;
      isPrivilegedViewer = signedRole === 'admin' || signedRole === 'sub_admin';
    } catch {
      isPrivilegedViewer = false;
    }
  }
  if (isDownload && !isPrivilegedViewer) {
    // Downloading the source file is an admin/instructor action, not something
    // any student holding a viewing token should be able to do.
    return res.status(403).json({ error: 'Downloads are restricted to administrators' });
  }

  // ── STREAM LEASE ─────────────────────────────────────────────────────────
  // Stamp the recording as "in use" so the retention purge does not delete it
  // and unlink the file while somebody is watching. Without this, a student's
  // video died mid-lecture: the purge deleted the row, and the next Range
  // request found nothing and answered 403/404. Under the per-batch cap only
  // the newest 2 recordings per batch survive, so on a 10-class batch lecture 7
  // was lost the moment the disk crossed 90%.
  //
  // Best-effort: a failure here must never break playback. Throttled to once per
  // minute per recording (a seeking player fires many range requests) and keyed
  // by the row id the lookup already resolved, so it is a primary-key write.
  if (recordingId !== null && shouldStampStreamLease(recordingId)) {
    try {
      await pool.query(
        'UPDATE class_recordings SET last_accessed_at = NOW() WHERE id = $1',
        [recordingId]
      );
    } catch (err) {
      console.warn('[RECORDING] could not stamp the stream lease:', err.message);
    }
  }

  // Direct CDN / Object Storage Replay Streaming: Zero Server Egress.
  // Only redirect when the row itself says the upload finished; otherwise a
  // configured-but-unsynced recording 404s at the object store instead of
  // playing from the local file that actually exists.
  const s3StorageService = require('./services/s3StorageService');
  if (recordingS3Synced && s3StorageService.isConfigured()) {
    const s3Url = s3StorageService.generatePresignedGetUrl(`recordings/${path.basename(filename)}`);
    if (s3Url) {
      return res.redirect(302, s3Url);
    }
  }

  // Hand the file off to nginx when it is configured to protect this internal
  // location (nginx/* adds /_protected/class-recordings/). Off by default so a
  // dev box without that nginx block still streams from Node.
  if (String(process.env.RECORDINGS_X_ACCEL).toLowerCase() === 'true') {
    res.setHeader('X-Accel-Redirect', `/_protected/class-recordings/${filename}`);
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Content-Type', path.extname(filename).toLowerCase() === '.mp4' ? 'video/mp4' : 'video/webm');
    res.setHeader('Content-Disposition', isDownload
      ? `attachment; filename="${path.basename(filename)}"` : 'inline');
    return res.status(200).end();
  }

  const fsp = require('fs').promises;
  const statOrNull = async (p) => {
    try { return await fsp.stat(p); } catch { return null; }
  };

  // Resolution and sizing used to be synchronous (fs.existsSync + fs.statSync in
  // the request path), which blocks the single Node process for every range
  // request a seeking viewer makes — while the same box is running a live class.
  let filePath = path.join(__dirname, '../class-recordings', filename);
  let stat = await statOrNull(filePath);
  if (!stat) {
    const { resolveRecordingFile } = require('./controllers/recordingController');
    const resolved = resolveRecordingFile(filename, path.basename(filename));
    stat = resolved ? await statOrNull(resolved) : null;
    if (stat) {
      filePath = resolved;
    } else {
      const subPath = path.join(__dirname, '../class-recordings/node_01', filename);
      stat = await statOrNull(subPath);
      if (!stat) return res.status(404).json({ error: 'Recording not found' });
      filePath = subPath;
    }
  }

  const fileSize = stat.size;
  const range = req.headers.range;
  const ext = filename.split('.').pop().toLowerCase();
  const mimeType = ext === 'mp4' ? 'video/mp4' : 'video/webm';

  // Every read stream gets an error handler: a file that vanishes between
  // stat and read (purge race) used to emit an unhandled 'error', which
  // became an uncaughtException and shut the whole server down — killing
  // webhooks and heartbeats for every live class (docs/upgrade/04 F10).
  // Closing the response also destroys the stream so an aborted seek cannot
  // leak file descriptors.
  const pipeWithGuard = (stream) => {
    stream.on('error', (err) => {
      console.error(`[STREAM] read error for ${filename}:`, err.message);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Could not read recording' });
      } else {
        res.destroy(err);
      }
    });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  };

  if (isDownload) {
    // send as attachment
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Length', fileSize);
    pipeWithGuard(fs.createReadStream(filePath));
    return;
  }

  if (range) {
    // Strict range parsing: bytes=<start>-<end>, bytes=<start>-, or the suffix
    // form bytes=-<N>. Anything else — including the old NaN start from
    // `bytes=-500` — is answered with 416 instead of handing NaN to
    // createReadStream (docs/upgrade/04 F10).
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    let start;
    let end;
    if (m && m[1] !== '') {
      start = Number(m[1]);
      end = m[2] !== '' ? Number(m[2]) : fileSize - 1;
    } else if (m && m[2] !== '') {
      const suffix = Number(m[2]);
      start = Math.max(0, fileSize - suffix);
      end = fileSize - 1;
    }
    if (
      !Number.isInteger(start) || !Number.isInteger(end) ||
      start < 0 || end < start || start >= fileSize
    ) {
      res.set('Content-Range', `bytes */${fileSize}`);
      return res.status(416).json({ error: 'Requested range not satisfiable' });
    }
    end = Math.min(end, fileSize - 1);
    const chunkSize = end - start + 1;

    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': mimeType,
      'Content-Disposition': 'inline',
    });
    pipeWithGuard(fs.createReadStream(filePath, { start, end }));
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Content-Type': mimeType,
      'Content-Disposition': 'inline',
      'Accept-Ranges': 'bytes',
    });
    pipeWithGuard(fs.createReadStream(filePath));
  }
});

// Routes
app.use('/api/auth', authRoutes);
app.use('/api/courses', courseRoutes);
app.use('/api/assignments', assignmentRoutes);
app.use('/api/live-classes', liveClassRoutes);
app.use('/api/announcements', announcementRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/payments', paymentRoutes);
app.use('/api/payment', paymentRoutes);

// Shareable payment links: admin management, plus the public page endpoints.
app.use('/api/payment-links', paymentLinkRoutes);
app.use('/api/pay', payRoutes);
app.use('/api/recordings', recordingRoutes);
app.use('/api/demo-requests', demoRequestRoutes);
app.use('/api/batches', batchRoutes);
app.use('/api/batch-chat', batchChatRoutes);
app.use('/api/languages', languageRoutes);
app.use('/api/h5p', h5pRoutes);
app.use('/api/study-materials', studyMaterialRoutes);
app.use('/api/class-units', classUnitRoutes);
app.use('/api/branches', branchRoutes);
app.use('/api/admin/whatsapp', whatsappRoutes);
app.use('/api/webhooks', webhooksRoutes);
app.use('/api/doubts', doubtRoutes);
app.use('/api/assessments', assessmentRoutes);
app.use('/api/report-cards', require('./routes/reportCards'));
app.use('/api/comms', commsRoutes);
// List-Unsubscribe target. Token-authenticated by design: a one-click
// unsubscribe arrives from a mail client with no session cookie.
app.use('/api/email', require('./email/preferencesRouter'));

// AI surfaces: batch-scoped question generation, doubt tutor, recording
// transcripts, and the per-tenant budget + kill switch. The router travels with
// its controller, and every route is auth'd with role gates at the edge.
app.use('/api/ai', aiLimiter, require('./controllers/aiController').router);

// Signed file URLs. GET /api/files/sign is the only place a JWT stops being a
// query parameter: it checks ownership server-side and returns a minutes-long
// HMAC URL.
app.use('/api/files', require('./routes/files'));

// Revenue screens: settlement transparency, recovered money, published usage
// meter, XLSX/CSV exports and printable sheets; plus QR attendance and faculty
// payroll.
app.use('/api/reports', require('./routes/reports'));
app.use('/api/certificates', require('./routes/certificates'));
app.use('/api/attendance-qr', require('./routes/attendanceQr'));
app.use('/api/payroll', require('./routes/payroll'));

// ── Platform roadmap slices (feat/platform-roadmap-all integration) ──────────
// Every router below is per-tenant + flag-gated at its own edge; mounting is
// safe with zero config (flags fail open/closed per slice, never 500 on boot).
// NOTE: /api/payroll is mounted above (pre-existing) — do NOT re-mount it here.
// Billing: multicurrency quotes + plans/subs lifecycle + GST invoices + EMI.
app.use('/api/billing', require('./routes/billing'));
app.use('/api/subscriptions', require('./routes/subscriptions'));
app.use('/api/invoices', require('./routes/invoices'));
app.use('/api/emi', require('./routes/emi'));
// Portals: parent + alumni + visa tracking + counselor dashboard.
app.use('/api/parent', require('./routes/parent'));
app.use('/api/alumni', require('./routes/alumni'));
app.use('/api/visa', require('./routes/visa'));
app.use('/api/counselor', require('./routes/counselor'));
// Insight grid.
app.use('/api/analytics', require('./routes/analytics'));
// White-label + i18n.
app.use('/api/branding', require('./routes/branding'));
app.use('/api/domains', require('./routes/domains'));
app.use('/api/i18n', require('./routes/i18n'));
// Advanced CBT + proctoring (exams intentionally NOT on /api/assessments).
app.use('/api/exams', require('./routes/exams'));
app.use('/api/proctoring', require('./routes/proctoring'));
// Corporate training (+ nested branch router).
app.use('/api/corporate', require('./routes/corporate'));
app.use('/api/corporate/branches', require('./routes/corporateBranches'));
// Smart scheduling board.
app.use('/api/scheduling', require('./routes/scheduling'));
// Comms automation (never on /api/comms or /api/email).
app.use('/api/workflows', require('./routes/workflows'));
app.use('/api/campaigns', require('./routes/campaigns'));
// CRM + growth.
app.use('/api/crm', require('./routes/crm'));
app.use('/api/affiliates', require('./routes/affiliates'));
app.use('/api/bundles', require('./routes/bundles'));
// Learning experience: gamification, community, memberships, doubt sessions,
// progress, pronunciation, coach training, bulk importers, NCRF credits.
app.use('/api/gamify', require('./routes/gamify'));
app.use('/api/community', require('./routes/community'));
app.use('/api/memberships', require('./routes/memberships'));
app.use('/api/doubt-sessions', require('./routes/doubtSessions'));
app.use('/api/progress', require('./routes/progress'));
app.use('/api/pronunciation', require('./routes/pronunciation'));
app.use('/api/training', require('./routes/training'));
app.use('/api/importers', require('./routes/importers'));
app.use('/api/ncrf', require('./routes/ncrf'));
// Media + engagement infra: DRM, push, smartboard, library.
app.use('/api/drm', require('./routes/drm'));
app.use('/api/push', require('./routes/push'));
app.use('/api/smartboard', require('./routes/smartboard'));
app.use('/api/library', require('./routes/library'));
app.use('/api/wa-sender', require('./routes/waSender'));

// Health check. This is what the deploy script and any uptime monitor reads,
// so a static `{status:'ok'}` hid a dead database behind a green check.
app.get('/api/health', async (req, res) => {
  if (!appReady) {
    res.set('Retry-After', '5');
    return res.status(503).json({
      status: 'starting',
      db: 'unknown',
      uptime_seconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  }
  try {
    await pool.query('SELECT 1');
    // Meeting-server reachability (Phase 8 improvement): the classroom can be
    // broken while the LMS looks healthy — the two failures have different
    // owners. Bounded at 2.5s so a hung plugNmeet cannot stall the health
    // endpoint (the adapter's own call is bounded by F1 at 10s).
    let meetingServer = 'unknown';
    try {
      const { probeReachable } = require('./services/plugnmeetAdapter');
      const probe = await Promise.race([
        probeReachable(),
        new Promise((resolve) => setTimeout(() => resolve({ reachable: false, error: 'probe timeout' }), 2500)),
      ]);
      meetingServer = probe.reachable ? 'reachable' : 'unreachable';
      if (!probe.reachable) console.warn('[HEALTH] meeting server unreachable:', probe.error || '');
    } catch (probeErr) {
      meetingServer = 'unreachable';
      console.warn('[HEALTH] meeting server probe failed:', probeErr.message);
    }
    res.json({
      status: 'ok',
      db: 'ok',
      meeting_server: meetingServer,
      uptime_seconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    console.error('[HEALTH] database check failed:', err.message);
    res.status(503).json({
      status: 'degraded',
      db: 'unavailable',
      uptime_seconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  }
});

// Cache stats (internal — useful for monitoring RAM usage of in-process cache)
app.get('/api/health/cache', (req, res) => {
  const cache = require('./utils/cache');
  res.json({ status: 'ok', cache: cache.stats(), rateLimits: rateLimitMetrics(), queryJwtFileReads: queryJwtHits });
});

// Socket.IO for real-time features
const { checkMessage } = require('./utils/contentFilter');
const { verifyToken, hashToken } = require('./utils/jwt');
const { _internals: authInternals } = require('./middleware/auth');

// Track userId -> Set<socketId> for multi-tab safe user room registration.
// Evicting older sessions happens explicitly via disconnectUserSockets(tokenHashes)
// on login overflow or session revocation — never on a new tab connecting.
const userSocketsMap = new Map();

/**
 * Socket authentication.
 *
 * The default namespace used to be completely open: `register-user` and
 * `join-class` trusted whatever id the browser sent, so anyone could join
 * another user's `user-{id}` room (receiving their notifications and credit
 * updates) or any `class-{id}` room. That is only acceptable while the
 * classroom is a first-party page; now that class-lifecycle events
 * (`class-ended`) are the only way the embedded plugNmeet classroom learns that
 * a class finished, an open namespace would let a stranger terminate other
 * users' sessions client-side. So the token is mandatory.
 */
io.use(async (socket, next) => {
  const token =
    socket.handshake.auth?.token ||
    socket.handshake.headers?.authorization?.replace(/^Bearer\s+/i, '') ||
    socket.handshake.query?.token;

  if (!token) return next(new Error('Authentication required'));
  if (!appReady) return next(new Error('Server starting'));

  let userId;
  try {
    // Same trap as routes/languages.js: verifyToken hands back the payload, and the
    // id is inside it. Passing the payload to `WHERE id = $1` threw on every
    // handshake, so no browser ever completed a websocket connection — batch chat,
    // doubt threads, notifications and live-class events were all silently dead
    // while the REST API looked healthy.
    const decoded = verifyToken(token); // throws on expiry / bad signature
    userId = decoded.id;
  } catch (err) {
    return next(new Error(
      err.name === 'TokenExpiredError' ? 'Token expired' : 'Invalid token'
    ));
  }

  try {
    const res = await pool.query(
      `SELECT id, name, email, role, tenant_id, is_active, is_suspended, is_demo, demo_expires_at
         FROM users WHERE id = $1`,
      [userId]
    );
    const user = res.rows[0];
    if (!user) return next(new Error('Account not found'));
    if (user.is_active === false) return next(new Error('Account deactivated'));
    if (user.is_suspended) return next(new Error('Account suspended'));
    if (user.is_demo && user.demo_expires_at && new Date(user.demo_expires_at) < new Date()) {
      return next(new Error('Demo session expired'));
    }

    // Single-session parity with the HTTP middleware. A missing table (first
    // boot) or a transient pool fault skips the check so it can never
    // disconnect a live classroom; anything else fails the handshake.
    try {
      const sess = await pool.query(
        `SELECT 1 FROM user_sessions
          WHERE user_id = $1 AND token_hash = $2 AND is_active = true AND expires_at > NOW()
          LIMIT 1`,
        [user.id, hashToken(token)]
      );
      if (sess.rows.length === 0) {
        // A logged-out or rotated token must not keep a socket open just
        // because NO other session happens to be active. If the account has
        // session rows at all, the presented token must be one of them.
        const any = await pool.query(
          'SELECT 1 FROM user_sessions WHERE user_id = $1 LIMIT 1',
          [user.id]
        );
        if (any.rows.length > 0) return next(new Error('Session invalidated'));
      }
    } catch (e) {
      const bypass = authInternals.isTransientSessionError(e);
      console.warn(`[SOCKET-AUTH] session check skipped (${bypass || 'unknown'}): ${e.message}`);
      if (!bypass) return next(new Error('Session verification failed'));
    }

    socket.data.user = user;
    // Password rotation must be able to distinguish the current socket from a
    // stolen one; this is the same hash the REST session lookup uses.
    socket.data.tokenHash = hashToken(token);
    next();
  } catch (err) {
    next(new Error('Authentication failed'));
  }
});

/** Current authenticated user id, or null. */
const socketUserId = (socket) => (socket.data.user ? String(socket.data.user.id) : null);

/**
 * May this socket's user touch this batch's chat room?
 * Batch id arrives from the client, so it must be validated as a number and
 * then checked against real membership — staff-only rooms additionally require
 * a staff role.
 */
async function mayAccessBatchRoom(user, batchId, type) {
  if (!user || !batchId || !/^\d+$/.test(String(batchId))) return false;
  if (type === 'internal' && !['admin', 'sub_admin', 'teacher', 'channel_partner'].includes(user.role)) {
    return false;
  }
  const { canAccessBatch } = require('./middleware/scope');
  try {
    return await canAccessBatch(user, batchId);
  } catch (err) {
    console.error('[BATCH-CHAT] membership check failed:', err.message);
    return false;
  }
}

/**
 * Can this user receive events for the given class?
 * Mirrors liveClassController.joinClass's access rules (minus the credit gate,
 * which only governs joining, not observing that a class ended).
 */
async function canAccessClass(user, classId) {
  const { tenantIdOf } = require('./middleware/scope');
  const tenantId = tenantIdOf(user);

  const res = await pool.query(
    `SELECT lc.instructor_id, lc.batch_id, lc.tenant_id, b.is_demo_batch
       FROM live_classes lc
       LEFT JOIN batches b ON b.id = lc.batch_id
      WHERE lc.id = $1 AND lc.tenant_id = $2`,
    [classId, tenantId]
  );
  if (res.rows.length === 0) return false;
  const cls = res.rows[0];

  if (user.role === 'admin' || user.role === 'sub_admin') return true;
  if (String(cls.instructor_id) === String(user.id)) return true;
  // A demo account may observe only a demo batch, never a paid cohort.
  if (!cls.batch_id) return false;
  if (user.is_demo) return cls.is_demo_batch === true;

  const enrolled = await pool.query(
    `SELECT 1 FROM batch_students
      WHERE batch_id = $1 AND student_id = $2 AND tenant_id = $3
        AND status IN ('active','deactivated','completed')
      LIMIT 1`,
    [cls.batch_id, user.id, tenantId]
  );
  if (enrolled.rows.length > 0) return true;

  const teacher = await pool.query(
    'SELECT 1 FROM batch_teachers WHERE batch_id = $1 AND teacher_id = $2 AND tenant_id = $3 LIMIT 1',
    [cls.batch_id, user.id, tenantId]
  );
  return teacher.rows.length > 0;
}

io.on('connection', (socket) => {
  console.log('New client connected:', socket.id);

  // Register user socket — multi-tab safe: keep sibling tabs sharing active
  // sessions connected; login/revocation explicitly disconnects evicted hashes.
  socket.on('register-user', () => {
    const userId = socketUserId(socket);
    if (!userId) return;
    let sockets = userSocketsMap.get(userId);
    if (!sockets) {
      sockets = new Set();
      userSocketsMap.set(userId, sockets);
    }
    sockets.add(socket.id);
    socket.userId = userId;
    socket.join(`user-${userId}`);
  });

  // Class lifecycle room — this is how the embedded plugNmeet classroom learns
  // that the teacher ended the class or that it auto-expired.
  socket.on('join-class', async (payload) => {
    const classId = Number(payload?.classId ?? payload);
    if (!Number.isInteger(classId) || classId <= 0) return;
    const user = socket.data.user;
    try {
      if (!(await canAccessClass(user, classId))) {
        socket.emit('class-access-denied', { classId });
        return;
      }
    } catch (err) {
      console.error('[SOCKET] join-class check failed:', err.message);
      return;
    }
    socket.join(`class-${classId}`);
    socket.data.classId = classId;
  });

  socket.on('leave-class', (payload) => {
    const classId = Number(payload?.classId ?? payload);
    if (!Number.isInteger(classId) || classId <= 0) return;
    socket.leave(`class-${classId}`);
    if (String(socket.data.classId) === String(classId)) socket.data.classId = null;
  });

  socket.on('send-chat-message', (data) => {
    if (!socket.data.classId || String(socket.data.classId) !== String(data?.classId)) return;
    const text = data?.message || data?.text || '';
    const check = checkMessage(text);
    if (check.blocked) {
      socket.emit('message-blocked', { reason: check.reason });
      return;
    }
    // The client used to choose its own display name and role, so a student
    // could broadcast as "Teacher". Identity comes from the verified handshake.
    const me = socket.data.user;
    io.to(`class-${data.classId}`).emit('new-chat-message', {
      ...data,
      userId: me.id,
      user_id: me.id,
      senderId: me.id,
      sender_id: me.id,
      name: me.name,
      user_name: me.name,
      senderName: me.name,
      sender_name: me.name,
      role: me.role,
      sender_role: me.role,
    });
  });

  socket.on('typing', (data) => {
    if (!checkSocketRate(socket, 'typing', 30, 60000)) return;
    if (!socket.data.classId || String(socket.data.classId) !== String(data?.classId)) return;
    socket.to(`class-${data.classId}`).emit('user-typing', data);
  });

  // Batch chat
  socket.on('join-batch-chat', async (data) => {
    if (!checkSocketRate(socket, 'join-batch-chat', 30, 60000)) {
      socket.emit('rate-limited', { event: 'join-batch-chat' });
      return;
    }
    const batchId = typeof data === 'object' ? data.batchId : data;
    const type = typeof data === 'object' ? data.type : null;
    const roomSuffix = type === 'internal' ? '-internal' : '-standard';

    // Membership was never verified: any logged-in student could join
    // `batch-<anyId>-standard` and receive that batch's last 150 messages.
    if (!(await mayAccessBatchRoom(socket.data.user, batchId, type))) {
      socket.emit('batch-access-denied', { batchId, reason: 'You are not a member of this batch.' });
      return;
    }

    socket.join(`batch-${batchId}${roomSuffix}`);
    io.to(`batch-${batchId}${roomSuffix}`).emit('user-joined-batch', { socketId: socket.id });

    try {
      const chatStorage = require('./utils/chatStorage');
      const messages = chatStorage.getBatchChat(String(batchId), type).slice(-150);
      socket.emit('batch-history', { batchId: String(batchId), type, messages });
    } catch (err) {
      console.error('[BATCH-CHAT] Error sending history on join:', err.message);
    }
  });

  // Explicit history request (for re-syncs without re-joining)
  socket.on('get-batch-history', async (data) => {
    if (!checkSocketRate(socket, 'get-batch-history', 30, 60000)) {
      socket.emit('rate-limited', { event: 'get-batch-history' });
      return;
    }
    try {
      const chatStorage = require('./utils/chatStorage');
      const batchId = String(data?.batchId || data);
      const type = data?.type || null;
      const limit = Math.min(data?.limit || 150, 300);

      if (!(await mayAccessBatchRoom(socket.data.user, batchId, type))) {
        return socket.emit('batch-access-denied', { batchId, reason: 'You are not a member of this batch.' });
      }

      const messages = chatStorage.getBatchChat(batchId, type).slice(-limit);
      socket.emit('batch-history', { batchId, type, messages });
    } catch (err) {
      console.error('[BATCH-CHAT] Error serving history:', err.message);
    }
  });

  socket.on('leave-batch-chat', (data) => {
    const batchId = typeof data === 'object' ? data.batchId : data;
    const type = typeof data === 'object' ? data.type : null;
    const roomSuffix = type === 'internal' ? '-internal' : '-standard';
    socket.leave(`batch-${batchId}${roomSuffix}`);
    io.to(`batch-${batchId}${roomSuffix}`).emit('user-left-batch', { socketId: socket.id });
  });

  socket.on('send-batch-message', async (data) => {
    if (!checkSocketRate(socket, 'send-batch-message', 60, 60000)) {
      socket.emit('rate-limited', { event: 'send-batch-message' });
      return;
    }
    const text = data?.message || data?.text || '';
    const check = checkMessage(text);
    if (check.blocked) {
      socket.emit('message-blocked', { reason: check.reason });
      return;
    }
    // Without this any client could name a batch id and have the server
    // broadcast injected messages into that batch's room.
    if (!(await mayAccessBatchRoom(socket.data.user, data?.batchId, data?.type))) return;

    // The REST endpoint persisted the message; the socket's only job is to
    // fan it out. Broadcast the stored row, not the client's copy, so a
    // student cannot invent a message (or another sender) that never existed.
    const roomSuffix = data.type === 'internal' ? '-internal' : '-standard';
    try {
      const chatStorage = require('./utils/chatStorage');
      const stored = chatStorage.getBatchChat(String(data.batchId), data.type)
        .find((m) => String(m.id) === String(data?.message?.id));
      if (!stored || String(stored.user_id) !== socketUserId(socket)) return;
      io.to(`batch-${data.batchId}${roomSuffix}`).emit('new-batch-message', {
        ...data,
        message: stored,
      });
    } catch (err) {
      console.error('[BATCH-CHAT] broadcast failed:', err.message);
    }
  });

  socket.on('batch-typing', async (data) => {
    if (!checkSocketRate(socket, 'batch-typing', 30, 60000)) return;
    if (!(await mayAccessBatchRoom(socket.data.user, data?.batchId, data?.type))) return;
    const roomSuffix = data.type === 'internal' ? '-internal' : '-standard';
    socket.to(`batch-${data.batchId}${roomSuffix}`).emit('user-typing-batch', data);
  });

  // User-specific notification room — id always comes from the verified token.
  socket.on('join-user-room', () => {
    const userId = socketUserId(socket);
    if (!userId) return;
    socket.join(`user-${userId}`);
  });

  socket.on('disconnect', () => {
    if (socket.userId) {
      const sockets = userSocketsMap.get(socket.userId);
      if (sockets) {
        sockets.delete(socket.id);
        if (sockets.size === 0) userSocketsMap.delete(socket.userId);
      }
    }
    console.log('Client disconnected:', socket.id);
  });
});

// Error handling middleware
app.use((err, req, res, next) => {
  // SQLSTATE 22P02 — "invalid input syntax for type integer". The routers
  // guard their integer path parameters (see utils/params.js), so this is the
  // backstop for a value that arrived somewhere else: a query string, a
  // body field, or a route this codebase has not guarded yet.
  //
  // It is a malformed request, not a server fault, so it must not answer 500
  // and must not write a stack trace to the log. The route-level guards turn
  // the common cases into a 404 before they ever reach the database.
  if (err && err.code === '22P02') {
    console.warn(`⚠️ Malformed identifier rejected (${req.method} ${req.originalUrl}): ${err.message}`);
    return res.status(400).json({ error: 'Invalid identifier' });
  }

  console.error(err.stack);
  res.status(500).json({ error: 'Something went wrong!' });
});

// 404 handler
app.use((req, res) => {
  res.status(404).json({ error: 'Route not found' });
});

const PORT = process.env.PORT || 5000;

// ── Graceful shutdown + crash guards ─────────────────────────────────────────
// A process that continues after an uncaught exception has an undefined state:
// it may hold half-closed sockets, a broken pool and a corrupted cache. PM2 is
// the supervisor; the correct response is a clean exit so it restarts us.
let shuttingDown = false;
async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`🛑 ${signal} received — closing the HTTP server, sockets and DB pool`);

  const force = setTimeout(() => {
    console.error('❌ Graceful shutdown timed out after 10s — forcing exit');
    process.exit(exitCode || 1);
  }, 10000);
  force.unref();

  try {
    try {
      for (const task of cron.getTasks?.().values?.() || []) {
        task.stop?.();
      }
    } catch { /* ignore */ }
    try {
      const { closeRedis } = require('./middleware/security');
      await closeRedis?.();
    } catch { /* ignore */ }
    try {
      const waBridge = require('./services/waBridge');
      waBridge.stopBridge?.();
    } catch { /* ignore */ }
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => {
      try { io.close(resolve); } catch { resolve(); }
    });
    await pool.end();
  } catch (err) {
    console.error('Shutdown error:', err.message);
  } finally {
    clearTimeout(force);
    process.exit(exitCode);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM', 0));
process.on('SIGINT', () => shutdown('SIGINT', 0));
process.on('unhandledRejection', (reason) => {
  console.error('❌ Unhandled Promise Rejection:', reason);
});
process.on('uncaughtException', (err) => {
  console.error('❌ Uncaught Exception:', err);
  if (err.code === 'EADDRINUSE') {
    console.error('Port already in use — exiting.');
    process.exit(1);
  }
  shutdown('uncaughtException', 1);
});

// ── Run DB migrations BEFORE crons start ─────────────────────────────────────
// Migrations are in backend/src/migrations/*.sql, applied in filename order.
// Each migration runs at most once (tracked in migrations_log table).
// This MUST complete before crons start so the UNIQUE constraint on
// class_unit_consumption exists before consumeUnitsForClass() is ever called.
runMigrations().then(async () => {
  // DB-managed AI provider key (AdminAiPage) into the runtime, so resolveConfig()
  // sees it from the first request. Never fatal: env fallback still applies.
  try {
    const { loadDbKeys } = require('./services/aiProvider');
    await loadDbKeys(require('./config/database'), 1);
  } catch (err) {
    console.warn('⚠️ [AI] DB key boot load skipped:', err.message);
  }
  // Run recording cleanup immediately on startup — purges any recordings older than
  // 48h that were missed while the server was down (e.g. May 4th recordings on May 7th).
  console.log('🔄 Running initial recording cleanup on startup...');
  try {
    const { runRecordingCleanup } = require('./controllers/recordingController');
    await runRecordingCleanup();
    console.log('✅ Startup recording cleanup complete');
  } catch (err) {
    console.error('❌ Startup recording cleanup error:', err.message);
  }

  // plugNmeet owns recording capture end-to-end (its own recorder container
  // writes MP4s into the shared class-recordings mount and reports lifecycle
  // through signed webhooks), so there is no local recording session to recover.
  // The only local concern is orphan DB rows left 'recording' by a hard restart;
  // clear them so the retention crowns can eventually reap them.
  console.log('🔄 Marking orphaned in-progress recordings as interrupted...');
  try {
    await pool.query(
      `UPDATE class_recordings
          SET status = 'interrupted', updated_at = NOW()
        WHERE status IN ('recording', 'processing')`
    );
    console.log('✅ Startup recording recovery complete');
  } catch (err) {
    console.error('❌ Startup recording recovery error:', err.message);
  }

  // Run class expiry immediately on startup — catches any classes that completed
  // while the server was down/restarting. Don't wait 15 minutes for first cron tick.
  console.log('🔄 Running initial class expiry check on startup...');
  try {
    await autoExpireClasses();

    // Fallback: catch scheduled-but-never-started classes well past their end time
    const result = await pool.query(
      `UPDATE live_classes
       SET status = 'completed',
           ended_at = CASE WHEN ended_at IS NULL THEN NOW() ELSE ended_at END,
           actual_duration_minutes = CASE
             WHEN started_at IS NOT NULL AND ended_at IS NULL
             THEN EXTRACT(EPOCH FROM (NOW() - started_at)) / 60
             ELSE COALESCE(actual_duration_minutes, 0)
           END
       WHERE status = 'scheduled'
         AND scheduled_at + (duration * interval '1 minute') < NOW() - interval '2 hours'
       RETURNING id, batch_id, started_at`
    );
    if (result.rows.length > 0) {
      console.log(`✅ Startup: marked ${result.rows.length} stale scheduled class(es) as completed`);
      for (const cls of result.rows) {
        if (cls.batch_id && cls.started_at) {
          try {
            await consumeUnitsForClass(cls.id, cls.batch_id);
          } catch (err) {
            console.error(`❌ Startup unit consumption failed for class ${cls.id}:`, err.message);
          }
        }
      }
    } else {
      console.log('✅ Startup class expiry check complete — no stale classes found');
    }
  } catch (err) {
    console.error('❌ Startup class expiry error:', err.message);
  }

  appReady = true;
  console.log('✅ Application ready — migrations applied, startup repairs complete');
}).catch(err => {
  console.error('❌ CRITICAL: Startup migration/validation failed:', err.message);
  console.error('Server cannot start safely — exiting to prevent data corruption.');
  process.exit(1);
});

// ── Cron jobs ─────────────────────────────────────────────────────────────────
// NOTE: migrations run first (above), so indexes are guaranteed to exist
// before any cron tick fires.
const cronMutexes = {};

function cronMutex(name, fn) {
  return async () => {
    if (!appReady) {
      console.log(`[CRON-MUTEX] ${name} skipped — application is still booting.`);
      return;
    }
    if (cronMutexes[name]) {
      console.log(`[CRON-MUTEX] ${name} is already running, skipping execution.`);
      return;
    }
    cronMutexes[name] = true;
    try {
      await fn();
    } catch (err) {
      console.error(`[CRON-MUTEX] Error running ${name}:`, err);
    } finally {
      cronMutexes[name] = false;
    }
  };
}

cron.schedule('0 * * * *', cronMutex('demo_account_cleanup', async () => {
  try {
    console.log('🧹 Running demo account cleanup...');
    const result = await pool.query(
      `DELETE FROM users 
       WHERE is_demo = true 
         AND demo_expires_at IS NOT NULL 
         AND demo_expires_at < NOW()
         AND id NOT IN (
           SELECT DISTINCT bs.student_id 
           FROM batch_students bs
           JOIN live_classes lc ON bs.batch_id = lc.batch_id
           WHERE lc.status = 'live'
         )
       RETURNING id, email`
    );
    if (result.rows.length > 0) {
      console.log(`✅ Deleted ${result.rows.length} expired demo accounts`);
    }
  } catch (error) {
    console.error('❌ Demo account cleanup error:', error);
  }
}));

// H5P health check — runs every hour
// Verifies H5P tables are accessible and content is queryable
cron.schedule('30 * * * *', cronMutex('h5p_health_check', async () => {
  try {
    // Just verify DB tables are accessible — no remote code fetching
    const [contentRes, typesRes] = await Promise.all([
      pool.query('SELECT COUNT(*) as total FROM h5p_contents'),
      pool.query('SELECT COUNT(*) as total FROM h5p_content_types'),
    ]);

    const contentCount = parseInt(contentRes.rows[0].total) || 0;
    const typeCount = parseInt(typesRes.rows[0].total) || 0;

    console.log(`✅ H5P DB check — ${contentCount} content item(s), ${typeCount} content type(s)`);
  } catch (error) {
    console.error('❌ H5P health check failed:', error.message);
  }
}));



// Auto-delete demo batches 30 days after their end_date (runs every 6 hours)
// Also deletes empty demo batches with no active demo users
cron.schedule('0 */6 * * *', cronMutex('demo_batch_cleanup', async () => {
  try {
    // Delete demo batches that ended more than 30 days ago
    const expiredResult = await pool.query(
      `DELETE FROM batches
       WHERE is_demo_batch = true
         AND end_date < NOW() - INTERVAL '30 days'
       RETURNING id, name`
    );
    if (expiredResult.rows.length > 0) {
      console.log(`🗑️  Auto-deleted ${expiredResult.rows.length} expired demo batches (30d past end): ${expiredResult.rows.map(r => r.name).join(', ')}`);
    }

    // Also delete empty demo batches with no active demo users (created > 48h ago)
    const emptyResult = await pool.query(
      `DELETE FROM batches
       WHERE is_demo_batch = true
         AND id NOT IN (
           SELECT DISTINCT demo_batch_id FROM users
           WHERE is_demo = true
             AND demo_expires_at > NOW()
             AND demo_batch_id IS NOT NULL
         )
         -- A demo student who PAYS is converted (is_demo=false,
         -- demo_batch_id=NULL), so the guard above does not see them — and the
         -- batch was deleted out from under a paying student: their enrolment
         -- was destroyed, their payments row survived pointing at a batch that
         -- no longer existed, and every later sync or refund for them 500'd.
         -- Never delete a batch that still has a non-demo student or any
         -- payment against it.
         AND id NOT IN (
           SELECT DISTINCT bs.batch_id FROM batch_students bs
           JOIN users u ON u.id = bs.student_id
           WHERE (u.is_demo IS NULL OR u.is_demo = false)
         )
         AND id NOT IN (SELECT DISTINCT batch_id FROM payments WHERE batch_id IS NOT NULL)
         AND created_at < NOW() - INTERVAL '48 hours'
       RETURNING id, name`
    );
    if (emptyResult.rows.length > 0) {
      console.log(`🗑️  Auto-deleted ${emptyResult.rows.length} empty demo batches: ${emptyResult.rows.map(r => r.name).join(', ')}`);
    }
  } catch (error) {
    console.error('❌ Demo batch cleanup error:', error);
  }
}));

// Delete expired demo leads (runs daily at 2am)
//
// PER-TENANT RETENTION, and only CLOSED leads.
//
// Two things were wrong with the old statement.
//
// 1. It deleted EVERY lead older than 30 days regardless of state, which meant
//    a PROSPECT WHO WAS NEVER CONTACTED had their name, phone and email
//    hard-deleted while the institute was still trying to sell to them. A
//    closed lead (rejected, demo taken, cancelled) has no further purpose and
//    DPDP data-minimisation says it should go; an OPEN lead is a live sales
//    opportunity, so it is kept and surfaced as `stale_pending` in the funnel
//    report instead.
//
// 2. One window for every institute. This job runs per tenant, and each
//    tenant's window comes from its own `demo_lead_retention_days` setting
//    (default 30). A chain that keeps its leads for a year gets a year; a
//    pilot that wants them gone in a week gets a week.
//
// It is NOT scoped to the caller's tenant, because this is a platform job, not
// an operator action — the operator action is
// POST /api/demo-requests/cleanup-old, which IS tenant-scoped.
cron.schedule('0 2 * * *', cronMutex('demo_requests_cleanup', async () => {
  try {
    const { getTenantSetting } = require('./middleware/scope');
    const tenants = await pool.query('SELECT id FROM tenants ORDER BY id');
    let total = 0;

    for (const t of tenants.rows) {
      const tenantId = t.id;
      const raw = await getTenantSetting(tenantId, 'demo_lead_retention_days', '30');
      const days = Math.min(Math.max(parseInt(raw, 10) || 30, 1), 365);

      const result = await pool.query(
        `DELETE FROM demo_requests
          WHERE tenant_id = $1
            AND created_at < NOW() - ($2 || ' days')::interval
            AND deleted_at IS NULL
            AND status IN ('rejected', 'demo_taken', 'cancelled')
          RETURNING id`,
        [tenantId, String(days)]
      );
      if (result.rows.length > 0) {
        total += result.rows.length;
        console.log(`🗑️  tenant ${tenantId}: deleted ${result.rows.length} closed demo lead(s) older than ${days} days`);
      }
    }

    if (total > 0) console.log(`🗑️  Deleted ${total} closed demo leads in total`);
  } catch (error) {
    console.error('❌ Demo request cleanup error:', error);
  }
}));

// Recording cleanup — delete recordings (file + DB) older than 48 hours (runs every 6 hours)
cron.schedule('0 */6 * * *', cronMutex('recording_cleanup', async () => {
  try {
    const { runRecordingCleanup } = require('./controllers/recordingController');
    await runRecordingCleanup();
  } catch (error) {
    console.error('❌ Recording cleanup error:', error);
  }
}));

// NOTE: the former "midnight_recording_processing" cron merged local FFmpeg
// parts. plugNmeet's recorder finalises MP4s itself and signals completion via
// the recording_transcoding_finished webhook, so there is nothing to merge here.
// Recording rows are still reaped by the cleanup + strict-retention crons below.

// Removed external health check cron due to security vulnerability (remote code execution)

// Auto-delete batch chat messages older than 48 hours (runs every hour)
cron.schedule('0 * * * *', cronMutex('batch_chat_cleanup', async () => {
  try {
    const chatStorage = require('./utils/chatStorage');
    const fs = require('fs');
    const path = require('path');
    const CHAT_DIR = path.join(__dirname, '../chat_data');
    const UPLOADS_DIR = path.join(__dirname, '../uploads');

    if (!fs.existsSync(CHAT_DIR)) return;

    const files = fs.readdirSync(CHAT_DIR).filter(f => f.endsWith('.json'));
    const cutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000); // 14 days ago (Task 32B)
    let totalDeleted = 0;

    for (const file of files) {
      const batchId = file.replace('batch_', '').replace('.json', '');
      const messages = chatStorage.getBatchChat(batchId);
      const toDelete = messages.filter(m => new Date(m.created_at) <= cutoff);
      const filtered = messages.filter(m => new Date(m.created_at) > cutoff);

      if (toDelete.length > 0) {
        // Also delete associated media files (Task 32B)
        for (const m of toDelete) {
          if (m.media_url && m.media_url.startsWith('/uploads/')) {
            const filename = m.media_url.replace('/uploads/', '');
            const filePath = path.join(UPLOADS_DIR, filename);
            if (fs.existsSync(filePath)) {
              try { fs.unlinkSync(filePath); } catch (_) {}
            }
          }
        }
        chatStorage.saveBatchChat(batchId, filtered);
        totalDeleted += toDelete.length;
      }
    }

    // Also prune the database table to match JSON storage
    await pool.query('DELETE FROM batch_chat_messages WHERE created_at < $1', [cutoff]);

    if (totalDeleted > 0) {
      console.log(`🧹 Batch chat cleanup: deleted ${totalDeleted} message(s) older than 14 days`);
    }
  } catch (error) {
    console.error('❌ Batch chat cleanup error:', error);
  }
}));

// Auto-mark expired live classes as completed (runs every 1 minute)
cron.schedule('*/1 * * * *', cronMutex('class_expiry', async () => {
  console.log(`🕐 Class expiry cron fired at ${new Date().toISOString()}`);
  try {
    await autoExpireClasses();
  } catch (error) {
    console.error('❌ Class cleanup error:', error);
  }
}));

// Media admission leases. joinClass reserves a node + recorder slot and renews
// it from the client heartbeat; if the browser dies the lease must expire or the
// room's recorder slot is burned forever. TTL is the only cleanup — plugNmeet
// webhooks are a fast path we cannot depend on.
cron.schedule('*/1 * * * *', cronMutex('media_reservation_reap', async () => {
  try {
    const { reapExpired } = require('./services/mediaAdmission');
    const r = await reapExpired();
    if (r.expired || r.ended) {
      console.log(`🧹 media_reservation_reap: released ${r.expired + r.ended} booking(s)`);
    }
  } catch (error) {
    console.error('media_reservation_reap error:', error.message);
  }
}));

// Recording state reconciliation (runs every 15 minutes).
//
// plugNmeet's webhooks are the fast path, but the event that marks a recording
// `completed` (`recording_transcoding_finished`) carries no file path — the path
// only arrives on the earlier `recording_proceeded`. Webhooks are also dropped
// while the LMS restarts, and plugNmeet de-duplicates by event id, so a single
// lost `recording_proceeded` leaves a permanently invisible "completed"
// recording (the student query filters on `file_path IS NOT NULL`).
//
// This job re-reads plugNmeet's own API for any row that looks unfinished and
// repairs it. See src/services/recordingSyncService.js.
// Examine papers whose students closed the tab without submitting: grade what
// was answered and mark the attempt auto-submitted, otherwise a student who
// loses internet mid-test is left with an immortal in_progress row and is
// blocked from their remaining attempts.
// Weekly academic-risk snapshot + director briefing. Sunday 18:00, before the
// parent digest at 19:00, so both read the same day's picture. The trend
// endpoint only has something to show because this writes it.
cron.schedule('0 18 * * 0', cronMutex('risk_weekly_briefing', async () => {
  try {
    const { runWeeklyBriefing } = require('./services/features/riskTrend');
    const r = await runWeeklyBriefing();
    console.log(`📊 risk briefing: ${r.students} student snapshot(s) across ${r.batches} batch(es); ${r.briefings} briefing(s), ${r.mailed} mail(s) queued`);
  } catch (err) {
    console.error('risk_weekly_briefing error:', err.message);
  }
}));

cron.schedule('*/2 * * * *', cronMutex('assessment_attempt_expiry', async () => {
  try {
    const { expireStaleAttempts, promoteAssessmentWindows } = require('./controllers/assessmentController');
    const windows = await promoteAssessmentWindows();
    if (windows.opened || windows.closed) {
      console.log(`🕐 assessment windows: ${windows.opened} opened, ${windows.closed} closed`);
    }
    await expireStaleAttempts();
  } catch (err) {
    console.error('assessment_attempt_expiry error:', err.message);
  }
}));

// Outbound email: drain the persisted outbox so a restart never loses a queue,
// and never 500 a request because an SMTP hop is slow.
cron.schedule('*/1 * * * *', cronMutex('email_outbox_drain', async () => {
  try {
    const { flushEmailOutbox } = require('./services/emailOutboxWorker');
    await flushEmailOutbox();
  } catch (err) {
    console.error('email_outbox_drain error:', err.message);
  }
}));

// Recording transcription queue. The service said a cron owned this schedule,
// but no cron existed, so every queued transcript sat pending forever. With no
// AI key the job defers cheaply and never charges; with a key it drains two at
// a time under the tenant budget and kill switch.
cron.schedule('*/5 * * * *', cronMutex('ai_transcription_queue', async () => {
  try {
    const { runTranscriptionQueue } = require('./services/aiService');
    const r = await runTranscriptionQueue({ limit: 2 });
    if (r.processed) {
      console.log(`🎙️ transcription queue: ${r.completed} completed, ${r.failed} failed, ${r.deferred} deferred`);
    }
  } catch (err) {
    console.error('ai_transcription_queue error:', err.message);
  }
}));

// The outbox is an append-heavy table; without pruning it grows forever and the
// drain's index scan degrades with it. Sent/suppressed rows have no further
// purpose after the retention window; failed rows are kept for support.
cron.schedule('30 3 * * *', cronMutex('email_outbox_prune', async () => {  try {
    const res = await pool.query(
      `DELETE FROM email_outbox
        WHERE status IN ('sent','suppressed')
          AND created_at < NOW() - interval '180 days'`
    );
    if (res.rowCount) console.log(`🧹 pruned ${res.rowCount} aged email_outbox row(s)`);
  } catch (err) {
    console.error('email_outbox_prune error:', err.message);
  }
}));

// Dead password-reset tokens. Every row is a hash tied to a person's account, so
// keeping spent ones is personal data with no purpose (DPDP data-minimisation).
// Integrity evidence is personal data with a review purpose, not a permanent
// archive. One year is enough for a result dispute/appeal cycle. The minute
// retention is a per-tenant policy decision, not an excuse to keep it forever.
cron.schedule('50 3 * * *', cronMutex('integrity_event_purge', async () => {
  try {
    const res = await pool.query(
      `DELETE FROM assessment_integrity_events
        WHERE created_at < NOW() - INTERVAL '365 days'`
    );
    if (res.rowCount) console.log(`🧹 pruned ${res.rowCount} aged integrity event(s)`);
  } catch (err) {
    console.error('integrity_event_purge error:', err.message);
  }
}));

cron.schedule('40 3 * * *', cronMutex('password_reset_purge', async () => {
  try {
    const { purgeExpiredResetTokens } = require('./controllers/authController');
    const n = await purgeExpiredResetTokens();
    if (n) console.log(`🧹 pruned ${n} expired password-reset token(s)`);
  } catch (err) {
    console.error('password_reset_purge error:', err.message);
  }
}));

// ── Lifecycle work that had code but no schedule ─────────────────────────────
// Each of these three had a template or a service function, tests, and a route
// an operator could press — and nothing ever ran them. That gap is how "built"
// quietly differs from "the customer sees it".

// Post-demo feedback ask: the highest-signal moment in the institute's own
// admissions funnel. Runs half-hourly so a demo that ended at any hour is asked
// about at roughly the same distance from the class.
cron.schedule('*/30 * * * *', cronMutex('demo_feedback_ask', async () => {
  try {
    const { sendPendingFeedbackRequests } = require('./controllers/demoRequestController');
    const r = await sendPendingFeedbackRequests();
    if (r.asked) console.log(`📣 demo feedback requested from ${r.asked} lead(s)`);
  } catch (err) {
    console.error('demo_feedback_ask error:', err.message);
  }
}));

// An attendance code that expired but is still marked open invites late marks,
// which is exactly what a geo-fence exists to prevent.
cron.schedule('*/2 * * * *', cronMutex('attendance_qr_sweep', async () => {
  try {
    const { expireStaleSessions } = require('./services/features/attendanceQr');
    const r = await expireStaleSessions();
    if (r?.expired) console.log(`🧹 attendance_qr_sweep: closed ${r.expired} expired code(s)`);
  } catch (err) {
    console.error('attendance_qr_sweep error:', err.message);
  }
}));

// Sunday 19:00 — the one hour a parent will actually read a weekly school
// digest. The outbox drain then sends within a minute of queueing.
cron.schedule('0 19 * * 0', cronMutex('parent_digest_weekly', async () => {
  try {
    const { runWeeklyDigestFleet } = require('./services/features/parentDigest');
    const t = await runWeeklyDigestFleet();
    console.log(`📬 parent_digest_weekly: ${t.students} student(s) considered, ${t.queued} mail queued, ${t.whatsapp} whatsapp, ${t.failed} failed`);
  } catch (err) {
    console.error('parent_digest_weekly error:', err.message);
  }
}));

cron.schedule('*/15 * * * *', cronMutex('recording_state_sync', async () => {
  try {
    const { reconcileAll } = require('./services/recordingSyncService');
    await reconcileAll({ limit: 50 });
  } catch (error) {
    console.error('❌ Recording reconciliation error:', error);
  }
}));

// NOTE: the former "mediasoup_orphan_sweep" cron closed SFU routers left with no
// peers. plugNmeet reaps its own rooms (room_default_settings.empty_timeout).

// ── Background cache warmer: REMOVED ─────────────────────────────────────────
// It used to re-implement a trimmed version of getAllBatches' query and write it
// to the key that endpoint reads (`batches:all`). Two bugs came from that:
//   1. the warmed rows carried UNMASKED teacher emails, while the endpoint
//      masks them for sub_admin/channel_partner — so a cold-start cache hit
//      leaked contacts the DB path would have hidden;
//   2. the column list differed from the endpoint's payload, so the first
//      request after boot returned a different shape than every later one;
//   3. with tenancy it was also cross-tenant, since one key served all
//      institutes (controller keys are now namespaced `t<id>:batches:all`).
// The endpoint already caches its own correct payload for 60s, so the warm hit
// only saved a single first query — not worth a duplicated, divergent read path.
// ── strict_recordings_retention: DELETED, on purpose ─────────────────────────
// This cron ran every 30 minutes and unconditionally deleted (a) every recording
// older than 48 hours and (b) everything except the newest 2 per batch, across
// ALL tenants, with no plan check and no archival check. It silently overrode
// the real policy:
//   * tenants.replay_retention_days defaults to 30 and is what the price book
//     sells — the blunt 48 h rule destroyed a paid institute's replay vault two
//     days after each class;
//   * "newest 2 per batch" threw away the whole term's recordings, which is the
//     thing a parent asks for;
//   * it deleted local files whose `s3_synced` was still false, so with backups
//     unscheduled the copy on disk was the ONLY copy.
// Recording deletion now lives in exactly one place:
// recordingController.runRecordingCleanup(), which iterates active tenants,
// honours each tenant's retention, clamps only under a >=90% disk emergency, and
// stamps class_recordings.expires_at so the promise is recorded per recording.
// Only the file-level fragment sweep below survives.

// Orphan recorder fragments. plugNmeet writes .sdp/.tmp pieces while a class
// records and a crash mid-session leaves them behind forever. File-only sweep —
// it never touches a recording row, so it cannot delete anything a student can
// still watch.
cron.schedule('*/30 * * * *', cronMutex('recorder_orphan_sweep', async () => {
  try {
    const RECORDINGS_DIR = process.env.RECORDING_OUTPUT_DIR || path.join(__dirname, '../../class-recordings');
    if (!fs.existsSync(RECORDINGS_DIR)) return;

    const now = Date.now();
    let removed = 0;
    for (const file of fs.readdirSync(RECORDINGS_DIR)) {
      if (!file.endsWith('.sdp') && !file.endsWith('.tmp')) continue;
      const filePath = path.join(RECORDINGS_DIR, file);
      let stats;
      try {
        stats = fs.statSync(filePath);
      } catch {
        continue; // vanished between readdir and stat
      }
      if (now - stats.mtimeMs > 3600000) {
        try {
          fs.unlinkSync(filePath);
          removed++;
        } catch (err) {
          console.warn(`recorder_orphan_sweep: could not remove ${file}:`, err.message);
        }
      }
    }
    if (removed) console.log(`🧹 recorder_orphan_sweep: removed ${removed} stale fragment(s)`);
  } catch (error) {
    console.error('recorder_orphan_sweep error:', error.message);
  }
}));

// Auto-deactivate batches where all classes are completed + 7-day grace period (runs daily at 1am)
cron.schedule('0 1 * * *', cronMutex('batch_auto_deactivation', async () => {
  try {
    // Find regular (non-demo) batches where:
    // 1. All scheduled/live classes are done (none remaining)
    // 2. The last completed class was more than 7 days ago
    // 3. Batch is still active
    const result = await pool.query(`
      UPDATE batches
      SET is_active = false,
          auto_deactivated_at = NOW(),
          deactivation_reason = 'all_classes_completed',
          updated_at = NOW()
      WHERE is_active = true
        AND is_demo_batch = false
        AND id IN (
          SELECT b.id FROM batches b
          WHERE b.is_active = true
            AND b.is_demo_batch = false
            -- No scheduled or live classes remain
            AND NOT EXISTS (
              SELECT 1 FROM live_classes lc
              WHERE lc.batch_id = b.id
                AND lc.status IN ('scheduled', 'live')
            )
            -- Has at least one completed class (batch actually ran)
            AND EXISTS (
              SELECT 1 FROM live_classes lc
              WHERE lc.batch_id = b.id AND lc.status = 'completed'
            )
            -- Last completed class was more than 7 days ago (grace period)
            AND (
              SELECT MAX(lc.scheduled_at) FROM live_classes lc
              WHERE lc.batch_id = b.id AND lc.status = 'completed'
            ) < NOW() - INTERVAL '7 days'
            -- All students have used up their units OR batch has no active students
            AND NOT EXISTS (
              SELECT 1 FROM batch_students bs
              WHERE bs.batch_id = b.id
                AND bs.status = 'active'
                AND bs.remaining_units > 0
            )
        )
      RETURNING id, name`
    );

    if (result.rows.length > 0) {
      console.log(`🔒 Auto-deactivated ${result.rows.length} completed batch(es): ${result.rows.map(r => r.name).join(', ')}`);
      // Cancel any remaining scheduled classes for these batches (safety cleanup)
      const batchIds = result.rows.map(r => r.id);
      await pool.query(
        `UPDATE live_classes SET status = 'cancelled'
         WHERE batch_id = ANY($1) AND status IN ('scheduled', 'live')`,
        [batchIds]
      );
    }
  } catch (error) {
    console.error('❌ Auto batch deactivation error:', error);
  }
}));

// Keep only last 20 classes per batch — prune older class history (runs daily at 4am)
cron.schedule('0 4 * * *', cronMutex('class_history_pruning', async () => {
  try {
    console.log('🧹 Running class history limit cleanup (max 20 per batch)...');

    // Get all batches that have more than 20 completed/cancelled classes
    const batchesRes = await pool.query(`
      SELECT batch_id, COUNT(*) as class_count
      FROM live_classes
      WHERE status IN ('completed', 'cancelled')
      GROUP BY batch_id
      HAVING COUNT(*) > 20
    `);

    let totalDeleted = 0;

    for (const batch of batchesRes.rows) {
      // Delete classes beyond the 20 most recent (by scheduled_at)
      const deleteRes = await pool.query(`
        WITH ranked AS (
          SELECT id,
                 ROW_NUMBER() OVER (ORDER BY scheduled_at DESC) as rn
          FROM live_classes
          WHERE batch_id = $1
            AND status IN ('completed', 'cancelled')
        )
        DELETE FROM live_classes
        WHERE id IN (SELECT id FROM ranked WHERE rn > 20)
          -- Only prune classes that are genuinely disposable.
          --
          -- This DELETE used to fail on EVERY real batch: the
          -- class_unit_consumption.live_class_id foreign key has no ON DELETE
          -- clause, so as soon as one of the 21st+ classes had a student in it
          -- the whole statement aborted with 23503 and NOTHING was pruned (the
          -- table grew without bound and the cron logged an error every night).
          --
          -- And if it HAD succeeded it would have been worse: class_participants,
          -- class_recordings, assessment attempts, AI transcripts and feature-pack
          -- rows all cascade on live_classes, so one housekeeping statement would
          -- have silently destroyed attendance evidence, replays students still
          -- need, and exam attempts.
          --
          -- So the prune is now restricted to classes with no evidence attached
          -- — scheduled-and-cancelled history, which is what the rule was for.
          AND NOT EXISTS (SELECT 1 FROM class_unit_consumption cuc WHERE cuc.live_class_id = live_classes.id)
          AND NOT EXISTS (SELECT 1 FROM class_participants cp WHERE cp.class_id = live_classes.id)
          AND NOT EXISTS (SELECT 1 FROM class_recordings cr WHERE cr.class_id = live_classes.id)
        RETURNING id
      `, [batch.batch_id]);

      totalDeleted += deleteRes.rows.length;
    }

    if (totalDeleted > 0) {
      console.log(`✅ Class history cleanup: deleted ${totalDeleted} old class record(s) across ${batchesRes.rows.length} batch(es)`);
    } else {
      console.log('✅ Class history cleanup: no batches exceed 20 completed classes');
    }
  } catch (error) {
    console.error('❌ Class history cleanup error:', error);
  }
}));

// ============================================================
// AUTOMATED ENTERPRISE TRIGGERS (WhatsApp Alerts & S3 Archival)
// ============================================================
const {
  checkAndDispatchAbsenceAlerts,
  checkAndDispatchFeeReminders,
  checkAndDispatchAssignmentReminders,
  runOffPeakS3ArchivalQueue,
  runNightlyMetering
} = require('./services/automatedTriggerCron');

// 1. Live class absence alert check (runs every 5 mins)
cron.schedule('*/5 * * * *', cronMutex('whatsapp_absence_alerts', checkAndDispatchAbsenceAlerts));

// 2. Fee installment due reminders (runs daily at 9:00 AM)
cron.schedule('0 9 * * *', cronMutex('whatsapp_fee_reminders', checkAndDispatchFeeReminders));

// 2b. Assignment due-window reminders (in-app + email, once per student).
cron.schedule('*/30 * * * *', cronMutex('assignment_due_reminders', checkAndDispatchAssignmentReminders));

// 3. Off-peak night recording S3 archival (runs nightly at 23:00 / 11:00 PM)
cron.schedule('0 23 * * *', cronMutex('offpeak_s3_archival', runOffPeakS3ArchivalQueue));

// 4. Nightly usage metering + recording retention sweep (F-06). It was
// implemented and exported but never scheduled, so an install with no
// external scheduler never booked usage or purged expired recordings.
cron.schedule('15 0 * * *', cronMutex('nightly_metering', async () => {
  const summary = await runNightlyMetering();
  console.log(`[CRON] nightly metering: ${JSON.stringify(summary)}`);
}));

// ── Platform roadmap workers (feat/platform-roadmap-all integration) ─────────
// Same cronMutex idiom as above: boot-gated (appReady) + overlap-guarded.
// Requires are lazy inside each tick so a slice load failure degrades to one
// error line instead of crashing boot.

// 4. Subscription dunning: past-due retries + halted transitions (hourly).
cron.schedule('0 * * * *', cronMutex('subs_dunning', async () => {
  const { runDunning } = require('./services/subscriptionService');
  const r = await runDunning(pool);
  console.log(`💳 [CRON] dunning: ${JSON.stringify(r)}`);
}));

// 5. EMI reminders: due-soon + overdue instalment nags (daily 09:00 UTC).
cron.schedule('0 9 * * *', cronMutex('emi_reminders', async () => {
  const { runEmiReminders } = require('./routes/emi');
  const r = await runEmiReminders(pool);
  console.log(`🧾 [CRON] emi reminders: ${JSON.stringify(r)}`);
}));

// 6. Comms automation worker: bounded queue drain (every minute).
cron.schedule('* * * * *', cronMutex('comms_worker', async () => {
  const { runCommsWorker } = require('./services/commsEngine');
  await runCommsWorker(pool);
}));

// 7. CRM follow-up nudges: stale-lead reminders (every 30 min).
cron.schedule('*/30 * * * *', cronMutex('crm_followup_nudges', async () => {
  const { runFollowupNudges } = require('./services/crmService');
  const r = await runFollowupNudges(pool);
  console.log(`📞 [CRON] followup nudges: ${JSON.stringify(r)}`);
}));

// 8. Analytics snapshots: nightly rollup (daily 00:05 UTC).
cron.schedule('5 0 * * *', cronMutex('analytics_snapshots', async () => {
  const { rollupSnapshots } = require('./services/analyticsService');
  const r = await rollupSnapshots(pool);
  console.log(`📊 [CRON] snapshots: ${JSON.stringify(r)}`);
}));

server.listen(PORT, async () => {
  // Migrations already ran before crons started (see runMigrations above).
  // No SFU worker pool to boot: plugNmeet runs out-of-process in Docker.

  // Warn (don't crash) if the plugNmeet server is unreachable, so the rest of
  // the LMS stays usable and the failure is diagnosable from the boot log.
  try {
    const provider = require('./services/meetingProvider').getProvider();
    const active = await provider.isRoomActive('__healthcheck__');
    console.log(active
      ? '✅ plugNmeet reachable'
      : '⚠️  plugNmeet answered but reported the probe room inactive (expected)');
  } catch (err) {
    console.error('❌ plugNmeet unreachable at PLUGNMEET_SERVER_URL:', err.message);
    console.error('   Live classrooms will fail to start. Check the plugNmeet docker stack.');
  }


  console.log(`
╔═══════════════════════════════════════════════════════╗
║                                                       ║
║   🚀 Language LMS API Server                         ║
║                                                       ║
║   Server running on: http://localhost:${PORT}        ║
║   Environment: ${process.env.NODE_ENV}                          ║
║                                                       ║
║   📚 API Endpoints:                                   ║
║   - POST /api/auth/register                          ║
║   - POST /api/auth/login                             ║
║   - GET  /api/courses                                ║
║   - GET  /api/assignments/my-assignments             ║
║   - GET  /api/live-classes/my-classes                ║
║                                                       ║
║   ✅ Database: Connected                              ║
║   ✅ Socket.IO: Ready                                 ║
║                                                       ║
╚═══════════════════════════════════════════════════════╝
  `);
});

module.exports = { app, io };
