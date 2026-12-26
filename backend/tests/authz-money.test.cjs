/**
 * authz-money.test.cjs — authorization fails closed, and the manual-payment
 * overpayment guard runs under a row lock.
 *
 * Pinned behaviour:
 *
 *   requirePermission()
 *     - sub_admin with a NULL permissions column is DENIED (it used to be an
 *       unconditional pass, i.e. every module including payments)
 *     - { all: true } is the documented escape hatch and passes
 *     - legacy booleans, {read,write} objects, the announcements single-toggle
 *       and the teacher/channel_partner announcements rule are UNCHANGED
 *
 *   requireAdminOnly()
 *     - admin passes; sub_admin, teacher, student and anonymous are not
 *     - it is wired onto the routes that must be owner-only: branch create /
 *       update, WhatsApp config write, admin password reset
 *
 *   authorize()
 *     - the sub_admin -> admin mapping is preserved (many routes rely on it)
 *
 *   POST /admin/payments
 *     - paid_amount is read with SELECT ... FOR UPDATE *inside* the
 *       transaction, so two concurrent entries for one enrollment cannot both
 *       pass the overpayment guard and double-book. The fake pg client holds a
 *       lock from BEGIN to COMMIT/ROLLBACK and refuses to answer the
 *       paid_amount read outside a transaction, so a regression to the old
 *       pre-BEGIN read fails here instead of in production.
 *
 * No database: `src/config/database.js`, the financial sync service and the
 * controllers are replaced from the module cache before the routes are
 * required, as tests/payment-integrity.test.cjs does.
 *
 * Run: node tests/authz-money.test.cjs
 */

'use strict';

const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
const srcRoot = path.join(backendRoot, 'src');
const dbPath = path.join(srcRoot, 'config', 'database.js');
const fssPath = path.join(srcRoot, 'services', 'financialSyncService.js');
const branchCtrlPath = path.join(srcRoot, 'controllers', 'branchController.js');
const whatsappCtrlPath = path.join(srcRoot, 'controllers', 'whatsappController.js');

// ── Scriptable fake pool ─────────────────────────────────────────────────────
let poolBehavior = async () => ({ rows: [] });
let connectBehavior = async () => makeDefaultClient();

function makeDefaultClient() {
  return { query: async () => ({ rows: [] }), release: () => {} };
}

require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: (...args) => poolBehavior(...args),
    connect: () => connectBehavior(),
  },
};

require.cache[fssPath] = {
  id: fssPath,
  filename: fssPath,
  loaded: true,
  exports: {
    syncStudentFinancials: async () => ({
      granted_units: '40', used_units: '0', remaining_units: '40',
      payment_status: 'completed', paid_amount: '10000.00', due_amount: '0.00',
    }),
    applyPaymentToInstallments: async () => ({ settled: 0 }),
    getFinancialSummary: async () => ({}),
    reconcileBatchFinancials: async () => ({}),
  },
};

const noopHandler = (req, res) => res.json({ ok: true });
for (const p of [branchCtrlPath, whatsappCtrlPath]) {
  require.cache[p] = { id: p, filename: p, loaded: true, exports: new Proxy({}, { get: () => noopHandler }) };
}

const { authorize, requirePermission, requireAdminOnly, isAdminOnly } = require('../src/middleware/auth');

// ── Assertion harness (house style) ─────────────────────────────────────────
let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

function resStub() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.payload = data; return this; },
  };
}

/** Run a middleware factory's middleware against a fake req. */
function run(mw, user) {
  const res = resStub();
  let nextCalled = false;
  mw({ user }, res, () => { nextCalled = true; });
  return { allowed: nextCalled && !res.payload, status: res.statusCode, body: res.payload };
}

