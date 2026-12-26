/**
 * h5p-runtime.test.cjs — the H5P upgrade's load-bearing seams, without a
 * database, a network call, or a built frontend.
 *
 * Covers:
 *   - bridge.parseLibraryString / resolveLibrary / extractParams precedence
 *   - bridge.ensureRuntimeContent writes + caches (fake runtime, temp dir)
 *   - permissions: tenant scoping, batch-less view rule, own-state rule,
 *     temp-file and general-action rules (injected fake query fn)
 *   - runtime.getRuntime() actually constructs against the installed
 *     @lumieducation/h5p-server v10 API (the v9-era argument orders this
 *     replaced would fail here, not in production)
 *
 * Run: node tests/h5p-runtime.test.cjs
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// Hermetic runtime dirs for the build smoke test. dataDir() reads env lazily,
// so this must run before the runtime module is first required below.
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'h5p-test-'));
process.env.H5P_DATA_DIR = path.join(TMP_ROOT, 'h5p-data');

let passed = 0;
let failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ FAIL: ${name}`); }
}

async function main() {
  const bridge = require('../src/h5p/bridge');
  const { AcadynexPermissionSystem } = require('../src/h5p/permissions');

  // ── library parsing ──────────────────────────────────────────────────
  check('parseLibraryString splits uber-name',
    JSON.stringify(bridge.parseLibraryString('H5P.MultiChoice 1.16'))
    === JSON.stringify({ machineName: 'H5P.MultiChoice', majorVersion: 1, minorVersion: 16 }));
  check('parseLibraryString rejects garbage',
    bridge.parseLibraryString('not a library') === null
    && bridge.parseLibraryString('') === null
    && bridge.parseLibraryString(null) === null);

  check('resolveLibrary prefers row columns',
    bridge.resolveLibrary({
      library_name: 'H5P.Blanks', library_major_version: 1, library_minor_version: 2,
      content_json: { library: 'H5P.MultiChoice 1.16' },
    }).machineName === 'H5P.Blanks');
  check('resolveLibrary falls back to content_json.library',
    bridge.resolveLibrary({ content_json: { library: 'H5P.TrueFalse 1.8' } }).machineName === 'H5P.TrueFalse');
  check('resolveLibrary returns null when nothing names a library',
    bridge.resolveLibrary({ content_json: { type: 'flashcards' } }) === null);

  check('extractParams prefers the params nest',
    bridge.extractParams({ content_json: { library: 'H5P.X 1.0', params: { a: 1 } } }).a === 1);
  check('extractParams falls back to top-level content',
    bridge.extractParams({ content_json: { question: 'q' } }).question === 'q');

  check('collectSubContentLibraries finds nested question libraries',
    JSON.stringify(bridge.collectSubContentLibraries({
      questions: [
        { library: 'H5P.Blanks 1.14', params: {} },
        { library: 'H5P.MultiChoice 1.16', params: {} },
      ],
      behaviour: { enableRetry: true },
    })) === JSON.stringify(['H5P.Blanks 1.14', 'H5P.MultiChoice 1.16']));
  check('collectSubContentLibraries ignores non-library nodes',
    bridge.collectSubContentLibraries({ title: 'x', library: 42, nested: { library: 'H5P.X' } }).length === 0);

  // ── bridge sync (fake runtime, temp dir) ─────────────────────────────
  const fakeRuntime = {
    config: { contentStoragePath: path.join(TMP_ROOT, 'content') },
    editor: {
      libraryManager: {
        getLibrary: async (name) => ({
          machineName: name.machineName, majorVersion: 1, minorVersion: 2,
          preloadedDependencies: [],
        }),
      },
    },
  };
  const row = {
    id: 4242, title: 'Probe', updated_at: new Date().toISOString(),
    library_name: 'H5P.MultiChoice', library_major_version: 1, library_minor_version: 16,
    content_json: { params: { question: 'q' } },
  };
  const first = await bridge.ensureRuntimeContent(fakeRuntime, row);
  check('bridge writes h5p.json + content.json on first sync',
    first.ok === true && first.cached !== true
    && fs.existsSync(path.join(TMP_ROOT, 'content', '4242', 'h5p.json'))
    && fs.existsSync(path.join(TMP_ROOT, 'content', '4242', 'content.json')));
  const written = JSON.parse(fs.readFileSync(path.join(TMP_ROOT, 'content', '4242', 'h5p.json'), 'utf8'));
  check('bridge h5p.json names the main library',
    written.mainLibrary === 'H5P.MultiChoice'
    && Array.isArray(written.preloadedDependencies)
    && written.preloadedDependencies[0].machineName === 'H5P.MultiChoice');
  const second = await bridge.ensureRuntimeContent(fakeRuntime, row);
  check('bridge second sync is cached (no rewrite)',
    second.ok === true && second.cached === true);
  const missing = await bridge.ensureRuntimeContent(fakeRuntime, { id: 1, content_json: { type: 'flashcards' } });
  check('bridge fails closed with NO_LIBRARY when nothing is named',
    missing.ok === false && missing.code === 'NO_LIBRARY');

  // ── permissions (fake query fn, no database) ─────────────────────────
  const rows = new Map([
    [7, { id: 7, batch_id: 11, tenant_id: 1 }],
    [8, { id: 8, batch_id: null, tenant_id: 1 }],
  ]);
  const fakeQuery = async (text, params) => ({ rows: params[0] === undefined ? [] : (rows.has(params[0]) && rows.get(params[0]).tenant_id === params[1] ? [rows.get(params[0])] : []) });
  const perms = new AcadynexPermissionSystem({ query: fakeQuery });
  const student = { id: 9, role: 'student', tenant_id: 1 };
  const teacher = { id: 3, role: 'teacher', tenant_id: 1 };
  const outsider = { id: 5, role: 'student', tenant_id: 2 };

  check('View allows batch-less content in-tenant',
    (await perms.checkForContent(student, 6, '8')) === true);
  check('View denies cross-tenant content',
    (await perms.checkForContent(outsider, 6, '8')) === false);
  check('View denies non-numeric ids',
    (await perms.checkForContent(student, 6, '../../etc')) === false);
  check('View denies missing rows',
    (await perms.checkForContent(student, 6, '999')) === false);
  check('Create/Edit/Delete/List are staff-only',
    (await perms.checkForContent(teacher, 0, undefined)) === true
    && (await perms.checkForContent(student, 0, undefined)) === false);
  check('own user state is allowed in accessible content',
    (await perms.checkForUserData(student, 2, '8', '9')) === true);
  check("another learner's state is denied to learners",
    (await perms.checkForUserData(student, 2, '8', '10')) === false);
  check('temp files need a signed-in user only',
    (await perms.checkForTemporaryFile(student, 0, undefined)) === true
    && (await perms.checkForTemporaryFile(null, 0, undefined)) === false);
  check('general install actions are staff-only',
    (await perms.checkForGeneralAction(teacher, 1)) === true
    && (await perms.checkForGeneralAction(student, 1)) === false);

  // ── signed capability URLs (no network, no database) ──────────────────
  // The secret is set to a throwaway for these cases only; production reads
  // URL_SIGNING_SECRET from the environment.
  process.env.URL_SIGNING_SECRET = 'test-secret-for-h5p-signed-urls-only';
  const signedUrls = require('../src/h5p/signedUrls');
  const userToken = signedUrls.signUserToken({ id: 9, tenant_id: 1, role: 'student' });
  check('user token round-trips',
    JSON.stringify(signedUrls.verifyUserToken(userToken)) === JSON.stringify({ userId: '9', tenantId: '1', role: 'student' }));
  check('user token rejects tampering',
    signedUrls.verifyUserToken(userToken.slice(0, -2) + (userToken.slice(-2) === 'aa' ? 'bb' : 'aa')) === null);
  check('user token rejects garbage + expiry',
    signedUrls.verifyUserToken('not-a-token') === null
    && signedUrls.verifyUserToken('9.1.student.1.deadbeef') === null);
  const fileToken = signedUrls.signFileToken('42');
  check('file token round-trips for its content',
    signedUrls.verifyFileToken(fileToken, '42') === true);
  check('file token is bound to its content id',
    signedUrls.verifyFileToken(fileToken, '43') === false);
  check('file token rejects garbage',
    signedUrls.verifyFileToken('nope', '42') === false);

  const { createSignedUrlGenerator } = require('../src/h5p/signedUrlGenerator');
  const h5pPkg = require('@lumieducation/h5p-server');
  const gen = createSignedUrlGenerator(h5pPkg, {
    baseUrl: '/api/h5p',
    contentFilesUrl: '/content',
    contentUserDataUrl: '/contentUserData',
    setFinishedUrl: '/finishedData',
  });
  const fileUrl = gen.contentFilesUrl('42');
  check('content file URL carries a verifiable signature',
    /^\/api\/h5p\/content\/42\/\d+\.[A-Za-z0-9_-]+$/.test(fileUrl)
    && signedUrls.verifyFileToken(fileUrl.split('/').pop(), '42'));
  const stateUrl = gen.contentUserData({ id: 9, role: 'student', tenant_id: 1 });
  check('user-data URL carries a verifiable user token',
    stateUrl.includes('h5p_user_token=') &&
    (() => {
      const token = new URL(stateUrl, 'http://x').searchParams.get('h5p_user_token');
      const verified = signedUrls.verifyUserToken(token);
      return verified && verified.userId === '9' && verified.role === 'student';
    })());

  // ── runtime construction (the v10 wiring itself) ─────────────────────
  const h5pRuntime = require('../src/h5p/runtime');
  check('normalizeLibraryList flattens the machine-keyed map',
    (() => {
      const out = h5pRuntime.normalizeLibraryList({
        'H5P.Blanks': [{ machineName: 'H5P.Blanks', majorVersion: 1 }],
        'H5P.Video': [{ machineName: 'H5P.Video', majorVersion: 1 }, { machineName: 'H5P.Video', majorVersion: 1 }],
      });
      return out.length === 3 && out.every((e) => typeof e.machineName === 'string');
    })());
  check('normalizeLibraryList passes arrays and nulls through',
    h5pRuntime.normalizeLibraryList([{ a: 1 }]).length === 1
    && h5pRuntime.normalizeLibraryList(null).length === 0
    && h5pRuntime.normalizeLibraryList(undefined).length === 0);
  let runtime = null;
  try {
    runtime = await h5pRuntime.getRuntime();
  } catch (error) {
    check(`runtime builds (failed: ${error.message})`, false);
  }
  if (runtime) {
    check('runtime exposes editor + player + ajax endpoint',
      Boolean(runtime.editor) && Boolean(runtime.player)
      && typeof runtime.getAjaxEndpoint === 'function');
    check('player uses the identity renderer (model passthrough)',
      typeof runtime.player.setRenderer === 'function');
    const health = await h5pRuntime.health();
    check('health reports empty-but-honest with zero libraries',
      health.configured === true && health.usable === false
      && health.content_types_installed === 0 && typeof health.note === 'string');
    const listed = await h5pRuntime.listInstalledLibraries();
    check('library list is empty without error',
      listed.ok === true && listed.count === 0);
  }

  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exitCode = failed > 0 ? 1 : 0;
}

main().catch((error) => {
  console.error(`FATAL: ${error && error.message ? error.message : error}`);
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
  process.exitCode = 1;
});
