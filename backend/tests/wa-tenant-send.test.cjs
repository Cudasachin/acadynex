'use strict';

/**
 * wa-tenant-send.test.cjs — tenant WhatsApp sends are attributed + teacher-scoped.
 *
 * Proves two fixes that the WhatsApp sender page depends on:
 *
 *  1. whatsappService.logMessage used to INSERT without tenant_id, so every
 *     institute's sends filed under tenant 1 (the column DEFAULT): per-tenant
 *     delivery logs read empty everywhere else and tenant 1 saw other
 *     institutes' traffic. dispatchMessage must now persist the caller tenant.
 *
 *  2. POST /admin/whatsapp/batch-send lets admins broadcast, while teachers
 *     may only reach students they share a batch with (recipients resolve
 *     server-side — rosters strip contact info for teachers — through the
 *     canonical canAccessBatch/canViewStudent helpers, never client phones).
 *
 * Run: node tests/wa-tenant-send.test.cjs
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
const auditPath = path.join(backendRoot, 'src', 'services', 'auditLog.js');

// ── Part 1: real whatsappService, fake pool ────────────────────────────────
const queries = [];
const fakePool = {
  query: async (sql, values = []) => {
    queries.push({ sql: String(sql), values });
    if (/FROM whatsapp_configs/.test(String(sql))) return { rows: [] }; // tenant 2: no row
    return { rows: [] };
  },
};
require.cache[require.resolve(dbPath)] = {
  id: dbPath, filename: dbPath, loaded: true, exports: fakePool,
};

const whatsappService = require('../src/services/whatsappService');

(async () => {
  console.log('\n=== WhatsApp log tenant attribution ===\n');

  // Tenant 2 has no config row: not "inactive global", tenant-scoped inactive.
  const out = await whatsappService.dispatchMessage({
    tenantId: 2,
    recipientPhone: '9812345678',
    studentId: 42,
    triggerType: 'manual_broadcast',
    templateName: null,
    messageText: 'hello from tenant two',
  });
  check('unconfigured tenant resolves to a mock send', out && out.success === true && out.mock === true);

  const insert = queries.find((q) => /INSERT INTO whatsapp_logs/.test(q.sql));
  check('a delivery row is written for the mock send', Boolean(insert));
  check('INSERT carries tenant_id', Boolean(insert) && /tenant_id/.test(insert.sql), insert && insert.sql);
  check('row is attributed to tenant 2 (not the DEFAULT 1)',
    Boolean(insert) && Number(insert.values[0]) === 2,
    insert && JSON.stringify(insert.values));
  check('all eight log values are bound',
    Boolean(insert) && insert.values.length === 8, insert && `bound=${insert.values.length}`);

  // ── Part 2: batch-send route gating ─────────────────────────────────────
  console.log('\n=== WhatsApp batch-send scoping ===\n');

  require.cache[require.resolve(authPath)] = {
    id: authPath, filename: authPath, loaded: true,
    exports: {
      auth: (req, res, next) => next(),
      authorize: (...roles) => (req, res, next) => {
        if (roles.includes(req.user.role)) return next();
        res.status(403).json({ error: 'Forbidden' });
      },
      requireAdminOnly: (req, res, next) => next(),
    },
  };
  require.cache[require.resolve(auditPath)] = {
    id: auditPath, filename: auditPath, loaded: true, exports: { auditLog: async () => {} },
  };

  const dispatchCalls = [];
  const svcPath = path.join(backendRoot, 'src', 'services', 'whatsappService.js');
  const realService = require.cache[require.resolve(svcPath)] || require(svcPath);
  require.cache[require.resolve(svcPath)] = {
    id: svcPath, filename: svcPath, loaded: true,
    exports: {
      ...realService,
      getWhatsAppConfig: async () => ({ provider: 'meta_cloud', isActive: true, accessToken: 'x', phoneNumberId: 'y' }),
      dispatchMessage: async (args) => { dispatchCalls.push(args); return { success: true }; },
    },
  };

  // Roster: batch 9 (tenant 2) holds students 42 (guardian phone) and 43 (no phone).
  fakePool.query = async (sql, values = []) => {
    const s = String(sql);
    queries.push({ sql: s, values });
    if (/FROM batch_teachers/.test(s)) {
      const ok = values[1] === 5 && values[0] === 9; // teacher 5 owns batch 9
      return { rows: ok ? [{ '1': 1 }] : [] };
    }
    if (/FROM batches WHERE id/.test(s)) {
      return { rows: values[0] === 9 ? [{ tenant_id: 2 }] : [] };
    }
    if (/FROM batch_students bs/.test(s) && /batch_teachers bt/.test(s)) {
      return { rows: values[0] === 42 && values[1] === 5 ? [{ ok: 1 }] : [] };
    }
    if (/JOIN users u ON u\.id = bs\.student_id/.test(s)) {
      return { rows: [
        { id: 42, name: 'Stu', phone: '9812345678', tenant_id: 2 },
        { id: 43, name: 'NoPhone', phone: null, tenant_id: 2 },
      ] };
    }
    if (/FROM users WHERE id = ANY/.test(s)) {
      return { rows: (values[0] || []).map((id) => ({ id, name: `S${id}`, phone: '9812345678', tenant_id: 2 })) };
    }
    if (/SELECT tenant_id FROM users/.test(s)) {
      return { rows: [{ tenant_id: 2 }] };
    }
    return { rows: [] };
  };

  const router = require('../src/routes/whatsapp');
  const layer = router.stack.find((l) => l.route && l.route.path === '/batch-send' && l.route.methods.post);
  check('POST /batch-send is registered', Boolean(layer));
  const routeSrc = require('fs').readFileSync(path.join(backendRoot, 'src', 'routes', 'whatsapp.js'), 'utf8');
  const batchLine = routeSrc.split('\n').find((l) => l.includes('/batch-send'));
  check('teachers are in the authorize list (not admin-only)',
    Boolean(batchLine) && /teacher/.test(batchLine), batchLine && batchLine.trim());

  function runRoute(user, body) {
    const stack = layer.route.stack;
    const req = { user, body, params: {}, query: {} };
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

  const teacher = { id: 5, role: 'teacher', tenant_id: 2 };
  const adminT2 = { id: 8, role: 'admin', tenant_id: 2 };

  dispatchCalls.length = 0;
  let res = await runRoute(teacher, { batchId: 9, message: 'PTM tomorrow' });
  check('teacher batch-send to own batch → 200', res.statusCode === 200, `got ${res.statusCode}`);
  check('server resolved recipients (1 sent, 1 skipped without phone)',
    res.payload && res.payload.sent === 1 && res.payload.skipped === 1, JSON.stringify(res.payload));
  check('dispatch went through the service with tenant 2 + no client phones',
    dispatchCalls.length === 1 && dispatchCalls[0].tenantId === 2
      && dispatchCalls[0].recipientPhone === '9812345678'
      && dispatchCalls[0].triggerType === 'manual_broadcast',
    JSON.stringify(dispatchCalls));

  dispatchCalls.length = 0;
  res = await runRoute(teacher, { batchId: 77, message: 'PTM tomorrow' });
  check('teacher batch-send to a foreign batch → 403', res.statusCode === 403, `got ${res.statusCode}`);
  check('…nothing dispatched for the foreign batch', dispatchCalls.length === 0);

  res = await runRoute(teacher, { batchId: 9, message: '   ' });
  check('empty message → 400', res.statusCode === 400, `got ${res.statusCode}`);

  dispatchCalls.length = 0;
  res = await runRoute(adminT2, { batchId: 9, message: 'Fee due Friday' });
  check('tenant admin batch-send → 200', res.statusCode === 200, `got ${res.statusCode}`);

  dispatchCalls.length = 0;
  res = await runRoute(teacher, { studentIds: [42], message: 'See me after class' });
  check('teacher single-student send to own student → 200', res.statusCode === 200, `got ${res.statusCode}`);
  check('…dispatched for the in-scope student', dispatchCalls.length === 1 && dispatchCalls[0].studentId === 42,
    JSON.stringify(dispatchCalls));

  dispatchCalls.length = 0;
  res = await runRoute(teacher, { studentIds: [99], message: 'See me after class' });
  check('teacher send to an out-of-scope student → 403', res.statusCode === 403, `got ${res.statusCode}`);
  check('…nothing dispatched for the out-of-scope student', dispatchCalls.length === 0);

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('Test harness crashed:', e); process.exit(1); });