// ── 1. requirePermission: NULL is no longer a free pass ─────────────────────
function permissionTests() {
  console.log('\nrequirePermission — sub_admin');

  const subAdmin = (permissions) => ({ role: 'sub_admin', id: 5, permissions });

  const nullPerms = run(requirePermission('payments', 'write'), subAdmin(null));
  check('NULL permissions are DENIED (was: pass)', nullPerms.allowed === false);
  check('  …with 403 + PERMISSION_DENIED',
    nullPerms.status === 403 && nullPerms.body?.code === 'PERMISSION_DENIED', JSON.stringify(nullPerms.body));

  const undefPerms = run(requirePermission('payments', 'write'), subAdmin(undefined));
  check('absent permissions column is DENIED too', undefPerms.allowed === false);

  const emptyObj = run(requirePermission('users', 'read'), subAdmin({}));
  check('an empty permissions object is DENIED', emptyObj.allowed === false);

  const hatch = run(requirePermission('payments', 'write'), subAdmin({ all: true }));
  check('{ all: true } escape hatch passes', hatch.allowed === true);
  check('{ all: false } is not an escape hatch',
    run(requirePermission('payments', 'write'), subAdmin({ all: false })).allowed === false);

  check('legacy boolean true still grants write',
    run(requirePermission('batches', 'write'), subAdmin({ batches: true })).allowed === true);
  check('legacy boolean false still denies',
    run(requirePermission('batches', 'write'), subAdmin({ batches: false })).allowed === false);

  const readWrite = subAdmin({ payments: { read: true, write: false } });
  check('{read:true,write:false} grants read', run(requirePermission('payments', 'read'), readWrite).allowed === true);
  const deniedWrite = run(requirePermission('payments', 'write'), readWrite);
  check('{read:true,write:false} denies write', deniedWrite.allowed === false);
  check('  …and still says read-only', /read-only/.test(deniedWrite.body?.error || ''), deniedWrite.body?.error);

  check('announcements stays a single toggle (read only)',
    run(requirePermission('announcements', 'write'), subAdmin({ announcements: { read: true, write: false } })).allowed === true);
  check('announcements denies when both flags are false',
    run(requirePermission('announcements', 'read'), subAdmin({ announcements: { read: false, write: false } })).allowed === false);

  check('admin passes whatever their permissions column says',
    run(requirePermission('payments', 'write'), { role: 'admin', id: 1, permissions: null }).allowed === true);
  check('teacher announcements side door is preserved',
    run(requirePermission('announcements', 'write'), { role: 'teacher', id: 2, permissions: null }).allowed === true);
  check('student is denied',
    run(requirePermission('payments', 'write'), { role: 'student', id: 3, permissions: null }).allowed === false);
  check('no user at all is 401',
    run(requirePermission('payments', 'write'), undefined).status === 401);
}

// ── 2. requireAdminOnly ─────────────────────────────────────────────────────
function adminOnlyTests() {
  console.log('\nrequireAdminOnly');

  check('admin passes', run(requireAdminOnly, { role: 'admin', id: 1 }).allowed === true);
  const sub = run(requireAdminOnly, { role: 'sub_admin', id: 2, permissions: null });
  check('sub_admin is DENIED (the authorize() mapping does not apply)', sub.allowed === false);
  check('  …with 403 + ADMIN_ONLY', sub.status === 403 && sub.body?.code === 'ADMIN_ONLY', JSON.stringify(sub.body));
  check('teacher is denied', run(requireAdminOnly, { role: 'teacher' }).allowed === false);
  check('channel_partner is denied', run(requireAdminOnly, { role: 'channel_partner' }).allowed === false);
  check('an admin role stored upper case is not silently trusted',
    run(requireAdminOnly, { role: 'ADMIN' }).allowed === false);
  check('no user is 401', run(requireAdminOnly, undefined).status === 401);

  check('isAdminOnly predicate agrees with the middleware',
    isAdminOnly({ role: 'admin' }) === true && isAdminOnly({ role: 'sub_admin' }) === false);
}

// ── 3. authorize(): unchanged mapping ───────────────────────────────────────
function authorizeTests() {
  console.log('\nauthorize — behaviour unchanged');

  check("sub_admin still satisfies authorize('admin')",
    run(authorize('admin'), { role: 'sub_admin' }).allowed === true);
  check("admin satisfies authorize('admin')",
    run(authorize('admin'), { role: 'admin' }).allowed === true);
  check("student is refused by authorize('admin')",
    run(authorize('admin'), { role: 'student' }).allowed === false);
  check("teacher is refused by authorize('admin')",
    run(authorize('admin', 'sub_admin'), { role: 'teacher' }).allowed === false);
  check("teacher satisfies authorize('teacher','admin')",
    run(authorize('teacher', 'admin'), { role: 'teacher' }).allowed === true);
  check("channel_partner satisfies authorize('admin','sub_admin','channel_partner')",
    run(authorize('admin', 'sub_admin', 'channel_partner'), { role: 'channel_partner' }).allowed === true);
  check('mixed-case role still works',
    run(authorize('admin'), { role: 'Admin' }).allowed === true);
  check('a missing role is refused',
    run(authorize('admin'), { role: null }).allowed === false);
  check('no user is 401', run(authorize('admin'), undefined).status === 401);
}

