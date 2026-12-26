/**
 * payroll.test.cjs — PAYROLL 055 slice route-load only. No database, no network.
 * Requiring the router compiles paths (path-to-regexp); a bad path fails here,
 * not at boot. Asserts the 055 endpoints exist alongside the timesheet slice.
 *
 * Run: node tests/payroll.test.cjs
 */

'use strict';

let passed = 0;
let failed = 0;
function check(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ FAIL: ${label}${detail ? ` (${detail})` : ''}`); }
}

console.log('\n=== payroll 055 routes (no DB) ===\n');

let router = null;
try {
  router = require('../src/routes/payroll');
  check('router loads without throwing', true);
} catch (err) {
  check('router loads without throwing', false, String(err.message).split('\n')[0]);
}

const isRouter = Boolean(router && (typeof router === 'function' || typeof router.use === 'function' || typeof router.handle === 'function'));
check('exports an express router', isRouter);

const stack = Array.isArray(router?.stack) ? router.stack : [];
const routes = stack.filter((l) => l && l.route).map((l) => ({
  path: l.route.path,
  methods: Object.keys(l.route.methods || {}).filter((m) => l.route.methods[m]),
}));
check('routes > 0', routes.length > 0, `found ${routes.length}`);

const has = (method, path) => routes.some((r) => {
  const paths = Array.isArray(r.path) ? r.path : [r.path];
  return paths.includes(path) && r.methods.includes(method);
});

check('GET /rules exists', has('get', '/rules'));
check('POST /rules exists', has('post', '/rules'));
check('PUT /rules/:id exists', has('put', '/rules/:id'));
check('DELETE /rules/:id exists', has('delete', '/rules/:id'));
check('POST /runs/draft exists', has('post', '/runs/draft'));
check('GET /runs exists', has('get', '/runs'));
check('POST /runs/:id/approve exists', has('post', '/runs/:id/approve'));
check('POST /runs/:id/pay exists', has('post', '/runs/:id/pay'));
// Legacy timesheet slice must still be mounted (no regression).
check('GET /timesheet still exists', has('get', '/timesheet'));

console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed > 0 ? 1 : 0;
