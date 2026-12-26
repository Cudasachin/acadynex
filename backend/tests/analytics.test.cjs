'use strict';

/**
 * analytics.test.cjs — pure institute-level maths.
 *
 * NO DATABASE, BY DESIGN: analyticsRules.js has zero requires (asserted
 * below), so importing it cannot touch pg. Run: node backend/tests/analytics.test.cjs
 */

const path = require('path');
const fs = require('fs');
const rules = require('../src/services/features/analyticsRules');

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

console.log('analytics rules:');

// 1. no requires at all → cannot touch the database
const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'features', 'analyticsRules.js'), 'utf8');
check('rules file has zero require() calls', !/\brequire\s*\(/.test(src));

// 2-3. retention / churn
check('retention 80/100 → 80', rules.retentionRate(80, 100) === 80);
check('retention empty cohort → null', rules.retentionRate(0, 0) === null);
check('churn 25/100 → 25', rules.churnRate(25, 100) === 25);

// 4-5. LTV
check('ltv 1000 @25% churn → 4000', rules.ltv(1000, 25) === 4000, String(rules.ltv(1000, 25)));
check('ltv zero revenue → 0', rules.ltv(0, 25) === 0);
check('ltv explicit 6mo → 6000', rules.ltv(1000, 99, 6) === 6000);

// 6. utilization
check('utilization 30/100 → 30', rules.utilizationPct(30, 100) === 30);
check('utilization zero capacity → null', rules.utilizationPct(5, 0) === null);

// 7. completion clamps + averages
check('completion [100,50,0] → 50', rules.completionPct([100, 50, 0]) === 50);
check('completion [] → null', rules.completionPct([]) === null);

// 8. sparkline keeps endpoints
const pts = Array.from({ length: 100 }, (_, i) => ({ bucket: `d${i}`, value: i }));
const sp = rules.sparkline(pts, 10);
check('sparkline 100→10 keeps first+last', sp.length === 10 && sp[0].value === 0 && sp[9].value === 99);

// 9. CSV escaping
check('csv quotes commas+quotes', rules.csvEscape('a,"b"') === '"a,""b"""');
const csv = rules.toCsv([{ key: 'a', header: 'A' }], [{ a: 'x,y' }]);
check('toCsv header+quoted row', csv === 'A\r\n"x,y"\r\n', JSON.stringify(csv));

// 10. pagination clamps
const pg = rules.paginate({ page: -3, limit: 9999 }, { maxLimit: 200 });
check('paginate clamps page≥1, limit≤max', pg.page === 1 && pg.limit === 200 && pg.offset === 0);

// 11. weakScore / teacherScore
check('weakScore 90% acc → low', rules.weakScore(90, 50) < 20, String(rules.weakScore(90, 50)));
check('weakScore 20% acc → high', rules.weakScore(20, 50) > 60);
check('teacherScore attendance-only works', rules.teacherScore({ attendancePct: 80 }) === 80);
check('teacherScore empty → null', rules.teacherScore({}) === null);

console.log(`\n${passed} passed, ${failed} failed (${passed + failed} checks)`);
process.exit(failed ? 1 : 0);
