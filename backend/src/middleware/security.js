/**
 * security.js — HTTP hardening for the API.
 *
 * Rate limits are deliberately targeted rather than global: a coaching
 * institute puts 50-200 students behind ONE office IP, so a tight per-IP
 * ceiling would lock out a whole branch during a live class. Only endpoints
 * that are genuinely anonymous or that abuse matters get strict limits.
 *
 * CSP is BUILT here but OFF by default (see buildCspDirectives below): one
 * classroom page frozen by a wrong directive is worse than an un-hardened
 * header, and the app has five third-party origins in the render path.
 */

'use strict';

const crypto = require('crypto');
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');

// ioredis is OPTIONAL: the limiters below use Redis when REDIS_URL is set and
// the module resolves, and fall back to the process-memory store otherwise.
// The try/catch keeps `npm test` and single-process dev boxes working with no
// Redis installed; production must set REDIS_URL (see getSharedStore).
let RedisClient = null;
try {
  // eslint-disable-next-line global-require
  RedisClient = require('ioredis');
} catch (_) {
  RedisClient = null;
}

/**
 * The app's own origins, derived from the same env the app uses to reach them.
 * Empty/invalid values are dropped rather than guessed at, so a dev box with no
 * BACKEND_URL set gets a policy that is correct for what is actually configured.
 */
function originOf(value) {
  try {
    const raw = String(value || '').trim();
    if (!raw) return null;
    const url = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
    return `${url.protocol}//${url.host}`;
  } catch (_) {
    return null;
  }
}

function wsOriginOf(httpOrigin) {
  if (!httpOrigin) return null;
  const url = new URL(httpOrigin);
  return url.protocol === 'https:' ? `wss://${url.host}` : `ws://${url.host}`;
}

/**
 * Build the directive set from what the frontend REALLY loads. Enumerated from
 * frontend/index.html, the built bundle in frontend/dist, frontend/src, and the
 * integration docs:
 *
 *   script-src    the Vite bundle is same-origin (/assets/index-*.js); the only
 *                 third-party script is the Razorpay checkout loader injected by
 *                 frontend/src/hooks/useRazorpay.js (CHECKOUT_SRC).
 *   style-src     fonts.googleapis.com stylesheet (index.html <link>), the built
 *                 Tailwind CSS (same origin), plus inline <style> in
 *                 index.html, React `style={{…}}` attributes across 18 files, and
 *                 StudentIDCardModal.jsx's injected <style>. 'unsafe-inline' is
 *                 unavoidable for styles without a per-tag nonce everywhere.
 *   font-src      fonts.gstatic.com (the actual woff2 host) + data: for the
 *                 base64 font fallbacks Tailwind/inline CSS can emit.
 *   img-src       same origin, the signed /uploads + /class-recordings responses,
 *                 data: (imageCompressor.js reads a FileReader data: URL into
 *                 img.src), blob: (canvas/URL.createObjectURL previews), and
 *                 api.qrserver.com (the QR image in the Razorpay/UPI flow).
 *   media-src     same origin for streamed recordings; blob: for the in-app
 *                 player; plus the recording CDN/S3 base when configured.
 *   connect-src   the API origin (VITE_API_URL) and its ws:/wss: twin for
 *                 Socket.IO (backendOrigin in useClassEvents.js), plus
 *                 api.razorpay.com for the checkout POSTs.
 *   frame-src     the plugNmeet classroom iframe (AcadynexMeetingRoom.jsx) — same
 *                 origin when nginx serves /meet/, otherwise PLUGNMEET_PUBLIC_URL
 *                 — and api.razorpay.com, which hosts the checkout iframe.
 *   worker-src    'self' + blob: (Vite/SheetJS can spawn blob workers).
 *
 * Everything else is closed by default-src, and object-src/base-uri are pinned.
 * frame-ancestors 'self' keeps the classroom embeddable by the institute's own
 * portal while refusing clickjacking from anywhere else.
 *
 * @returns {Record<string, string[] | null>} helmet-style directive map
 */