// ── 4. The guards are wired on the routes that need them ────────────────────
function routeWiringTests() {
  console.log('\nOwner-only guards are wired on the real routes');

  const handlersFor = (router, method, routePath) => {
    const layer = router.stack.find(
      (l) => l.route && l.route.path === routePath && l.route.methods[method]
    );
    if (!layer) return null;
    return layer.route.stack.map((l) => l.handle);
  };

  const branches = require('../src/routes/branches');
  check('POST /branches uses requireAdminOnly',
    (handlersFor(branches, 'post', '/') || []).includes(requireAdminOnly));
  check('PUT /branches/:id uses requireAdminOnly',
    (handlersFor(branches, 'put', '/:id') || []).includes(requireAdminOnly));
  check('GET /branches stays open to staff (read is not the risk)',
    !(handlersFor(branches, 'get', '/') || []).includes(requireAdminOnly));

  const whatsapp = require('../src/routes/whatsapp');
  check('POST /whatsapp/config uses requireAdminOnly',
    (handlersFor(whatsapp, 'post', '/config') || []).includes(requireAdminOnly));
  check('GET /whatsapp/config is not owner-only (managers read it)',
    !(handlersFor(whatsapp, 'get', '/config') || []).includes(requireAdminOnly));

  const admin = require('../src/routes/admin');
  check('PUT /admin/users/:id/password uses requireAdminOnly',
    (handlersFor(admin, 'put', '/users/:id/password') || []).includes(requireAdminOnly));

  // Platform repair walks EVERY active tenant, so authorize('admin') is not
  // enough: that gate also admits sub_admin via the effectiveRole mapping.
  check('POST /platform/repair is owner-only',
    (handlersFor(admin, 'post', '/platform/repair') || []).includes(requireAdminOnly));
  check('GET /platform/consistency-check is owner-only',
    (handlersFor(admin, 'get', '/platform/consistency-check') || []).includes(requireAdminOnly));
  check('GET /platform/orphan-records is owner-only',
    (handlersFor(admin, 'get', '/platform/orphan-records') || []).includes(requireAdminOnly));
  check('POST /platform/repair keeps auth, role gate, owner gate and handler',
    (handlersFor(admin, 'post', '/platform/repair') || []).length === 4);

  const refundRoute = (handlersFor(admin, 'put', '/users/:id') || []).length > 0;
  check('PUT /admin/users/:id is still staff-reachable (it blocks passwords itself)',
    refundRoute && !(handlersFor(admin, 'put', '/users/:id') || []).includes(requireAdminOnly));
}

// ── 5. The overpayment race in POST /admin/payments ─────────────────────────
const BATCH_PRICE = 10000;

function makeEnrollmentRow() {
  return { payment_status: 'partial', paid_amount: '0.00', granted_units: '0' };
}

/**
 * One mutex shared by every fake client = the batch_students row lock. A fake
 * transaction may only read the row once it holds the lock, which it takes at
 * BEGIN and hands back at COMMIT/ROLLBACK — so reads outside a transaction are
 * impossible by construction.
 */
function makeLockHarness() {
  let chain = Promise.resolve();
  const sqlLog = [];
  const inserts = [];
  const row = makeEnrollmentRow();

  const mutex = {
    acquire() {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      const waiting = chain;
      chain = waiting.then(() => gate);
      return waiting.then(() => release);
    },
  };

  const client = () => {
    let releaseLock = null;
    const inTx = () => !!releaseLock;
    const done = () => { if (releaseLock) { const r = releaseLock; releaseLock = null; r(); } };

    return {
      query: async (sql, params = []) => {
        const s = String(sql).replace(/\s+/g, ' ').trim();
        sqlLog.push(s);

        if (s === 'BEGIN') {
          releaseLock = await mutex.acquire();
          return { rows: [] };
        }
        if (s === 'COMMIT' || s === 'ROLLBACK') {
          done();
          return { rows: [] };
        }
        // The tenancy sweep added `AND tenant_id = $3` to the locked read; both
        // shapes match so the guard still fails closed outside BEGIN.
        if (/FROM batch_students WHERE batch_id = \$1 AND student_id = \$2( AND tenant_id = \$3)? FOR UPDATE/.test(s)) {
          if (!inTx()) throw new Error('paid_amount read outside a transaction');
          return { rows: [{ ...row }] };
        }
        if (/SELECT total_classes, price FROM batches/.test(s)) {
          return { rows: [{ total_classes: 40, price: String(BATCH_PRICE) }] };
        }
        if (/SELECT bs\.batch_id FROM batch_students bs/.test(s)) {
          return { rows: [{ batch_id: 7 }] };
        }
        if (/SELECT id FROM payments WHERE transaction_id = \$1/.test(s)) {
          return { rows: [] };
        }
        if (/^INSERT INTO payments/.test(s)) {
          if (!inTx()) throw new Error('ledger row written outside a transaction');
          const amount = parseFloat(params[4]);
          inserts.push({ amount, status: params[6] });
          row.paid_amount = (parseFloat(row.paid_amount) + amount).toFixed(2);
          row.payment_status = Math.round(parseFloat(row.paid_amount) * 100) >= BATCH_PRICE * 100
            ? 'completed' : 'partial';
          return { rows: [{ id: 1 }] };
        }
        return { rows: [] };
      },
      release: done,
    };
  };

  return { client, sqlLog, inserts, row };
}

