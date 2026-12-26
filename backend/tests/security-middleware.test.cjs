/**
 * security-middleware.test.cjs — rate limiting and scope helpers.
 *
 * Covers two of the P0 fixes:
 *   - login throttling actually rejects (per account, not per institute IP)
 *   - the shared scope helpers refuse out-of-scope staff
 *
 * Run: node tests/security-middleware.test.cjs
 */

'use strict';

const path = require('path');
const http = require('http');

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');

// ── scope helper tests: mock the pool so we can see which query is issued ────
let nextRows = [];
const seenSql = [];
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: async (sql) => {
      seenSql.push(String(sql).replace(/\s+/g, ' ').trim());
      return { rows: nextRows };
    },
    connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
  },
};

const scope = require('../src/middleware/scope');

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

async function scopeTests() {
  console.log('\nScope helpers');

  check('admin is privileged', scope.isPrivileged({ role: 'admin' }) === true);
  check('sub_admin is privileged', scope.isPrivileged({ role: 'sub_admin' }) === true);
  check('teacher is not privileged', scope.isPrivileged({ role: 'teacher' }) === false);

  nextRows = [{ ok: 1 }]; seenSql.length = 0;
  check('teacher WITH an assignment row can access the batch',
    await scope.canAccessBatch({ id: 9, role: 'teacher' }, 3) === true);
  check('  …and queried batch_teachers, not something global',
    seenSql[0].includes('batch_teachers'), seenSql[0]);

  nextRows = []; seenSql.length = 0;
  check('teacher WITHOUT an assignment row is refused',
    await scope.canAccessBatch({ id: 9, role: 'teacher' }, 3) === false);

  check('a non-numeric batch id is refused without touching the DB',
    await scope.canAccessBatch({ id: 9, role: 'teacher' }, '3 OR 1=1') === false);
  check('a missing batch id is refused', await scope.canAccessBatch({ id: 9, role: 'teacher' }, null) === false);

  nextRows = [];
  check('student cannot view another student',
    await scope.canViewStudent({ id: 1, role: 'student' }, 2) === false);
  check('demo account cannot view another student',
    await scope.canViewStudent({ id: 1, role: 'student', is_demo: true }, 2) === false);
  nextRows = [{ ok: 1 }];
  check('teacher can view a student who shares a batch',
    await scope.canViewStudent({ id: 9, role: 'teacher' }, 2) === true);
  check('channel_partner path uses partner scoping',
    (await scope.canViewStudent({ id: 9, role: 'channel_partner' }, 2)) === true
      && seenSql[seenSql.length - 1].includes('channel_partner_batches'));
  check('student can always view themself',
    await scope.canViewStudent({ id: 7, role: 'student' }, 7) === true);
  check('unknown role is denied',
    await scope.canViewStudent({ id: 7, role: 'wizard' }, 8) === false);

  // ── batchVisibilitySql: the LIST counterpart of canAccessBatch ────────────
  // GET /batches only ever added a tenant predicate, so a teacher's cohort
  // picker listed every batch in the institute. These assertions are what keep
  // the list rule from drifting away from the row rule again.
  const vis = (user) => { const p = [1]; return { sql: scope.batchVisibilitySql(user, 'b', p), params: p }; };

  check('admin gets no extra batch predicate (whole tenant, unchanged)',
    vis({ id: 1, role: 'admin', tenant_id: 1 }).sql === '');
  check('sub_admin likewise keeps full tenant visibility',
    vis({ id: 2, role: 'sub_admin', tenant_id: 1 }).sql === '');

  const teacherVis = vis({ id: 3, role: 'teacher', tenant_id: 1 });
  check('teacher is restricted through batch_teachers',
    teacherVis.sql.includes('batch_teachers') && teacherVis.sql.includes('teacher_id = $2'),
    teacherVis.sql);
  check('  …and the predicate is keyed to the caller, not a literal',
    teacherVis.params[1] === 3 && teacherVis.params[2] === 1);

  const partnerVis = vis({ id: 5, role: 'channel_partner', tenant_id: 1 });
  check('channel_partner is restricted through channel_partner_batches',
    partnerVis.sql.includes('channel_partner_batches') && partnerVis.sql.includes('partner_id = $2'));

  const studentVis = vis({ id: 6, role: 'student', tenant_id: 1 });
  check('student is restricted to enrolment rows',
    studentVis.sql.includes('batch_students') && studentVis.sql.includes('student_id = $2'));
  check('  …and a completed/deactivated enrolment still counts, a dropped one does not',
    studentVis.sql.includes("'active','deactivated','completed'"));

  check('an unrecognised role sees no batches rather than all of them',
    vis({ id: 8, role: 'wizard', tenant_id: 1 }).sql.includes('1 = 0'));
  check('a missing user sees no batches',
    vis(null).sql.includes('1 = 0'));
}

// ── rate limiter test: real express app over a real socket ───────────────────
async function limiterTests() {
  console.log('\nLogin rate limiting');

  const express = require('express');
  const { loginLimiter, loginIpLimiter } = require('../src/middleware/security');

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.post('/api/auth/login', loginIpLimiter, loginLimiter, (req, res) => res.json({ ok: true }));

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  const attempt = (email) => new Promise((resolve) => {
    const body = JSON.stringify({ email });
    const req = http.request(
      { host: '127.0.0.1', port, path: '/api/auth/login', method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
      (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => resolve({ status: res.statusCode, body: out }));
      }
    );
    req.on('error', (e) => resolve({ status: 0, body: String(e) }));
    req.end(body);
  });

  // One account hammered past the per-account ceiling.
  let last;
  for (let i = 0; i < 13; i++) last = await attempt('victim@institute.in');
  check('13th attempt on the SAME account is throttled', last.status === 429, `got ${last.status}`);
  check('throttle message is human readable', /Too many failed attempts/.test(last.body), last.body);

  // The reason the limit is keyed per account: a whole branch on one IP must
  // still be able to log in. 40 distinct accounts must not be throttled by the
  // per-account limit (the per-IP backstop is 300).
  let blocked = 0;
  for (let i = 0; i < 40; i++) {
    const r = await attempt(`student${i}@institute.in`);
    if (r.status === 429) blocked++;
  }
  check('40 different students from one shared IP are NOT locked out', blocked === 0, `${blocked}/40 blocked`);

  await new Promise((resolve) => server.close(resolve));
}

(async () => {
  await scopeTests();
  await limiterTests();
  console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('Harness crashed:', err);
  process.exit(1);
});