function buildCspDirectives() {
  const apiOrigin = originOf(process.env.BACKEND_URL)
    || originOf((process.env.VITE_API_URL || '').replace(/\/api\/?$/, ''));
  const frontendOrigin = originOf(process.env.FRONTEND_URL);
  const meetOrigin = originOf(process.env.PLUGNMEET_PUBLIC_URL || process.env.PLUGNMEET_CLIENT_URL);
  const cdnOrigin = originOf(process.env.RECORDING_CDN_URL || process.env.OBJECT_STORAGE_PUBLIC_URL);
  const qrOrigin = originOf(process.env.QR_IMAGE_BASE_URL) || 'https://api.qrserver.com';

  const selfOrigins = [...new Set([apiOrigin, frontendOrigin].filter(Boolean))];
  const socketOrigins = selfOrigins.map(wsOriginOf).filter(Boolean);

  // The theme bootstrap is loaded from /theme-init.js, not inline: enforcing
  // CSP then needs no hash list (which went stale on every build) and no
  // 'unsafe-inline'. Cloudflare's beacon is injected at the edge.
  const scriptSrc = new Set([
    "'self'",
    'https://checkout.razorpay.com',
    'https://static.cloudflareinsights.com',
  ]);
  const styleSrc = new Set(["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com']);
  const fontSrc = new Set(["'self'", 'https://fonts.gstatic.com', 'data:']);
  const imgSrc = new Set(["'self'", 'data:', 'blob:', qrOrigin, ...selfOrigins]);
  const mediaSrc = new Set(["'self'", 'blob:', ...selfOrigins, ...(cdnOrigin ? [cdnOrigin] : [])]);
  const connectSrc = new Set([
    "'self'",
    'https://api.razorpay.com',
    'https://cloudflareinsights.com',
    ...selfOrigins,
    ...socketOrigins,
  ]);
  const frameSrc = new Set(["'self'", 'https://api.razorpay.com', ...(meetOrigin ? [meetOrigin] : [])]);

  // A cross-origin frontend needs the API in script-src/img-src explicitly;
  // same-origin deployments must NOT get a redundant wildcard.
  if (frontendOrigin && apiOrigin && frontendOrigin !== apiOrigin) {
    imgSrc.add(apiOrigin);
  }

  const directives = {
    defaultSrc: ["'self'"],
    scriptSrc: [...scriptSrc],
    styleSrc: [...styleSrc],
    fontSrc: [...fontSrc],
    imgSrc: [...imgSrc],
    mediaSrc: [...mediaSrc],
    connectSrc: [...connectSrc],
    frameSrc: [...frameSrc],
    objectSrc: ["'none'"],
    baseUri: ["'self'"],
    frameAncestors: ["'self'"],
    formAction: ["'self'"],
  };

  // Dev hosts are plain http:// and plugNmeet's local client is http://localhost:7880/.
  // Upgrading in dev would rewrite that to https:// and blank the classroom, so
  // the directive is only added when the deployment itself is HTTPS.
  if (String(process.env.NODE_ENV).toLowerCase() === 'production') {
    directives.upgradeInsecureRequests = null;
  }

  if (process.env.CSP_REPORT_URI) {
    directives.reportUri = [String(process.env.CSP_REPORT_URI)];
  }

  return directives;
}

/** CSP stays OFF unless the operator explicitly turns it on — except in
 *  production, where it defaults to REPORT-ONLY so violations are visible
 *  without blocking the classroom. CSP_ENABLED=false opts out entirely;
 *  CSP_REPORT_ONLY=false switches the production default to enforcing after
 *  the browser pass (live class, payment, H5P) is clean. */
function cspEnabled() {
  const raw = String(process.env.CSP_ENABLED ?? '').toLowerCase();
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return String(process.env.NODE_ENV).toLowerCase() === 'production';
}

function cspReportOnly() {
  const raw = String(process.env.CSP_REPORT_ONLY ?? '').toLowerCase();
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  // Default: ENFORCE. A report-only production default was SEC-003/F-45.
  // CSP_REPORT_ONLY=true is an explicit, temporary escape hatch for incident
  // triage only; it must never be the default again.
  return false;
}

/**
 * The helmet option for the current environment: `false` keeps today's behaviour
 * exactly (no CSP header at all), otherwise the directive set above.
 */
function cspOption() {
  if (!cspEnabled()) return false;
  return {
    useDefaults: false,
    directives: buildCspDirectives(),
    reportOnly: cspReportOnly(),
  };
}

/** The header value itself, for logging and for the browser test. */
function cspHeaderValue() {
  const directives = buildCspDirectives();
  return Object.entries(directives)
    .map(([name, values]) => {
      const key = name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
      // Sources inside one directive are space-separated; directives are
      // semicolon-separated. Joining sources with '; ' emits directives whose
      // names are source expressions, which browsers ignore.
      return values === null ? key : `${key} ${values.join(' ')}`;
    })
    .join('; ');
}

/**
 * Content-Security-Policy-Report-Only variant: emits violations without blocking
 * anything. This is what one browser test should be run with.
 */
function cspReportOnlyOption() {
  return { useDefaults: false, directives: buildCspDirectives(), reportOnly: true };
}

// Behind nginx, req.ip is otherwise the proxy address. Hop count is configurable
// because the chain differs per deployment: direct nginx = 1, Cloudflare in
// front of nginx = 2. With Cloudflare in front and hops=1, req.ip is the
// Cloudflare edge address and every client behind one edge shares an IP key,
// so per-IP limiters false-positive across unrelated institutes.
// TRUST_PROXY_HOPS must equal the REAL hop count: trusting more hops than
// exist lets a direct-to-origin client spoof X-Forwarded-For and rotate keys,
// which is why origin restriction (Cloudflare-only 80/443) is a prerequisite.
function configureTrustProxy(app) {
  const hops = Number(process.env.TRUST_PROXY_HOPS || '1');
  app.set('trust proxy', Number.isFinite(hops) && hops >= 0 ? Math.min(Math.floor(hops), 5) : 1);
}

function applySecurity(app) {
  // CSP is enforcing by default (see cspReportOnly above). It spends one
  // production window first as report-only via CSP_REPORT_ONLY=true if a
  // deployment needs to stage the rollout; violations then log without
  // freezing the classroom.
  // Camera/mic/display-capture are classroom features: the plugNmeet iframe is
  // same-origin behind nginx (/meet/), or PLUGNMEET_PUBLIC_URL when split, so
  // the allowlist is exactly those two origins and nothing else.
  const meetOrigin = originOf(process.env.PLUGNMEET_PUBLIC_URL || process.env.PLUGNMEET_CLIENT_URL);
  const mediaAllow = meetOrigin ? ["'self'", meetOrigin] : ["'self'"];
  app.use(
    helmet({
      contentSecurityPolicy: cspOption(),
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      permissionsPolicy: {
        camera: mediaAllow,
        microphone: mediaAllow,
        displayCapture: mediaAllow,
        fullscreen: ["'self'"],
      },
    })
  );

  // Materials, receipts and JSON responses compress well; the video streams
  // below are excluded by filter so we never buffer an MP4.
  //
  // `compression` exports its default filter as `compression.filter` — there is no
  // `defaultFilter`. Calling the invented name threw a TypeError inside the
  // middleware, which every request inherited: the API answered 500 to everything,
  // including /api/health, while the process itself looked healthy.
  app.use(
    compression({
      filter: (req, res) => {
        if (req.path.startsWith('/class-recordings/')) return false;
        if (res.getHeader('Content-Encoding')) return false;
        return compression.filter(req, res);
      },
    })
  );
}

const limiterOptions = {
  standardHeaders: true,
  legacyHeaders: false,
  // Never 429 our own health checks.
  skip: (req) => req.path === '/api/health',
};

// ── Client identity for rate-limit keys ──────────────────────────────────────
// A coaching institute puts 50-200 students behind ONE office IP, so a tight
// per-IP ceiling locks out a whole branch during a live class. Keys below are
// account/tenant/device/room scoped first, with a coarse per-IP backstop only.
// Email addresses never appear in keys or logs: they are SHA-256 hashed.

// IPv6 → /64 (first 4 hextets of the expanded form) so one attacker cannot
// sidestep a limit by rotating through addresses in the same allocation.
// IPv4 passes through unchanged.
function normalizeIpForLimit(raw) {
  let ip = String(raw || '').trim().toLowerCase();
  if (!ip) return 'unknown';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  if (!ip.includes(':')) return ip;
  const halves = ip.split('::');
  let groups;
  if (halves.length === 1) {
    groups = ip.split(':');
  } else if (halves.length === 2) {
    const head = halves[0] ? halves[0].split(':') : [];
    const tail = halves[1] ? halves[1].split(':') : [];
    const missing = 8 - head.length - tail.length;
    groups = [...head, ...Array(Math.max(missing, 0)).fill('0'), ...tail];
  } else {
    return `v6:${sha256Hex(ip).slice(0, 16)}`;
  }
  if (groups.length !== 8) return `v6:${sha256Hex(ip).slice(0, 16)}`;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=[0-9a-f])/, '') || '0').join(':')}::/64`;
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

// The client IP as the LIMITERS see it. Cloudflare sets CF-Connecting-IP to the
// real client; nginx passes it through (see nginx/*.conf proxy_set_header).
// This is only unspoofable while the origin accepts 80/443 from Cloudflare
// alone — direct-to-origin access with a forged header bypasses IP-keyed
// limits, which is why origin restriction is a hardening prerequisite.
function getRateLimitIp(req) {
  if (String(process.env.TRUST_CF_CONNECTING_IP || 'true').toLowerCase() !== 'false') {
    const cf = String(req.headers['cf-connecting-ip'] || '').trim();
    if (cf) return normalizeIpForLimit(cf.split(',')[0]);
    const trusted = String(req.headers['x-client-ip'] || '').trim();
    if (trusted) return normalizeIpForLimit(trusted.split(',')[0]);
  }
  return normalizeIpForLimit(req.ip);
}

function tenantOfReq(req) {
  const t = Number(req.user && req.user.tenant_id);
  return Number.isFinite(t) && t > 0 ? t : 0;
}

function bearerTokenHash(req) {
  const h = String(req.headers.authorization || '');
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (!m) return null;
  return sha256Hex(m[1].trim()).slice(0, 24);
}

// Authenticated user when auth already ran (route-level), else the bearer token
// hash (global limiters run BEFORE auth), else the network backstop key.
function accountKey(req, prefix) {
  if (req.user && Number.isFinite(Number(req.user.id))) {
    return `${prefix}:t${tenantOfReq(req)}:u${req.user.id}`;
  }
  const tok = bearerTokenHash(req);
  if (tok) return `${prefix}:tok:${tok}`;
  return `${prefix}:ip:${getRateLimitIp(req)}`;
}

function emailHashKey(req, prefix) {
  const email = String((req.body && req.body.email) || req.query.email || '').trim().toLowerCase();
  if (email && email.includes('@')) return `${prefix}:email:${sha256Hex(email)}`;
  return `${prefix}:ip:${getRateLimitIp(req)}`;
}

function whoKey(req) {
  if (req.user && Number.isFinite(Number(req.user.id))) return `t${tenantOfReq(req)}:u${req.user.id}`;
  const tok = bearerTokenHash(req);
  if (tok) return `tok:${tok}`;
  return `ip:${getRateLimitIp(req)}`;
}

function deviceKey(req, prefix) {
  const device = String(
    (req.body && (req.body.deviceId || req.body.device_id)) || req.headers['x-device-id'] || req.query.deviceId || ''
  ).trim().slice(0, 128);
  if (device) return `${prefix}:${whoKey(req)}:d:${sha256Hex(device).slice(0, 24)}`;
  return `${prefix}:${whoKey(req)}`;
}

function roomKey(req, prefix) {
  const room = String(
    (req.params && (req.params.batchKey || req.params.batchId || req.params.roomId))
    || ((req.body && (req.body.batchKey || req.body.batchId || req.body.roomId)) || '')
  ).trim().slice(0, 128);
  return room ? `${prefix}:${whoKey(req)}:r:${room}` : `${prefix}:${whoKey(req)}`;
}

function classKey(req, prefix) {
  const id = String((req.params && req.params.id) || (req.body && (req.body.classId || req.body.class_id)) || '').trim();
  return /^\d+$/.test(id) ? `${prefix}:${whoKey(req)}:c:${id}` : `${prefix}:${whoKey(req)}`;
}

function attemptKey(req, prefix) {
  const id = String(
    (req.params && (req.params.attemptId || req.params.id)) || (req.body && (req.body.attemptId || req.body.attempt_id)) || ''
  ).trim();
  return /^\d+$/.test(id) ? `${prefix}:${whoKey(req)}:a:${id}` : `${prefix}:${whoKey(req)}`;
}

// ── Limit-hit metrics + 429 handler ──────────────────────────────────────────
const rateLimitCounters = new Map(); // limiter name -> hits since boot

function rateLimitMetrics() {
  return Object.fromEntries(rateLimitCounters);
}

function limitHandler(limiterName) {
  return (req, res, _next, options) => {
    rateLimitCounters.set(limiterName, (rateLimitCounters.get(limiterName) || 0) + 1);
    let resetMs = 60000;
    try {
      const rt = req.rateLimit && req.rateLimit.resetTime;
      const t = rt instanceof Date ? rt.getTime() : Number(rt);
      if (Number.isFinite(t)) resetMs = Math.max(t - Date.now(), 0);
    } catch (_) { /* default window */ }
    const retryAfter = Math.max(1, Math.ceil(resetMs / 1000));
    res.set('Retry-After', String(retryAfter));
    const key = String((req.rateLimit && req.rateLimit.key) || '');
    console.warn(`[RATE-LIMIT] ${limiterName} exceeded key=${key.slice(0, 16)}… ip=${getRateLimitIp(req)} path=${req.method} ${req.path}`);
    const msg = options && options.message;
    const status = (options && options.statusCode) || 429;
    if (msg && typeof msg === 'object') {
      return res.status(status).json({ ...msg, code: 'RATE_LIMITED', retryAfterSec: retryAfter });
    }
    return res.status(status).json({
      error: String(msg || 'Request rate exceeded. Please slow down.'),
      code: 'RATE_LIMITED',
      retryAfterSec: retryAfter,
    });
  };
}

// ── Shared store: Redis when configured, memory otherwise ────────────────────
// The default MemoryStore is per-process: a second backend instance doubles
// every limit and a restart wipes them. Production sets REDIS_URL (the
// redis-lms service in docker-compose.yml) so all instances share counters.
// The store degrades to memory per-operation if Redis errors, so a Redis
// outage throttles unfairly instead of 500ing the API.
let sharedRedis = null;
let redisWarned = false;

function getRedis() {
  if (sharedRedis || !process.env.REDIS_URL || !RedisClient) return sharedRedis;
  try {
    sharedRedis = new RedisClient(process.env.REDIS_URL, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      enableReadyCheck: true,
    });
    sharedRedis.on('error', (err) => {
      if (!redisWarned) {
        redisWarned = true;
        console.warn(`[RATE-LIMIT] Redis unavailable, using memory fallback: ${err.message}`);
      }
    });
  } catch (err) {
    if (!redisWarned) {
      redisWarned = true;
      console.warn(`[RATE-LIMIT] Redis init failed, using memory store: ${err.message}`);
    }
    sharedRedis = null;
  }
  return sharedRedis;
}

const INCREMENT_LUA = `
local c = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if c == 1 or ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[1]))
  ttl = tonumber(ARGV[1])
