/**
 * batch-id-cards-authz.test.cjs — printable batch ID cards contain student PII
 * (email, phone, date of birth, blood group, emergency contact), so a teacher
 * must only be able to generate them for batches they actually teach.
 *
 * The route used to check only the tenant, letting any teacher enumerate every
 * same-tenant batch. This test pins the route-wiring contract: the batch-scope
 * middleware must be in the chain, alongside auth and the role gate.
 *
 * No database: module-cache stubs replace the pool, the scope module (with a
 * distinctive marker middleware) and heavy controllers before requiring the
 * real admin router.
 *
 * Run: node tests/batch-id-cards-authz.test.cjs
 */

'use strict';

const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
const srcRoot = path.join(backendRoot, 'src');
const dbPath = path.join(srcRoot, 'config', 'database.js');
const fssPath = path.join(srcRoot, 'services', 'financialSyncService.js');
const scopePath = path.join(srcRoot, 'middleware', 'scope.js');

function marker(req, res, next) { next(); }
let scopeParam = null;

require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: { query: async () => ({ rows: [] }), connect: async () => ({ query: async () => ({ rows: [] }), release() {} }) },
};
require.cache[fssPath] = {
  id: fssPath,
  filename: fssPath,
  loaded: true,
  exports: {
    syncStudentFinancials: async () => ({}),
    getFinancialSummary: async () => ({}),
    reconcileBatchFinancials: async () => ({}),
    recordPayment: async () => ({}),
    processRefund: async () => ({}),
    checkIdempotency: async () => null,
    recomputeStudentFinancials: async () => ({}),
  },
};
require.cache[scopePath] = {
  id: scopePath,
  filename: scopePath,
  loaded: true,
  exports: {
    isPrivileged: () => false,
    tenantIdOf: () => 1,
    sameTenant: () => true,
    tenantClause: () => '1=1',
    assertSameTenant: () => {},
    getTenantSetting: async () => null,
    canAccessBatch: async () => false,
    batchVisibilitySql: () => '1=1',
    canViewStudent: async () => false,
    batchIdForBatchStudent: async () => null,
    requireBatchStudentScope: () => marker,
    requireBatchScope: (paramName) => { scopeParam = paramName; return marker; },
  },
};

const noop = (req, res) => res.json({ ok: true });
for (const relative of [
  'controllers/liveClassController.js',
  'controllers/insightController.js',
  'controllers/inboxController.js',
  'controllers/deviceAdminController.js',
  'services/platformSyncService.js',
]) {
  const p = path.join(srcRoot, relative);
  require.cache[p] = { id: p, filename: p, loaded: true, exports: new Proxy({}, { get: () => noop }) };
}

const { auth, authorize } = require('../src/middleware/auth');
const admin = require('../src/routes/admin');

let passed = 0;
let failed = 0;
function check(label, condition) {
  if (condition) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    console.log(`  ✗ FAIL: ${label}`);
  }
}

const layer = admin.stack.find(
  (l) => l.route && l.route.path === '/batches/:batchId/batch-id-cards' && l.route.methods.get
);
const handlers = layer ? layer.route.stack.map((l) => l.handle) : [];

check('bulk ID cards route exists', handlers.length > 0);
check('bulk ID cards still requires authentication', handlers.includes(auth));
check('bulk ID cards keeps auth, role gate, scope and handler',
  handlers.length === 4 && handlers[0] === auth && handlers[1] !== marker && handlers[2] === marker);
check('bulk ID cards applies batch scope on the :batchId param',
  handlers.includes(marker) && scopeParam === 'batchId');

console.log(`\n${failed ? 'FAILED' : 'PASSED'}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
