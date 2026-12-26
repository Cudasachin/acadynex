/**
 * scope-small-fixes.test.cjs — R-27 / F-38 (heartbeat tenant scope) and the
 * duplicated public theme route in routes/h5p.js.
 *
 * The teacher heartbeat loaded a live class by `id` alone. A caller from any
 * tenant who knew (or guessed) another tenant's class id could keep that
 * class's presence stamp and recorder lease warm. The SELECT must carry the
 * caller's tenant id as well, exactly like the other class lookups.
 *
 * Separately, routes/h5p.js registered the identical public
 * `GET /theme/player.css` handler twice; the duplicate is removed and the
 * route-stack count is pinned here.
 *
 * No database and no network: the pool, scope helper, media admission and
 * notification service are replaced from the module cache before the live
 * class controller is required — the same pattern as the other scope tests.
 *
 * Run: node tests/scope-small-fixes.test.cjs
 */

'use strict';

const path = require('path');

let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

// ── Part B: h5p route registration count (require before any stubs) ──────────
const h5pRouter = require('../src/routes/h5p');
const cssLayers = h5pRouter.stack.filter(
  (l) => l.route && l.route.path === '/theme/player.css' && l.route.methods.get
);
check('GET /theme/player.css is registered exactly once', cssLayers.length === 1, `${cssLayers.length} registrations`);
check('the single theme route still has a handler',
  cssLayers.length === 1 && typeof cssLayers[0].route.stack[0].handle === 'function');

// ── Part A: tenant-scoped heartbeat ─────────────────────────────────────────
const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');
const scopePath = path.join(backendRoot, 'src', 'middleware', 'scope.js');
const mediaPath = path.join(backendRoot, 'src', 'services', 'mediaAdmission.js');
const notifPath = path.join(backendRoot, 'src', 'services', 'notificationService.js');

const CLASS_ID = 321;
const CLASS_TENANT = 1;
const INSTRUCTOR_ID = 77;

let state;
function resetState() {
  state = { classSelects: [], stamps: 0, touches: 0 };
}
resetState();

require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (/FROM live_classes WHERE id = \$1/.test(s)) {
        state.classSelects.push({ sql: s, params: params.slice() });
        // Emulate the database applying `AND tenant_id = $2` WHEN the caller
        // includes it. An unscoped SELECT returns the foreign class, which is
        // exactly why this test is red before the fix.
        const scoped = /tenant_id\s*=\s*\$2/.test(s);
        if (scoped && Number(params[1]) !== CLASS_TENANT) return { rows: [] };
        return {
          rows: [{
            id: Number(params[0]),
            instructor_id: INSTRUCTOR_ID,
            tenant_id: CLASS_TENANT,
            status: 'live',
          }],
        };
      }
      if (/FROM class_participants/.test(s)) return { rows: [] };
      if (/UPDATE live_classes SET teacher_last_seen_at/.test(s)) {
        state.stamps++;
        return { rows: [{ id: Number(params[0]) }] };
      }
      return { rows: [] };
    },
    connect: async () => ({ query: async () => ({ rows: [] }), release() {} }),
  },
};
require.cache[scopePath] = {
  id: scopePath,
  filename: scopePath,
  loaded: true,
  exports: { tenantIdOf: (u) => u && u.tenant_id },
};
require.cache[mediaPath] = {
  id: mediaPath,
  filename: mediaPath,
  loaded: true,
  exports: { touch: async () => { state.touches++; return { ok: true }; } },
};
require.cache[notifPath] = {
  id: notifPath,
  filename: notifPath,
  loaded: true,
  exports: { notifyBatch: async () => {}, notify: async () => {} },
};

const controller = require('../src/controllers/liveClassController');

function makeRes() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.payload = body; return this; },
  };
}

async function beat(user) {
  const res = makeRes();
  await controller.heartbeat({ params: { id: String(CLASS_ID) }, user, body: {} }, res);
  return res;
}

(async () => {
  console.log('\n=== live class heartbeat tenant scope ===\n');

  resetState();
  const foreignTeacher = await beat({ id: INSTRUCTOR_ID, role: 'teacher', tenant_id: 2 });
  check('a teacher from another tenant cannot heartbeat a class by id (404)',
    foreignTeacher.statusCode === 404, `${foreignTeacher.statusCode} ${JSON.stringify(foreignTeacher.payload)}`);
  check('the cross-tenant heartbeat wrote no presence stamp', state.stamps === 0, `stamps=${state.stamps}`);
  check('the cross-tenant heartbeat did not renew the recorder lease', state.touches === 0, `touches=${state.touches}`);
  check('the class lookup is tenant-scoped in SQL',
    state.classSelects.length > 0 && state.classSelects.every((q) => /tenant_id\s*=\s*\$2/.test(q.sql)),
    JSON.stringify(state.classSelects.map((q) => q.sql)));

  resetState();
  const foreignAdmin = await beat({ id: 999, role: 'admin', tenant_id: 2 });
  check('a sub_admin from another tenant cannot heartbeat it either',
    foreignAdmin.statusCode === 404, `${foreignAdmin.statusCode} ${JSON.stringify(foreignAdmin.payload)}`);
  check('the cross-tenant admin wrote no presence stamp', state.stamps === 0, `stamps=${state.stamps}`);

  resetState();
  const ownTeacher = await beat({ id: INSTRUCTOR_ID, role: 'teacher', tenant_id: CLASS_TENANT });
  check('the real instructor in the right tenant still heartbeats (200)',
    ownTeacher.statusCode === 200 && ownTeacher.payload.ok === true && ownTeacher.payload.teacher_present === true,
    `${ownTeacher.statusCode} ${JSON.stringify(ownTeacher.payload)}`);
  check('the legitimate heartbeat still stamps presence and renews the lease',
    state.stamps === 1 && state.touches === 1, `stamps=${state.stamps} touches=${state.touches}`);

  console.log(`\n${failed ? 'FAILED' : 'PASSED'}: ${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('Test harness crashed:', err);
  process.exit(1);
});
