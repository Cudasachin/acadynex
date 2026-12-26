/**
 * security-hardening-fixes.test.cjs — regression guards for the audit fixes.
 *
 * These are the small, defence-in-depth changes made during the security pass.
 * Each one closes a path where a value that *should* be a plain identifier or a
 * file inside a known directory could reach the filesystem. None of them is a
 * live exploit on the current schema, but the guards must not be removed later
 * when a column type or caller changes.
 *
 * Covered:
 *   - h5pController.deleteH5PContent rejects a non-numeric id before the
 *     render-cache directory is built from it.
 *   - server.js rejects `.` and `..` as /uploads/:filename values.
 *   - studyMaterialController clamps the unlink target to the uploads dir.
 *   - middleware/auth.js no longer carries the unused, XFF-trusting getClientIp.
 *
 * No database and no network: the pool and scope helper are replaced from the
 * module cache before the controller is required.
 *
 * Run: node tests/security-hardening-fixes.test.cjs
 */

'use strict';

const fs = require('fs');
const path = require('path');

let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

const backendRoot = path.resolve(__dirname, '..');
const src = (p) => path.join(backendRoot, 'src', p);

// ── Part A: h5p delete rejects non-numeric ids before touching the FS ───────
const dbPath = src('config/database.js');
const scopePath = src('middleware/scope.js');

let poolCalls = 0;
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: async () => { poolCalls++; return { rows: [] }; },
  },
};
require.cache[scopePath] = {
  id: scopePath,
  filename: scopePath,
  loaded: true,
  exports: {
    isPrivileged: (u) => u && (u.role === 'admin' || u.role === 'sub_admin'),
    tenantIdOf: (u) => u && u.tenant_id,
    tenantClause: () => 'hc.tenant_id = $1',
    assertSameTenant: () => ({ ok: true }),
    canAccessBatch: async () => true,
  },
};

const h5p = require('../src/controllers/h5pController');

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
  };
}

(async () => {
  for (const bad of ['..', '.', '12abc', '1;DROP TABLE h5p_contents', '1/2', '']) {
    poolCalls = 0;
    const res = makeRes();
    await h5p.deleteH5PContent(
      { params: { id: bad }, user: { id: 1, role: 'admin', tenant_id: 1 } },
      res
    );
    check(`h5p delete rejects id ${JSON.stringify(bad)} with 400`,
      res.statusCode === 400, `status=${res.statusCode}`);
    check(`h5p delete issues no query for id ${JSON.stringify(bad)}`,
      poolCalls === 0, `${poolCalls} queries`);
  }

  // ── Part B: source-level guards that must not regress ────────────────────
  const serverSrc = fs.readFileSync(src('server.js'), 'utf8');
  check('server.js /uploads rejects `.` and `..` explicitly',
    /filename === '\.' \|\| filename === '\.\.'/.test(serverSrc));

  const studySrc = fs.readFileSync(src('controllers/studyMaterialController.js'), 'utf8');
  check('studyMaterial unlink is clamped to the uploads directory',
    /uploadsDir/.test(studySrc) && /startsWith\(uploadsDir \+ path\.sep\)/.test(studySrc));

  const authSrc = fs.readFileSync(src('middleware/auth.js'), 'utf8');
  check('middleware/auth.js no longer defines the dead getClientIp helper',
    !/function\s+getClientIp\s*\(/.test(authSrc));
  check('middleware/auth.js no longer parses x-forwarded-for itself',
    !/x-forwarded-for/i.test(authSrc));

  console.log(`\n${failed ? 'FAILED' : 'PASSED'}: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('Harness crashed:', err);
  process.exit(1);
});
