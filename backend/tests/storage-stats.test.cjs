/**
 * storage-stats.test.cjs — the admin recordings list must not re-walk the
 * recordings tree on every request (docs/upgrade/04 F12, cached aggregate).
 *
 * Pinned behaviour:
 *
 *   totalRecordingsBytes()
 *     - the FIRST call walks the tree (walk counter +1) and caches the bytes
 *     - a second call inside the TTL is served from cache: no walk
 *     - a stale cache answers with the OLD number immediately and refreshes
 *       in the background (stale-while-revalidate): the call resolves with
 *       the previous bytes while the walk counter still advances by one
 *     - concurrent stale callers share ONE background walk (coalescing)
 *
 *   GET /recordings (getAllRecordings)
 *     - the handler reads total_mb through the cache: a second request in
 *       the same TTL issues no additional walk
 *
 * No database: `src/config/database.js` is replaced from the module cache
 * before the controller is required, as tests/comms.test.cjs does. The walk
 * runs against the real (tiny, gitignored) backend/class-recordings dir.
 *
 * Run: node tests/storage-stats.test.cjs
 */

'use strict';

const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');

require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: async () => ({ rows: [] }),
    connect: async () => { throw new Error('test: storage stats must not open a client'); },
  },
};

const recordingController = require('../src/controllers/recordingController');
const { totalRecordingsBytes, storageStats, STORAGE_TTL_MS } = recordingController;

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

function resetCache() {
  storageStats.bytes = null;
  storageStats.at = 0;
  storageStats.refreshing = null;
}

/** Let any background walk settle (the fixture dir is a handful of files). */
const settle = () => new Promise((resolve) => setTimeout(resolve, 25));

function resStub() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(data) { this.payload = data; return this; },
  };
}

(async () => {
  console.log('1. totalRecordingsBytes — cache lifecycle');

  resetCache();
  const walks0 = storageStats.walks;
  const first = await totalRecordingsBytes();
  check('first call returns a number', typeof first === 'number' && Number.isFinite(first));
  check('first call walked the tree', storageStats.walks === walks0 + 1, `walks ${walks0} → ${storageStats.walks}`);

  const second = await totalRecordingsBytes();
  check('second call within TTL serves the cache (no walk)',
    second === first && storageStats.walks === walks0 + 1, `walks now ${storageStats.walks}`);

  console.log('\n2. totalRecordingsBytes — stale-while-revalidate');

  storageStats.at = Date.now() - STORAGE_TTL_MS - 1000;
  const staleStart = Date.now();
  const stale = await totalRecordingsBytes();
  const staleMs = Date.now() - staleStart;
  check('stale call answers with the previous number', stale === first, `got ${stale}`);
  check('stale call does not wait for the walk', staleMs < 25, `took ${staleMs}ms`);
  check('stale call kicked a background walk', storageStats.walks === walks0 + 2, `walks now ${storageStats.walks}`);
  await settle();
  check('background walk refreshed the cache', storageStats.at > Date.now() - STORAGE_TTL_MS);

  console.log('\n3. totalRecordingsBytes — concurrent callers coalesce');

  storageStats.at = Date.now() - STORAGE_TTL_MS - 1000;
  const walksBefore = storageStats.walks;
  const [a, b] = await Promise.all([totalRecordingsBytes(), totalRecordingsBytes()]);
  check('both callers get the cached number', a === first && b === first, `got ${a}/${b}`);
  check('one background walk for two stale callers',
    storageStats.walks === walksBefore + 1, `walks ${walksBefore} → ${storageStats.walks}`);
  await settle();

  console.log('\n4. getAllRecordings — total_mb rides the cache');

  resetCache();
  const handlerWalks0 = storageStats.walks;
  const req = { user: { role: 'admin', id: 1 }, query: {} };

  let res = resStub();
  await recordingController.getAllRecordings(req, res);
  check('first request answers total_mb from a fresh walk',
    res.statusCode === 200 && typeof res.payload.total_mb === 'number',
    `got ${res.statusCode}/${JSON.stringify(res.payload && res.payload.total_mb)}`);
  check('first request walked once', storageStats.walks === handlerWalks0 + 1);

  res = resStub();
  await recordingController.getAllRecordings(req, res);
  check('second request in the same TTL adds no walk',
    storageStats.walks === handlerWalks0 + 1, `walks now ${storageStats.walks}`);
  check('second request still reports total_mb', typeof res.payload.total_mb === 'number');

  console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('Test harness crashed:', err);
  process.exit(1);
});