end
return { c, ttl }
`;

async function closeRedis() {
  if (!sharedRedis) return;
  const r = sharedRedis;
  sharedRedis = null;
  try { await r.quit(); } catch (_) { try { r.disconnect(); } catch (__) {} }
}

class RedisFixedWindowStore {
  constructor(prefix) {
    this.prefix = `rl:${prefix}:`;
    this.windowMs = 60000;
    this.memory = new Map(); // key -> { count, resetTime }
  }

  init(options) {
    if (options && Number.isFinite(Number(options.windowMs))) this.windowMs = Number(options.windowMs);
  }

  fullKey(key) {
    return this.prefix + key;
  }

  memIncrement(key) {
    const now = Date.now();
    let entry = this.memory.get(key);
    if (!entry || now >= entry.resetTime.getTime()) {
      entry = { count: 0, resetTime: new Date(now + this.windowMs) };
      if (this.memory.size > 20000) this.memory.clear();
      this.memory.set(key, entry);
    }
    entry.count += 1;
    return { totalHits: entry.count, resetTime: entry.resetTime };
  }

  async get(key) {
    const redis = getRedis();
    if (!redis) return this.memory.get(key);
    try {
      const count = await redis.get(this.fullKey(key));
      if (count === null) return undefined;
      const ttl = await redis.pttl(this.fullKey(key));
      return {
        totalHits: Number(count),
        resetTime: new Date(Date.now() + (ttl > 0 ? ttl : this.windowMs)),
      };
    } catch (_) {
      return this.memory.get(key);
    }
  }

  async increment(key) {
    const redis = getRedis();
    if (!redis) return this.memIncrement(key);
    try {
      const full = this.fullKey(key);
      let count, ttl;
      if (typeof redis.eval === 'function') {
        const res = await redis.eval(INCREMENT_LUA, 1, full, this.windowMs);
        count = Number(Array.isArray(res) ? res[0] : res);
        ttl = Number(Array.isArray(res) ? res[1] : this.windowMs);
      } else {
        count = await redis.incr(full);
        if (count === 1) await redis.pexpire(full, this.windowMs);
        ttl = await redis.pttl(full);
      }
      return {
        totalHits: count,
        resetTime: new Date(Date.now() + (ttl > 0 ? ttl : this.windowMs)),
      };
    } catch (_) {
      return this.memIncrement(key);
    }
  }

  async decrement(key) {
    const redis = getRedis();
    if (!redis) {
      const entry = this.memory.get(key);
      if (entry && entry.count > 0) entry.count -= 1;
      return;
    }
    try {
      await redis.decr(this.fullKey(key));
    } catch (_) { /* best effort */ }
  }

  async resetKey(key) {
    this.memory.delete(key);
    const redis = getRedis();
    if (!redis) return;
    try {
      await redis.del(this.fullKey(key));
    } catch (_) { /* best effort */ }
  }

  async resetAll() {
    this.memory.clear();
  }
}

let storeWarned = false;

function getSharedStore(name) {
  if (!process.env.REDIS_URL || !RedisClient) {
    if (!storeWarned) {
      storeWarned = true;
      console.warn('[RATE-LIMIT] REDIS_URL unset or ioredis missing: using per-process memory store (single-instance only)');
    }
    return undefined;
  }
  return new RedisFixedWindowStore(name);
}

function makeLimiter({ name, windowMs, limit, keyGenerator, skip, message }) {
  const userSkip = skip;
  return rateLimit({
    ...limiterOptions,
    windowMs,
    limit,
    keyGenerator,
    // skipPrivileged runs on every limiter: service-key holders (load tests,
    // internal jobs) and authed admins bypass counting. Admins only skip on
    // route-level limiters mounted after `auth` (req.user is unset globally).
    skip: (req, res) => limiterOptions.skip(req) || skipPrivileged(req) || (userSkip ? userSkip(req, res) : false),
    message,
    handler: limitHandler(name),
    store: getSharedStore(name),
  });
}

// Explicitly allowlisted bypasses, audited. Service-to-service calls present
// X-Service-Key; route-level limiters mounted AFTER auth also pass admins.
// Global limiters run before auth, so req.user is unset there and only the
// service key applies. Service-key use is counted every time but logged at
// most once a minute — a load run would otherwise fill the disk with logs.
let bypassHits = 0;
let bypassWarnedAt = 0;
function skipPrivileged(req) {
  const svc = String(process.env.SERVICE_API_KEY || '');
  const presented = String(req.headers['x-service-key'] || '');
  if (svc && presented && presented.length === svc.length) {
    try {
      if (crypto.timingSafeEqual(Buffer.from(presented), Buffer.from(svc))) {
        bypassHits += 1;
        rateLimitCounters.set('bypass:service', bypassHits);
        const now = Date.now();
        if (now - bypassWarnedAt > 60000) {
          bypassWarnedAt = now;
          console.warn(`[RATE-LIMIT-BYPASS] service key used (${bypassHits} total), e.g. ${req.method} ${req.path}`);
        }
        return true;
      }
    } catch (_) { /* fall through to limit */ }
  }
  if (req.user && req.user.role === 'admin') return true;
  return false;
}

/**
 * Login brute force, keyed on the EMAIL being attacked (12 tries / 15 min),
 * plus a high per-IP backstop (300 / 15 min).
 *
 * Keying strictly on IP is wrong for this market: a coaching institute puts
 * 100-200 students behind one office NAT and they all log in in the same ten
 * minutes, which an IP-only limit would lock out. Per-account limits stop
 * password guessing where it actually matters.
 */
const loginLimiter = makeLimiter({
  name: 'login-account',
  windowMs: 15 * 60 * 1000,
  limit: 12,
  keyGenerator: (req) => emailHashKey(req, 'login'),
  message: { error: 'Too many failed attempts for this account. Please try again in 15 minutes.' },
});

const loginIpLimiter = makeLimiter({
  name: 'login-ip',
  windowMs: 15 * 60 * 1000,
  limit: 300,
  keyGenerator: (req) => `loginnet:${getRateLimitIp(req)}`,
  message: { error: 'Too many login attempts from this network. Please try again in 15 minutes.' },
});

/** Public demo-request form: the only unauthenticated write endpoint in the API. */
const publicFormLimiter = makeLimiter({
  name: 'public-form',
  windowMs: 60 * 60 * 1000,
  limit: 20,
  keyGenerator: (req) => `pubform:${getRateLimitIp(req)}`,
  message: { error: 'Too many requests from this address. Please try again later.' },
});

/**
 * Password-reset limiter. Each new request invalidates the previous link, so an
 * attacker who knows a director's address can keep locking them out of mail that
 * arrives — that is why this is keyed on the ACCOUNT, not the IP, and why it is
 * far tighter than the login limit (a legitimate user needs one, maybe two).
 */
const resetLimiter = makeLimiter({
  name: 'reset-account',
  windowMs: 60 * 60 * 1000,
  limit: 5,
  keyGenerator: (req) => emailHashKey(req, 'reset'),
  message: { error: 'Too many reset requests for this account. Please try again in an hour.' },
});

/**
 * Backstop against runaway clients and scrapers. Set high enough that a whole
 * branch on one office NAT, or Socket.IO long-polling, is never throttled in
 * normal use.
 */
const apiBurstLimiter = makeLimiter({
  name: 'api-burst',
  windowMs: 60 * 1000,
  limit: 1000,
  keyGenerator: (req) => `burst:${getRateLimitIp(req)}`,
  message: { error: 'Request rate exceeded. Please slow down.' },
});

// ── Account-scoped limiters (plan §15.2 starting limits) ─────────────────────
// Mounted globally in server.js they key on the bearer token hash (auth has not
// run yet); mounted after `auth` in a route file they key on tenant+user.

/** Authenticated reads: 600/min per account. */
const accountReadLimiter = makeLimiter({
  name: 'acct-read',
  windowMs: 60 * 1000,
  limit: 600,
  keyGenerator: (req) => accountKey(req, 'ar'),
  skip: (req) => !['GET', 'HEAD', 'OPTIONS'].includes(req.method),
  message: { error: 'Read rate exceeded for this account. Please slow down.' },
});

/** Authenticated writes: 120/min per account. */
const accountWriteLimiter = makeLimiter({
  name: 'acct-write',
  windowMs: 60 * 1000,
  limit: 120,
  keyGenerator: (req) => accountKey(req, 'aw'),
  skip: (req) => ['GET', 'HEAD', 'OPTIONS'].includes(req.method),
  message: { error: 'Write rate exceeded for this account. Please slow down.' },
});

/** File uploads: 20/hour per account. Tenant daily bytes are guarded by
 *  middleware/uploadQuota.js, which can see the tenant after auth. */
const uploadCountLimiter = makeLimiter({
  name: 'upload-count',
  windowMs: 60 * 60 * 1000,
  limit: 20,
  keyGenerator: (req) => accountKey(req, 'up'),
  skip: (req) => !String(req.headers['content-type'] || '').startsWith('multipart/'),
  message: { error: 'Upload limit reached for this hour. Please try again later.' },
});

/** Device OTP codes: 5/15 min per account+device. Daily cap (20/day) is
 *  enforced in services/deviceIdentity.js, which owns the challenge rows. */
const deviceOtpLimiter = makeLimiter({
  name: 'device-otp',
  windowMs: 15 * 60 * 1000,
  limit: 5,
  keyGenerator: (req) => deviceKey(req, 'otp'),
  message: { error: 'Too many code requests for this device. Please try again in 15 minutes.' },
});

/** Public demo form per-email: 5/hour, alongside the per-IP publicFormLimiter. */
const demoEmailLimiter = makeLimiter({
  name: 'demo-email',
  windowMs: 60 * 60 * 1000,
  limit: 5,
  keyGenerator: (req) => emailHashKey(req, 'demo'),
  message: { error: 'Too many requests for this email address. Please try again later.' },
});

/** AI generation: 30/min per account. Spend is capped separately by
 *  services/aiGuardrails.js (429 AI_BUDGET_EXCEEDED). */
const aiLimiter = makeLimiter({
  name: 'ai-gen',
  windowMs: 60 * 1000,
  limit: 30,
  keyGenerator: (req) => accountKey(req, 'ai'),
  message: { error: 'AI request rate exceeded. Please slow down.' },
});

/** Meeting join/heartbeat: 10/min per account+class. */
const meetingJoinLimiter = makeLimiter({
  name: 'meeting-join',
  windowMs: 60 * 1000,
  limit: 10,
  keyGenerator: (req) => classKey(req, 'mj'),
  message: { error: 'Too many class join attempts. Please wait a moment and retry.' },
});

/** Chat messages: 60/min per account+room. */
const chatLimiter = makeLimiter({
  name: 'chat-msg',
  windowMs: 60 * 1000,
  limit: 60,
  keyGenerator: (req) => roomKey(req, 'chat'),
  message: { error: 'Message rate exceeded. Please slow down.' },
});

/** Polls and reactions: 30/min per account+room. */
const pollReactionLimiter = makeLimiter({
  name: 'poll-react',
  windowMs: 60 * 1000,
  limit: 30,
  keyGenerator: (req) => roomKey(req, 'poll'),
  message: { error: 'Poll/reaction rate exceeded. Please slow down.' },
});

/** Exam autosave: 30/min per account+attempt. */
const examAutosaveLimiter = makeLimiter({
  name: 'exam-autosave',
  windowMs: 60 * 1000,
  limit: 30,
  keyGenerator: (req) => attemptKey(req, 'exam'),
  message: { error: 'Autosave rate exceeded. Your answers are safe, please wait a moment.' },
});

/** Payment-link creation: 10/min per account+tenant. Reads are not limited. */
const paymentLinkCreateLimiter = makeLimiter({
  name: 'paylink-create',
  windowMs: 60 * 1000,
  limit: 10,
  keyGenerator: (req) => accountKey(req, 'paylink'),
  skip: (req) => req.method === 'GET',
  message: { error: 'Payment-link creation rate exceeded. Please slow down.' },
});

/** Reports and exports: 10/min per account+tenant. */
const reportExportLimiter = makeLimiter({
  name: 'report-export',
  windowMs: 60 * 1000,
  limit: 10,
  keyGenerator: (req) => accountKey(req, 'rep'),
  message: { error: 'Report/export rate exceeded. Please slow down.' },
});

// ── Socket.IO flood guard ────────────────────────────────────────────────────
// REST limiters cannot see socket events, so message-heavy events carry their
// own per-socket fixed window. Returns true when the event may proceed.
// Limits mirror the REST chat/poll values above.
function checkSocketRate(socket, event, limit, windowMs) {
  const now = Date.now();
  if (!socket.data.rateWindows) socket.data.rateWindows = {};
  const w = socket.data.rateWindows[event] || { start: now, count: 0 };
  if (now - w.start > windowMs) {
    w.start = now;
    w.count = 0;
  }
  w.count += 1;
  socket.data.rateWindows[event] = w;
  if (w.count > limit) {
    const name = `socket:${event}`;
    rateLimitCounters.set(name, (rateLimitCounters.get(name) || 0) + 1);
    return false;
  }
  return true;
}

module.exports = {
  configureTrustProxy,
  applySecurity,
  loginLimiter,
  loginIpLimiter,
  publicFormLimiter,
  resetLimiter,
  apiBurstLimiter,
  accountReadLimiter,
  accountWriteLimiter,
  uploadCountLimiter,
  deviceOtpLimiter,
  demoEmailLimiter,
  aiLimiter,
  meetingJoinLimiter,
  chatLimiter,
  pollReactionLimiter,
  examAutosaveLimiter,
  paymentLinkCreateLimiter,
  reportExportLimiter,
  skipPrivileged,
  checkSocketRate,
  rateLimitMetrics,
  normalizeIpForLimit,
  getRateLimitIp,
  // CSP — prepared here, OFF until CSP_ENABLED=true (see buildCspDirectives)
  buildCspDirectives,
  cspEnabled,
  cspReportOnly,
  cspOption,
  cspReportOnlyOption,
  cspHeaderValue,
  originOf,
  closeRedis,
};
