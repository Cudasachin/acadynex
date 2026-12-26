'use strict';

/**
 * wa-sender-platform.test.cjs — WhatsApp bridge is a PLATFORM resource.
 *
 * The Baileys bridge is one shared session (waBridge hardcodes tenant 1). The
 * mutating endpoints used to sit behind requireAdminOnly, which any tenant's
 * institute owner satisfies — so a stranger tenant could re-pair, renumber or
 * disconnect the platform sender. They must now be gated to the PLATFORM tenant
 * (tenant 1): owner for mutations, owner/staff for the read-only status.
 *
 * Run: node tests/wa-sender-platform.test.cjs
 */

const path = require('path');

let passed = 0;
let failed = 0;
function check(label, cond, detail) {
  if (cond) { passed += 1; console.log(`  ✓ ${label}`); }
  else { failed += 1; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');
const authPath = path.join(backendRoot, 'src', 'middleware', 'auth.js');
const bridgePath = path.join(backendRoot, 'src', 'services', 'waBridge.js');
const auditPath = path.join(backendRoot, 'src', 'services', 'auditLog.js');

// req.user is pre-seeded by the harness, so auth is a pass-through; the gate
// middleware under test (requirePlatformAdmin/Privileged) reads req.user directly.
require.cache[require.resolve(dbPath)] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: { query: async () => ({ rows: [] }) },
};
require.cache[require.resolve(authPath)] = {
  id: authPath, filename: authPath, loaded: true,
  exports: {
    auth: (req, res, next) => next(),
    authorize: () => (req, res, next) => next(),
    requireAdminOnly: (req, res, next) => next(),
  },
};

const bridgeCalls = [];
const fakeBridge = {
  senderPhone: async () => '919999999999',
  status: () => ({ connected: true }),
  setNumber: async (phone) => { bridgeCalls.push(['setNumber', phone]); return { phone }; },
  pair: async () => { bridgeCalls.push(['pair']); return { code: 'ABCD1234' }; },
  disconnect: async () => { bridgeCalls.push(['disconnect']); return { disconnected: true }; },
  sendText: async (to) => { bridgeCalls.push(['sendText', to]); return { key: { id: 'msg1' } }; },
  ensureStarted: async () => { bridgeCalls.push(['ensureStarted']); },
  lastQrCode: () => 'qr-payload',
};
require.cache[require.resolve(bridgePath)] = { id: bridgePath, filename: bridgePath, loaded: true, exports: fakeBridge };
require.cache[require.resolve(auditPath)] = { id: auditPath, filename: auditPath, loaded: true, exports: { auditLog: async () => {} } };

// Real scope helpers (tenantIdOf / isPrivileged) are what the gate relies on.
const router = require('../src/routes/waSender');

function routeStack(method, routePath) {
  const layer = router.stack.find((l) => l.route && l.route.path === routePath && l.route.methods[method]);
  if (!layer) throw new Error(`route not found: ${method.toUpperCase()} ${routePath}`);
  return layer.route.stack;
}

function runRoute(method, routePath, user, body = {}, query = {}) {
  const stack = routeStack(method, routePath);
  const req = { user, body, query, params: {}, method: method.toUpperCase(), path: routePath };
  return new Promise((resolve) => {
    const res = {
      statusCode: 200, payload: null,
      status(c) { this.statusCode = c; return this; },
      json(p) { this.payload = p; resolve(this); return this; },
    };
    let i = 0;
    const next = (err) => {
      if (err) { res.payload = { error: String(err.message || err) }; return resolve(res); }
      if (i >= stack.length) return resolve(res);
      const h = stack[i++].handle;
      let r;
      try { r = h(req, res, next); } catch (e) { return next(e); }
      if (r && typeof r.catch === 'function') r.catch(next);
    };
    next();
  });
}

const ownerT1 = { id: 1, role: 'admin', tenant_id: 1 };
const ownerT2 = { id: 2, role: 'admin', tenant_id: 2 };
const staffT1 = { id: 3, role: 'sub_admin', tenant_id: 1 };
const staffT2 = { id: 4, role: 'sub_admin', tenant_id: 2 };
const teacherT1 = { id: 5, role: 'teacher', tenant_id: 1 };
const studentT1 = { id: 6, role: 'student', tenant_id: 1 };
const ownerDefault = { id: 7, role: 'admin' }; // no tenant_id → defaults to 1

(async () => {
  console.log('\n=== WhatsApp sender platform gating ===\n');

  // 1. A foreign tenant's owner must not control the shared sender.
  const mutations = [
    ['put', '/number', { phone: '911234567890' }],
    ['post', '/pair', {}],
    ['post', '/disconnect', {}],
    ['post', '/test', { to: '911234567890', message: 'hi' }],
    ['get', '/qr', {}],
  ];
  for (const [method, p, body] of mutations) {
    bridgeCalls.length = 0;
    const res = await runRoute(method, p, ownerT2, body);
    check(`tenant-2 admin ${method.toUpperCase()} ${p} → 403`, res.statusCode === 403, `got ${res.statusCode}`);
    check(`  …no bridge call for ${p}`, bridgeCalls.length === 0, JSON.stringify(bridgeCalls));
  }

  // 2. Status is platform-staff only.
  let res = await runRoute('get', '/status', ownerT2);
  check('tenant-2 admin GET /status → 403', res.statusCode === 403, `got ${res.statusCode}`);
  res = await runRoute('get', '/status', staffT2);
  check('tenant-2 sub_admin GET /status → 403', res.statusCode === 403, `got ${res.statusCode}`);

  // 3. The platform owner may control it.
  bridgeCalls.length = 0;
  res = await runRoute('put', '/number', ownerT1, { phone: '919999999999' });
  check('tenant-1 admin PUT /number → 200', res.statusCode === 200, `got ${res.statusCode}`);
  check('  …setNumber invoked', bridgeCalls.some((c) => c[0] === 'setNumber'));
  res = await runRoute('post', '/pair', ownerT1);
  check('tenant-1 admin POST /pair → 200', res.statusCode === 200, `got ${res.statusCode}`);
  res = await runRoute('post', '/disconnect', ownerT1);
  check('tenant-1 admin POST /disconnect → 200', res.statusCode === 200, `got ${res.statusCode}`);
  res = await runRoute('post', '/test', ownerT1, { to: '911234567890' });
  check('tenant-1 admin POST /test → 200', res.statusCode === 200, `got ${res.statusCode}`);

  // 4. Single-tenant install: an admin with no tenant_id defaults to the platform.
  bridgeCalls.length = 0;
  res = await runRoute('post', '/pair', ownerDefault);
  check('admin without tenant_id (defaults to 1) POST /pair → 200', res.statusCode === 200, `got ${res.statusCode}`);

  // 5. Platform staff may read status but not mutate.
  res = await runRoute('get', '/status', staffT1);
  check('tenant-1 sub_admin GET /status → 200', res.statusCode === 200, `got ${res.statusCode}`);
  bridgeCalls.length = 0;
  res = await runRoute('put', '/number', staffT1, { phone: '911234567890' });
  check('tenant-1 sub_admin PUT /number → 403 (owner-only)', res.statusCode === 403, `got ${res.statusCode}`);
  check('  …no setNumber for sub_admin', bridgeCalls.length === 0);

  // 6. Non-privileged platform users are refused everywhere.
  res = await runRoute('get', '/status', teacherT1);
  check('tenant-1 teacher GET /status → 403', res.statusCode === 403, `got ${res.statusCode}`);
  res = await runRoute('post', '/test', studentT1, { to: '911234567890' });
  check('tenant-1 student POST /test → 403', res.statusCode === 403, `got ${res.statusCode}`);

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('Test harness crashed:', e); process.exit(1); });