async function overpaymentRaceTests() {
  console.log('\nPOST /admin/payments — two concurrent entries, one fee');

  const adminRouter = require('../src/routes/admin');
  const layer = adminRouter.stack.find(
    (l) => l.route && l.route.path === '/payments' && l.route.methods.post
  );
  const handler = layer.route.stack[layer.route.stack.length - 1].handle;

  const harness = makeLockHarness();
  connectBehavior = async () => harness.client();
  // POST /admin/payments now reads the payer's tenant before touching the ledger
  // (011_tenancy). The fake answers it with tenant 1 — tenantIdOf()'s own default
  // for a user object that carries no tenant_id — so the guard is satisfied and
  // the scenario still exercises the overpayment lock.
  poolBehavior = async (sql) => {
    if (/SELECT tenant_id FROM users/.test(sql)) return { rows: [{ tenant_id: 1 }] };
    if (/SELECT b\.total_classes, b\.price/.test(sql)) {
      return { rows: [{ total_classes: 40, price: String(BATCH_PRICE), locked_price: String(BATCH_PRICE) }] };
    }
    return { rows: [] };
  };

  const post = () => {
    const res = resStub();
    const req = {
      user: { id: 3, role: 'admin', permissions: null },
      body: {
        user_id: 501,
        batch_id: 7,
        course_id: 11,
        paid_amount: 8000,
        payment_status: 'partial',
        payment_method: 'cash',
        transaction_id: `CASH-${Math.random().toString(36).slice(2)}`,
      },
    };
    return Promise.resolve(handler(req, res)).then(() => res, () => res);
  };

  const [a, b] = await Promise.all([post(), post()]);
  const statuses = [a.statusCode, b.statusCode].sort();

  check('₹8,000 x 2 against a ₹10,000 fee: only ONE is booked',
    harness.inserts.length === 1, `booked ${harness.inserts.length}: ${JSON.stringify(harness.inserts)}`);
  check('  …and the other is rejected with 400, not 500',
    statuses.join(',') === '201,400', `got ${statuses.join(',')}`);
  check('paid_amount never exceeds the batch price',
    parseFloat(harness.row.paid_amount) <= BATCH_PRICE, harness.row.paid_amount);

  const firstBegin = harness.sqlLog.indexOf('BEGIN');
  const lockRead = harness.sqlLog.findIndex((s) => /FROM batch_students.*FOR UPDATE/.test(s));
  check('the paid_amount read happens AFTER BEGIN', firstBegin !== -1 && lockRead > firstBegin);
  check('  …and it takes the row lock', lockRead !== -1);
  const preTxStateRead = harness.sqlLog.slice(0, firstBegin)
    .some((s) => /paid_amount/.test(s) && /batch_students/.test(s));
  check('no paid_amount read before BEGIN (the old bug)', preTxStateRead === false);

  // Sequential double-entry: the guard must also survive a plain retry.
  const retry = await post();
  check('a second entry once the fee is covered is rejected',
    retry.statusCode === 400 && /exceed the total fee|already fully paid/.test(retry.payload?.error || ''),
    JSON.stringify(retry.payload));
  check('still exactly one ledger row', harness.inserts.length === 1);

  connectBehavior = async () => { throw new Error('not expected'); };
}

(async () => {
  permissionTests();
  adminOnlyTests();
  authorizeTests();
  routeWiringTests();
  await overpaymentRaceTests();

  console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('Test harness crashed:', err);
  process.exit(1);
});
