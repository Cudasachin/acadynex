/**
 * no-fail-open-requires.test.cjs — F-44.
 *
 * Optional feature modules were loaded inside try/catch and replaced with
 * no-ops. If `featureFlags` failed to load, `flagCheck` silently became
 * "allow"; if `auditLog` failed to load, exams stopped being audited. That is
 * a silent control failure, not resilience. Required modules must load at
 * require time so a broken deploy crashes loudly instead of degrading.
 *
 * `routes/files.js` is the exception: it lazy-loads `recordingController` to
 * avoid a require cycle, but its failure branch must fail CLOSED for every
 * caller (503), never grant privileged users an unindexed recording.
 *
 * Run: node tests/no-fail-open-requires.test.cjs
 */

'use strict';

const fs = require('fs');
const path = require('path');

let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed += 1; console.log(`  ok ${label}`); }
  else { failed += 1; console.log(`  FAIL ${label}${detail ? ` - ${detail}` : ''}`); }
}

const src = path.resolve(__dirname, '..', 'src');
function read(rel) { return fs.readFileSync(path.join(src, ...rel.split('/')), 'utf8'); }

const files = {
  exams: read('routes/exams.js'),
  subscriptions: read('routes/subscriptions.js'),
  comms: read('services/commsEngine.js'),
  files: read('routes/files.js'),
};

console.log('\n=== No fail-open optional requires (F-44) ===\n');

for (const [name, text] of Object.entries(files)) {
  check(`${name}: no "fail open" no-op fallback`,
    !/fail open|fail-open|\/\* noop \*\/|\/\* transport absent \*\/|\/\* fail open until flags land \*\//i.test(text));
}

check('exams.js requires featureFlags at module load',
  /const\s+\{\s*requireFlag\s*\}\s*=\s*require\('\.\.\/services\/featureFlags'\)/.test(files.exams));
check('exams.js requires auditLog at module load',
  /const\s+\{\s*auditLog\s*\}\s*=\s*require\('\.\.\/services\/auditLog'\)/.test(files.exams));
check('subscriptions.js requires featureFlags at module load',
  /const\s+\{\s*requireFlag\s*\}\s*=\s*require\('\.\.\/services\/featureFlags'\)/.test(files.subscriptions));
check('commsEngine.js requires emailService at module load',
  /const\s+emailService\s*=\s*require\('\.\/emailService'\)/.test(files.comms));
check('commsEngine.js requires whatsappService at module load',
  /const\s+whatsappService\s*=\s*require\('\.\/whatsappService'\)/.test(files.comms));
check('commsEngine.js requires notificationService at module load',
  /const\s+notificationService\s*=\s*require\('\.\/notificationService'\)/.test(files.comms));

check('files.js exposes AUTHZ_UNAVAILABLE when authorization cannot load',
  /AUTHZ_UNAVAILABLE/.test(files.files));
// Scope this to the recordingController catch. An earlier DB-lookup catch
// deliberately returns unindexed:true for privileged users; that is not an
// authorization-module failure.
const authzCatch = (files.files.split('recordingController unavailable')[1] || '').slice(0, 600);
check('files.js does not grant privileged callers during an authz failure',
  !/ok:\s*true,\s*unindexed:\s*true/.test(authzCatch));

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} ${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
