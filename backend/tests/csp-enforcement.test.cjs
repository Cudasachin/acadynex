/**
 * csp-enforcement.test.cjs — SEC-003 / F-45.
 *
 * The product shipped a report-only CSP, so a stored-XSS that got past
 * sanitizeHtml still executed. This test pins the enforcement decision:
 *
 *  - production defaults to an ENFORCING Content-Security-Policy;
 *  - script-src has no 'unsafe-inline' and no long-lived inline hashes;
 *  - the one legitimate inline script (theme bootstrap) is an external file;
 *  - every nginx vhost emits the enforcing header, not Report-Only.
 *
 * Run: node tests/csp-enforcement.test.cjs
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

const root = path.resolve(__dirname, '..', '..');
const backendRoot = path.resolve(__dirname, '..');

function withEnv(env, fn) {
  const keys = Object.keys(env);
  const saved = keys.map((k) => [k, process.env[k]]);
  keys.forEach((k) => { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; });
  try { return fn(); } finally { saved.forEach(([k, v]) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; }); }
}

let sec = null;
try { sec = require(path.join(backendRoot, 'src', 'middleware', 'security.js')); } catch (err) {
  console.log(`\n  (security middleware not loadable: ${err.message})\n`);
}

console.log('\n=== CSP enforcement (SEC-003 / F-45) ===\n');

check('security middleware exports cspReportOnly', sec && typeof sec.cspReportOnly === 'function');
check('security middleware exports buildCspDirectives', sec && typeof sec.buildCspDirectives === 'function');

if (sec && typeof sec.cspReportOnly === 'function') {
  withEnv({ NODE_ENV: 'production', CSP_ENABLED: undefined, CSP_REPORT_ONLY: undefined }, () => {
    check('production defaults to ENFORCING CSP', sec.cspReportOnly() === false);
  });
  withEnv({ NODE_ENV: 'development', CSP_ENABLED: 'true', CSP_REPORT_ONLY: undefined }, () => {
    check('an explicitly enabled CSP outside production is enforcing', sec.cspReportOnly() === false);
  });
  withEnv({ NODE_ENV: 'production', CSP_REPORT_ONLY: 'true' }, () => {
    check('CSP_REPORT_ONLY=true remains an explicit escape hatch', sec.cspReportOnly() === true);
  });
}

if (sec && typeof sec.buildCspDirectives === 'function') {
  const d = sec.buildCspDirectives();
  const scriptSrc = (d.scriptSrc || []).join(' ');
  check("script-src keeps 'self'", /'self'/.test(scriptSrc));
  check("script-src has no 'unsafe-inline'", !/'unsafe-inline'/.test(scriptSrc));
  check('script-src has no inline sha256 hashes', !/'sha256-/.test(scriptSrc));
  check("object-src is 'none'", (d.objectSrc || []).join(' ') === "'none'");
  check("base-uri is 'self'", (d.baseUri || []).join(' ') === "'self'");
}

const indexHtml = fs.readFileSync(path.join(root, 'frontend', 'index.html'), 'utf8');
const inlineScript = /<script(?![^>]*\bsrc=)[^>]*>/i.exec(indexHtml);
check('index.html has no inline <script> block', inlineScript === null, inlineScript && inlineScript[0]);
check('the theme bootstrap lives in public/theme-init.js',
  fs.existsSync(path.join(root, 'frontend', 'public', 'theme-init.js')));
check('index.html loads the theme bootstrap externally',
  /<script\s+src="\/theme-init\.js"><\/script>/i.test(indexHtml));

// The Acadynex copy ships the SPA config; production vhosts live at the
// monorepo root (deployment config, deliberately not copied). Check every
// vhost that IS present rather than requiring a missing deployment file.
const nginxDir = path.join(root, 'nginx');
const vhosts = ['frontend/nginx.conf'];
if (fs.existsSync(nginxDir)) {
  for (const name of fs.readdirSync(nginxDir).filter((n) => n.endsWith('.conf')).sort()) {
    vhosts.push(`nginx/${name}`);
  }
} else {
  console.log('  (no Acadynex/nginx vhosts in this copy — skipped deployment vhost checks)');
}
for (const rel of vhosts) {
  const conf = fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8');
  check(`${rel} has no Report-Only CSP`, !/Content-Security-Policy-Report-Only/i.test(conf));
  check(`${rel} emits an enforcing CSP`, /add_header\s+Content-Security-Policy\s+"/i.test(conf));
  check(`${rel} script-src has no 'unsafe-inline'`,
    !/script-src[^;]*'unsafe-inline'/i.test(conf));
}

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} ${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
