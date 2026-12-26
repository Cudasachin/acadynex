'use strict';

/**
 * library-clips.test.cjs — recording-library authorization regressions.
 *
 * POST /clips used to mint a public share link for ANY recording_id with no
 * tenant or access check (the DRM cross-tenant entry chain). It must now gate on
 * the recording's tenant + canReadClassRecordings. GET /clips used to list every
 * clip in the tenant (leaking other users' share tokens); non-privileged users
 * must now see only their own.
 *
 * Run: node tests/library-clips.test.cjs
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
const rcPath = path.join(backendRoot, 'src', 'controllers', 'recordingController.js');
const ffPath = path.join(backendRoot, 'src', 'services', 'featureFlags.js');

let recordingRow = { id: 5, tenant_id: 1, class_id: 9 };
let accessResult = { ok: true };
let searchRows = [];
let batchVerdictMap = new Map();
let batchCalls = [];
let queries = [];
const fakePool = {
  query: async (sql, params) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    queries.push({ sql: s, params });
    if (/FROM recording_transcripts/.test(s)) return { rows: searchRows };
    if (/FROM class_recordings WHERE id/.test(s)) return { rows: recordingRow ? [recordingRow] : [] };
    if (/INSERT INTO recording_clips/.test(s)) return { rows: [{ id: 1, recording_id: params[1], owner_id: params[2], share_token: params[6] }] };
    return { rows: [] };
  },
};
require.cache[require.resolve(dbPath)] = { id: dbPath, filename: dbPath, loaded: true, exports: fakePool };
require.cache[require.resolve(rcPath)] = {
  id: rcPath, filename: rcPath, loaded: true,
  exports: {
    canReadClassRecordings: async () => accessResult,
    canReadClassRecordingsBatch: async (user, rows) => { batchCalls.push({ user, rows }); return batchVerdictMap; },
  },
};
require.cache[require.resolve(ffPath)] = {
  id: ffPath, filename: ffPath, loaded: true,
  exports: { requireFlag: () => (req, res, next) => next() },
};

const router = require('../src/routes/library');

function handler(method, routePath) {
  const layer = router.stack.find((l) => l.route && l.route.path === routePath && l.route.methods[method]);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle;
}
const postClips = handler('post', '/clips');
const getClips = handler('get', '/clips');
const getSearch = handler('get', '/search');

function mkRes() {
  return { statusCode: 200, payload: null, status(c) { this.statusCode = c; return this; }, json(p) { this.payload = p; return this; } };
}
async function call(fn, { user, body, query }) {
  const res = mkRes();
  await fn({ user: user || { id: 7, role: 'student', tenant_id: 1 }, body: body || {}, query: query || {}, params: {} }, res);
  return res;
}
const clipBody = { recording_id: 5, title: 'x', starts_at_sec: 0, ends_at_sec: 10 };

(async () => {
  console.log('\n=== recording library clips authorization ===\n');

  // 1. Foreign-tenant recording → 404, no clip minted.
  recordingRow = { id: 5, tenant_id: 2, class_id: 9 };
  accessResult = { ok: true };
  queries = [];
  let res = await call(postClips, { body: clipBody });
  check('foreign-tenant recording rejected (404)', res.statusCode === 404, `got ${res.statusCode}`);
  check('no clip inserted for foreign recording', !queries.some((q) => /INSERT INTO recording_clips/.test(q.sql)));

  // 2. Same tenant but the caller cannot read it → 403.
  recordingRow = { id: 5, tenant_id: 1, class_id: 9 };
  accessResult = { ok: false, status: 403, error: 'Not enrolled in this batch' };
  res = await call(postClips, { body: clipBody });
  check('inaccessible recording rejected (403)', res.statusCode === 403, `got ${res.statusCode}`);

  // 3. Accessible recording → 201 + insert.
  accessResult = { ok: true };
  queries = [];
  res = await call(postClips, { body: clipBody });
  check('accessible recording creates a clip (201)', res.statusCode === 201, `got ${res.statusCode}`);
  check('clip inserted for accessible recording', queries.some((q) => /INSERT INTO recording_clips/.test(q.sql)));

  // 4. Unknown recording → 404.
  recordingRow = null;
  res = await call(postClips, { body: { ...clipBody, recording_id: 999 } });
  check('unknown recording rejected (404)', res.statusCode === 404, `got ${res.statusCode}`);

  // 5. Student GET /clips is scoped to their own clips.
  recordingRow = { id: 5, tenant_id: 1, class_id: 9 };
  queries = [];
  await call(getClips, { user: { id: 7, role: 'student', tenant_id: 1 } });
  const studentQ = queries.find((q) => /SELECT \* FROM recording_clips/.test(q.sql));
  check('student GET /clips filters by owner_id', !!studentQ && /owner_id = \$2/.test(studentQ.sql) && studentQ.params.includes(7));

  // 6. Admin GET /clips sees the whole tenant library (no owner filter).
  queries = [];
  await call(getClips, { user: { id: 1, role: 'admin', tenant_id: 1 } });
  const adminQ = queries.find((q) => /SELECT \* FROM recording_clips/.test(q.sql));
  check('admin GET /clips has no owner filter', !!adminQ && !/owner_id/.test(adminQ.sql));

  // 7. GET /search only returns transcripts of recordings the caller may read.
  searchRows = [
    { recording_id: 1, language: 'en', text: 'hello world', class_id: 9, file_name: 'a.mp4', batch_id: 1, instructor_id: 5 },
    { recording_id: 2, language: 'en', text: 'hello again', class_id: 10, file_name: 'b.mp4', batch_id: 2, instructor_id: 6 },
  ];
  batchVerdictMap = new Map([['9', { ok: true }], ['10', { ok: false, status: 403, error: 'Not enrolled in this batch' }]]);
  batchCalls = [];
  queries = [];
  res = await call(getSearch, { user: { id: 7, role: 'student', tenant_id: 1 }, query: { q: 'hello' } });
  check('search returns only readable recordings',
    res.payload && res.payload.results.length === 1 && res.payload.results[0].recording_id === 1,
    JSON.stringify(res.payload));
  check('search consulted the batched authorizer', batchCalls.length === 1);
  check('search query joins live_classes for authorization',
    queries.some((q) => /FROM recording_transcripts/.test(q.sql) && /live_classes/.test(q.sql)));
  check('search does not leak batch/instructor ids',
    res.payload.results.every((r) => !('batch_id' in r) && !('instructor_id' in r)));

  // 8. All-denied search returns empty (no content leak).
  batchVerdictMap = new Map([['9', { ok: false, status: 403 }], ['10', { ok: false, status: 403 }]]);
  res = await call(getSearch, { user: { id: 7, role: 'student', tenant_id: 1 }, query: { q: 'hello' } });
  check('all-denied search returns no results', res.payload && res.payload.results.length === 0);

  // 9. Empty query short-circuits before any lookup.
  batchCalls = [];
  res = await call(getSearch, { query: { q: '' } });
  check('empty query returns empty results', res.payload && res.payload.results.length === 0);
  check('empty query does not query or authorize', batchCalls.length === 0);

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('Test harness crashed:', e); process.exit(1); });