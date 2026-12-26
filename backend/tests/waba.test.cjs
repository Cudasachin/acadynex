'use strict';

// waba: pure sender-number normalisation. No DB, no socket.
const { normalizeSender } = require('../src/services/waBridge');
const { maskApiKey } = require('../src/services/aiProvider');

let passed = 0;
let failed = 0;
function check(label, cond, detail) {
  if (cond) { passed += 1; console.log(`  ✓ ${label}`); }
  else { failed += 1; console.log(`  ✗ ${label} — ${detail}`); }
}

let r = normalizeSender('8595623713');
check('10-digit defaults to 91', r.ok && r.digits === '918595623713', JSON.stringify(r));
r = normalizeSender('+91 85956 23713');
check('spaces and plus stripped', r.ok && r.digits === '918595623713', JSON.stringify(r));
r = normalizeSender('14155552671');
check('non-IN passes through', r.ok && r.digits === '14155552671', JSON.stringify(r));
r = normalizeSender('123');
check('short rejected', !r.ok, JSON.stringify(r));
r = normalizeSender('');
check('empty rejected', !r.ok, JSON.stringify(r));

check('mask keeps head+tail', maskApiKey('sk-abcdef123456') === 'sk-…3456', maskApiKey('sk-abcdef123456'));
check('mask short is opaque', maskApiKey('short') === '••••', maskApiKey('short'));
check('mask empty is empty', maskApiKey('') === '', JSON.stringify(maskApiKey('')));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
