'use strict';
/* examRoutes.test.cjs — route-load test only. NO DB. Run: node backend/tests/examRoutes.test.cjs */
let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}
function routesOf(r) {
  return (r.stack || []).filter((l) => l.route).map((l) => `${Object.keys(l.route.methods).join(',').toUpperCase()} ${l.route.path}`);
}

let exams;
let proctoring;
try { exams = require('../src/routes/exams'); check('exams router loads', !!exams); }
catch (e) { check('exams router loads', false, e.message.split('\n')[0]); }
try { proctoring = require('../src/routes/proctoring'); check('proctoring router loads', !!proctoring); }
catch (e) { check('proctoring router loads', false, e.message.split('\n')[0]); }

const eRoutes = exams ? routesOf(exams) : [];
const pRoutes = proctoring ? routesOf(proctoring) : [];
check('exams route count > 0', eRoutes.length > 0, `${eRoutes.length}`);
check('proctoring route count > 0', pRoutes.length > 0, `${pRoutes.length}`);
check('exams has sections CRUD', eRoutes.some((s) => s.includes('/sections')));
check('exams has questions create', eRoutes.some((s) => s.includes('/questions')));
check('exams has attempts start/autosave/grade', eRoutes.some((s) => s.includes('/attempts/start')) && eRoutes.some((s) => s.includes('autosave')) && eRoutes.some((s) => s.includes('grade')));
check('exams has simulator scaffold', eRoutes.some((s) => s.includes('/presets/')));
check('proctoring has consent', pRoutes.some((s) => s.includes('/consent')));
check('proctoring has events ingest', pRoutes.some((s) => s.includes('/events')));
check('proctoring has live feed', pRoutes.some((s) => s.includes('/live/')));
check('proctoring has attempt flags', pRoutes.some((s) => s.includes('/attempt/')));

console.log(`\nexams: ${eRoutes.length} routes | proctoring: ${pRoutes.length} routes`);
console.log(`${passed} passed, ${failed} failed (${passed + failed} checks)`);
process.exit(failed ? 1 : 0);
