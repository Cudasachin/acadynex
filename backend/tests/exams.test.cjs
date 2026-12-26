'use strict';
/* exams.test.cjs — pure examRules checks. NO DB. Run: node backend/tests/exams.test.cjs */
const path = require('path');
const fs = require('fs');
const rules = require('../src/services/features/examRules');

let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}
console.log('exam rules:');

const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'features', 'examRules.js'), 'utf8');
check('rules file has zero require() calls', !/\brequire\s*\(/.test(src));

check('numeric exact → 1', rules.scoreNumeric('42', 42, 0) === 1);
check('numeric within tolerance → 1', rules.scoreNumeric('10.05', 10, 0.1) === 1);
check('numeric outside tolerance → 0', rules.scoreNumeric('10.5', 10, 0.1) === 0);
check('numeric blank → null', rules.scoreNumeric('', 10, 1) === null);
check('FIB case-insensitive match', rules.scoreFIB('  Bonjour ', ['bonjour', 'salut']) === true);
check('FIB mismatch → false', rules.scoreFIB('adieu', ['bonjour']) === false);
check('matching partial → 0.5', rules.scoreMatching({ a: '1', b: 'X' }, { a: '1', b: '2' }).fraction === 0.5);
check('matching full → 1', rules.scoreMatching({ a: '1' }, { a: '1' }).fraction === 1);
const rt = rules.rubricTotal([{ id: 'c1', max: 5 }, { id: 'c2', max: 5 }], { c1: 9, c2: 3 });
check('rubric clamps per criterion (5+3=8)', rt.total === 8 && rt.max === 10, JSON.stringify(rt));
check('rubric missing criterion → 0', rules.rubricTotal([{ id: 'c1', max: 4 }], {}).total === 0);
check('section meets cutoff → pass', rules.sectionVerdict(12, 12) === 'pass');
check('section below cutoff → fail', rules.sectionVerdict(11.9, 12) === 'fail');
const t = rules.serverTimer(60000, 1000000, 990000);
check('serverTimer subtracts server elapsed (50s left)', t.remainingMs === 50000 && !t.expired, JSON.stringify(t));
check('serverTimer floors at 0 + expired', (() => { const x = rules.serverTimer(5000, 2000000, 1000000); return x.remainingMs === 0 && x.expired; })());
const m = rules.autosaveMerge({ 1: { answer: 'a', updatedAt: 5 } }, { 1: { answer: 'b', updatedAt: 9 } });
check('autosave newest wins', m['1'].answer === 'b');
const m2 = rules.autosaveMerge({ 1: { answer: 'a', updatedAt: 5 } }, { 2: { answer: 'c', updatedAt: 1 } });
check('autosave keeps disjoint keys', m2['1'].answer === 'a' && m2['2'].answer === 'c');
check('flagScore clean → 100', rules.flagScore([]).score === 100);
check('flagScore one tab-switch → 94', rules.flagScore([{ event_type: 'tab_switch' }]).points === 6);
check('flagScore webcam heavier than tab', rules.flagScore([{ event_type: 'webcam_missing' }]).points > 6);

console.log(`\n${passed} passed, ${failed} failed (${passed + failed} checks)`);
process.exit(failed ? 1 : 0);
