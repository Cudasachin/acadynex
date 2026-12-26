/**
 * migrate.test.cjs — MIGRATION-TOOLS + NCRF + DRM pure rules. NO database.
 * Requires importRules (pure) + inline rules from ncrf/drm services with the
 * pg pool stubbed (same pattern as bulk-import-parser.test.cjs).
 * Run: node backend/tests/migrate.test.cjs
 */

'use strict';

const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');
require.cache[dbPath] = {
  id: dbPath, filename: dbPath, loaded: true,
  exports: {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release() {} }),
    release: () => {}, on: () => {},
  },
};

const imp = require('../src/services/features/importRules');
const ncrf = require('../src/services/ncrfService');
const drm = require('../src/services/drmService');

let passed = 0;
let failed = 0;
function check(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n=== migrate: import profiles + CSV ===\n');
check('three profiles (outschool/skool/teachmint)',
  imp.listProfiles().length === 3 && !!imp.getProfile('Skool'));
check('unknown source is null', imp.getProfile('udemy') === null);
check('flags pinned',
  imp.FLAG === 'tools.importers' && ncrf.FLAG === 'certs.ncrf' && drm.FLAG === 'media.drm');
{
  const rows = imp.parseCsv('name,email\r\n"Fernando D\'Souza",f@example.com\r\n');
  check('apostrophe stays one field', rows[1][0] === "Fernando D'Souza");
  const bom = imp.parseCsv('\ufeffname,email\r\nAna,a@example.com\r\n');
  check('BOM stripped from first header', bom[0][0] === 'name');
}

console.log('\n=== migrate: mapping + validation + rollback ===\n');
{
  const p = imp.getProfile('outschool');
  const mapped = imp.mapRow({ 'Student Name': 'Ana', 'Guardian Email': 'ANA@x.com', Class: 'B1' }, p);
  check('outschool guardian email maps to email', mapped.email === 'ANA@x.com' && mapped.batch === 'B1');
  check('bad email rejected', imp.validateRow({ name: 'A', email: 'nope' }, 2).isValid === false);
  check('missing name rejected', imp.validateRow({ name: '', email: 'a@b.co' }, 2).isValid === false);
  const v = imp.validateRows([
    { name: 'A', email: 'a@b.co' }, { name: 'B', email: 'A@B.CO' },
  ]);
  check('duplicate email flagged case-insensitively', v.errors.length === 1 && /duplicate/i.test(v.errors[0]));
  let threw = null;
  try { imp.validateRows(new Array(imp.MAX_ROWS + 1).fill({ name: 'x', email: 'x@y.co' })); } catch (e) { threw = e; }
  check('row limit enforced', !!threw);
  const rb = imp.buildRollbackPlan('users', [1, 'x', -2, 3]);
  check('rollback plan keeps positive ints only', rb.ids.join(',') === '1,3' && rb.table === 'users');
  const rep = imp.dryRunReport({ total: 2, valid: [{ }], errors: ['e1'] }, 'skool');
  check('dry-run report counts valid/invalid', rep.valid === 1 && rep.invalid === 1 && rep.ok === false);
}

console.log('\n=== migrate: ncrf + drm rules ===\n');
check('credits 2dp + range', ncrf.normalizeCredits('12.345') === 12.35 && ncrf.normalizeCredits(501) === null && ncrf.normalizeCredits(-1) === null);
check('levels 1-8 (+Level N) ok, 9 bad', ncrf.isValidLevel('Level 3') === true && ncrf.isValidLevel('9') === false);
check('transfer blocked when already moved', ncrf.canTransfer({ transferred_to: 'X' }, 'Y') === false && ncrf.canTransfer({}, 'AB') === true);
check('policy defaults max=2, clamps 1..10',
  drm.normalizePolicy({}).max_devices === 2 && drm.normalizePolicy({ max_devices: 99 }).max_devices === 10);
check('over-cap denied', drm.isAllowed({ max_devices: 2 }, 3).reason === 'DEVICE_LIMIT');
check('web-block denies web, allows app',
  drm.isAllowed({ block_web: true }, 1, { isWeb: true }).ok === false
  && drm.isAllowed({ block_web: true }, 1, { isWeb: false }).ok === true);

console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
