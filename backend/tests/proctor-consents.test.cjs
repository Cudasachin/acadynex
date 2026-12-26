/**
 * proctor-consents.test.cjs — GET /api/proctoring/consents is the read side of
 * POST /api/proctoring/consent. Without it the Proctor page could record a
 * receipt but never show consent state back. Pins:
 *
 *   - a student sees only their own receipts (optional assessment filter)
 *   - staff must scope by assessment_id (no unbounded dump → 400)
 *   - staff cross-tenant / out-of-scope paper answers 404, not 403
 *   - a malformed assessment_id is a 400
 *
 * No database: pool is replaced from the module cache before the router is
 * required (house style, see drm-sign.test.cjs). The final route handler is
 * invoked directly, so auth/flag middlewares are bypassed and only the
 * handler's own scoping is under test.
 *
 * Run: node tests/proctor-consents.test.cjs
 */

'use strict';

const path = require('path');
const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');

const consentRows = [
  { id: 7, tenant_id: 1, student_id: 501, assessment_id: 42, consented: true, student_name: 'Asha' },
];

let assessmentRow = { id: 42, batch_id: 9, tenant_id: 1 };
let queries = [];

require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: {
    query: async (sql, params) => {
      queries.push({ sql, params });
      if (sql.includes('FROM assessments')) return { rows: assessmentRow ? [assessmentRow] : [] };
      if (sql.includes('batch_teachers')) return { rows: [{ ok: 1 }] };
      if (sql.includes('FROM batches')) return { rows: [{ tenant_id: 1 }] };
      if (sql.includes('proctor_consents')) return { rows: consentRows };
      throw new Error(`unexpected query: ${sql}`);
    },
  },
};

const router = require('../src/routes/proctoring');

const layer = router.stack.find((l) => l.route && l.route.path === '/consents' && l.route.methods.get);
if (!layer) { console.error('❌ could not locate GET /consents'); process.exit(1); }
const handler = layer.route.stack[layer.route.stack.length - 1].handle;

function callConsents(query, user) {
  const res = {
    statusCode: 200, payload: null,
    status(c) { this.statusCode = c; return this; },
    json(d) { this.payload = d; return this; },
  };
  return Promise.resolve(handler({ query, user }, res)).then(() => res);
}

let passed = 0, failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

(async () => {
  console.log('Proctor /consents scoping');

  queries = [];
  let res = await callConsents({}, { id: 501, tenant_id: 1, role: 'student' });
  check('student reads own receipts (200)', res.statusCode === 200, `got ${res.statusCode}`);
  check('student query pinned to own id', queries.some((q) => q.sql.includes('c.student_id = $2')));

  queries = [];
  res = await callConsents({ assessment_id: '42' }, { id: 501, tenant_id: 1, role: 'student' });
  check('student assessment filter accepted', res.statusCode === 200, `got ${res.statusCode}`);

  res = await callConsents({ assessment_id: 'abc' }, { id: 501, tenant_id: 1, role: 'student' });
  check('malformed assessment_id is a 400', res.statusCode === 400, `got ${res.statusCode}`);

  res = await callConsents({}, { id: 11, tenant_id: 1, role: 'teacher' });
  check('staff without assessment scope is a 400', res.statusCode === 400, `got ${res.statusCode}`);

  queries = [];
  assessmentRow = { id: 42, batch_id: 9, tenant_id: 1 };
  res = await callConsents({ assessment_id: '42' }, { id: 11, tenant_id: 1, role: 'teacher' });
  check('in-scope teacher reads paper receipts (200)', res.statusCode === 200, `got ${res.statusCode}`);
  check('receipts scoped to the paper', queries.some((q) => q.sql.includes('c.assessment_id = $2')));

  assessmentRow = { id: 42, batch_id: 9, tenant_id: 2 };
  res = await callConsents({ assessment_id: '42' }, { id: 11, tenant_id: 1, role: 'teacher' });
  check('cross-tenant paper answers 404', res.statusCode === 404, `got ${res.statusCode}`);

  assessmentRow = null;
  res = await callConsents({ assessment_id: '42' }, { id: 1, tenant_id: 1, role: 'admin' });
  check('missing paper answers 404', res.statusCode === 404, `got ${res.statusCode}`);

  console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('Test harness crashed:', e); process.exit(1); });
