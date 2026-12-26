/**
 * gcs-backup.test.cjs — the LMS half of the offsite recording backup
 * (Phase 8 #4).
 *
 * What matters here is the KEY. The recorder's hook writes to
 * `recordings/<room_id>/<file_name>` with no knowledge of our database, and
 * this module has to derive the identical key from a class_recordings row, or
 * a purge deletes the local file and leaves the copy in the bucket forever.
 * The room-id rule itself lives in plugnmeetAdapter.toRoomId, so this test
 * pins the composition (class id -> room id -> object), not the string.
 *
 * No network: `fetch` is stubbed. The metadata server does not exist on the
 * developer's laptop, and a test that quietly reached for it would be a test
 * that only passes on GCE.
 *
 * Run: node tests/gcs-backup.test.cjs
 */

'use strict';

const gcsBackup = require('../src/services/gcsBackup');

let passed = 0;
let failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ FAIL: ${name}${extra !== undefined ? ` — ${extra}` : ''}`); }
}

const realFetch = global.fetch;
const realEnv = { ...process.env };

function setEnv(env) {
  for (const k of Object.keys(process.env)) {
    if (k.startsWith('GCS_')) delete process.env[k];
  }
  Object.assign(process.env, env);
}

(async () => {
  console.log('\n=== offsite recording backup (gcsBackup) tests ===\n');

  try {
    // ── configuration ───────────────────────────────────────────────────────
    setEnv({});
    check('backups are off when no bucket is configured', gcsBackup.configured() === false);
    setEnv({ GCS_BACKUP_BUCKET: '  ' });
    check('a blank bucket counts as off', gcsBackup.configured() === false);
    setEnv({ GCS_BACKUP_BUCKET: 'acadynex-recordings' });
    check('a bucket turns backups on', gcsBackup.configured() === true);

    // ── the key ─────────────────────────────────────────────────────────────
    const key = gcsBackup.objectNameFor({ class_id: 42, file_name: 'REC_abc.mp4' });
    check(
      'key is <prefix>/<room id>/<file name>',
      key === 'recordings/acadynex-class-42/REC_abc.mp4',
      key
    );
    setEnv({ GCS_BACKUP_BUCKET: 'b', GCS_BACKUP_PREFIX: 'backup/recordings' });
    check(
      'the prefix is configurable and its slashes are kept',
      gcsBackup.objectNameFor({ class_id: 42, file_name: 'x.mp4' }) === 'backup/recordings/acadynex-class-42/x.mp4',
      gcsBackup.objectNameFor({ class_id: 42, file_name: 'x.mp4' })
    );
    setEnv({ GCS_BACKUP_BUCKET: 'b' });
    check('no class id means no key (and nothing to delete)', gcsBackup.objectNameFor({ file_name: 'x.mp4' }) === null);
    check('no file name means no key', gcsBackup.objectNameFor({ class_id: 1 }) === null);
    check('a null row means no key', gcsBackup.objectNameFor(null) === null);

    // A class id that is a string (the route param) must produce the SAME key
    // as the numeric one, or the delete would miss the object the hook wrote.
    check(
      'string and numeric class ids agree',
      gcsBackup.objectNameFor({ class_id: '42', file_name: 'x.mp4' }) ===
        gcsBackup.objectNameFor({ class_id: 42, file_name: 'x.mp4' })
    );

    // ── delete paths ────────────────────────────────────────────────────────
    setEnv({});
    let fetchCalls = 0;
    global.fetch = async () => { fetchCalls++; throw new Error('must not be called'); };
    const off = await gcsBackup.deleteRecording({ class_id: 42, file_name: 'x.mp4' }, 'test');
    check('with backups off, deleteRecording is a no-op', off === false && fetchCalls === 0, `fetch calls=${fetchCalls}`);

    setEnv({ GCS_BACKUP_BUCKET: 'acadynex-recordings' });

    // metadata token ok, DELETE 204
    fetchCalls = 0;
    global.fetch = async (url, opts = {}) => {
      fetchCalls++;
      if (String(url).includes('computeMetadata')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'TOKEN' }) };
      }
      check('the DELETE targets the object path',
        String(url).includes('/o/recordings%2Facadynex-class-42%2Fx.mp4') ||
        String(url).includes('/o/recordings%2Fedusuite-class-42%2Fx.mp4'), String(url));
      check('the DELETE carries the bearer token', opts.headers && opts.headers.Authorization === 'Bearer TOKEN');
      check('the DELETE uses method DELETE', opts.method === 'DELETE');
      return { ok: true, status: 204 };
    };
    check('a deleted object resolves true', (await gcsBackup.deleteRecording({ class_id: 42, file_name: 'x.mp4' }, 'test')) === true);

    // metadata token ok, DELETE 404 (already gone — still the goal)
    global.fetch = async (url) => {
      if (String(url).includes('computeMetadata')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'TOKEN' }) };
      }
      return { ok: false, status: 404 };
    };
    check('an object that is already gone still resolves true', (await gcsBackup.deleteRecording({ class_id: 42, file_name: 'x.mp4' }, 'test')) === true);

    // bucket answers 500 — must not throw, must report false
    global.fetch = async (url) => {
      if (String(url).includes('computeMetadata')) {
        return { ok: true, status: 200, json: async () => ({ access_token: 'TOKEN' }) };
      }
      return { ok: false, status: 500 };
    };
    let threw = false;
    let result = null;
    try { result = await gcsBackup.deleteRecording({ class_id: 42, file_name: 'x.mp4' }, 'test'); }
    catch (err) { threw = true; }
    check('a bucket error resolves false instead of throwing', threw === false && result === false, `threw=${threw} result=${result}`);

    // metadata server unreachable (not on GCE) — must not throw either
    global.fetch = async () => { throw new Error('ENOTFOUND 169.254.169.254'); };
    threw = false;
    try { result = await gcsBackup.deleteRecording({ class_id: 42, file_name: 'x.mp4' }, 'test'); }
    catch (err) { threw = true; }
    check('no metadata server (local dev) resolves false instead of throwing', threw === false && result === false, `threw=${threw}`);
  } finally {
    global.fetch = realFetch;
    setEnv({});
    for (const k of Object.keys(realEnv)) {
      if (!(k in process.env) && k.startsWith('GCS_')) process.env[k] = realEnv[k];
    }
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})();
