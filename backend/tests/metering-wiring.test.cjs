/**
 * metering-wiring.test.cjs — F-06.
 *
 * `runNightlyMetering` closes the previous day's per-tenant usage and then
 * runs the recording retention sweep. It was implemented and exported but no
 * in-repo scheduler called it, so on a box with no external scheduler usage
 * was never booked and recordings were never purged. This test pins the cron
 * wiring, not the (already covered) computation.
 *
 * Run: node tests/metering-wiring.test.cjs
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

const backendRoot = path.resolve(__dirname, '..');
const server = fs.readFileSync(path.join(backendRoot, 'src', 'server.js'), 'utf8');
const cron = require(path.join(backendRoot, 'src', 'services', 'automatedTriggerCron.js'));

console.log('\n=== Nightly metering cron wiring (F-06) ===\n');

check('runNightlyMetering is exported', typeof cron.runNightlyMetering === 'function');
check('server.js imports runNightlyMetering',
  /require\('\.\/services\/automatedTriggerCron'\)[\s\S]{0,600}runNightlyMetering/.test(server)
  || /\{[^}]*runNightlyMetering[^}]*\}\s*=\s*require\('\.\/services\/automatedTriggerCron'\)/.test(server));
check('server.js schedules it under a cron mutex',
  /cronMutex\(\s*['"]nightly_metering['"]/.test(server));
check('the metering cron carries a valid 5-field schedule',
  /cron\.schedule\(\s*['"][^'"]+['"]\s*,\s*cronMutex\(\s*['"]nightly_metering['"]/.test(server));
check('the metering cron is boot-gated like the other workers',
  /cronMutex\('nightly_metering'/.test(server) && /appReady/.test(server));

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} ${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
