/**
 * routes-load.test.cjs — every Express route file must load without throwing.
 *
 * Route paths compile at require time (path-to-regexp), so a bad path takes
 * down the whole backend at boot — exactly what happened with an Express 4
 * wildcard on the Express 5 router. Parsing alone (verify-tree) cannot catch
 * it; requiring the modules can. No database, no network, no server listen.
 *
 * Run: node tests/routes-load.test.cjs
 */

'use strict';

const fs = require('fs');
const path = require('path');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ FAIL: ${name}${detail ? ` (${detail})` : ''}`); }
}

const dir = path.join(__dirname, '..', 'src', 'routes');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
check('route directory is readable', files.length > 0);

for (const file of files) {
  try {
    const router = require(path.join(dir, file));
    const isRouter = Boolean(router && (typeof router === 'function' || typeof router.use === 'function' || typeof router.handle === 'function'));
    check(`${file} loads and exports a router`, isRouter);
  } catch (error) {
    check(`${file} loads and exports a router`, false, error.message.split('\n')[0]);
  }
}

console.log(`\n${passed} passed, ${failed} failed`);

// Loading the route modules can open long-lived handles (DB pools, Redis
// clients, intervals) as a side effect of their imports. This test only checks
// that the files load, so exit explicitly instead of waiting for those handles
// and stalling the chained `npm test`.
process.exit(failed > 0 ? 1 : 0);
