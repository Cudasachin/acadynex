/**
 * progress.test.cjs — pure progress/voice/training rules. NO database.
 * Covers CEFR order/compare/next, milestone %, pronunciation bands, training
 * pass mark, stub scorer (deterministic + labeled), audio-path validation,
 * and flag keys. Requires ONLY progressRules.js.
 * Run: node backend/tests/progress.test.cjs
 */

'use strict';

const {
  FLAGS,
  CEFR_ORDER,
  normalizeCefr,
  compareCefr,
  nextCefr,
  sortLevelRows,
  milestonePct,
  pronunciationBand,
  TRAINING_PASS_MARK,
  trainingPassed,
  isAudioPath,
  stubPronunciationScore,
} = require('../src/services/features/progressRules');

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n=== progress: CEFR ===\n');
check('order is A1..C2 (6 levels)',
  CEFR_ORDER.length === 6 && CEFR_ORDER[0] === 'A1' && CEFR_ORDER[5] === 'C2', CEFR_ORDER.join(','));
check('normalize trims/lowercases, rejects junk',
  normalizeCefr(' b2 ') === 'B2' && normalizeCefr('xx') === null && normalizeCefr(null) === null);
check('compare: A1<B2, B1=B1, unknown sorts last',
  compareCefr('A1', 'B2') === -1 && compareCefr('B1', 'b1') === 0 && compareCefr('C2', 'ZZ') === -1);
check('next: B1→B2, C2→null, junk→null',
  nextCefr('B1') === 'B2' && nextCefr('C2') === null && nextCefr('nope') === null);
check('sortLevelRows orders by CEFR then sort',
  (() => {
    const out = sortLevelRows([
      { id: 1, cefr: 'B2', sort: 0 }, { id: 2, cefr: 'A1', sort: 9 }, { id: 3, cefr: 'A1', sort: 1 },
    ]);
    return out.map((r) => r.id).join(',') === '3,2,1';
  })());

console.log('\n=== progress: milestones + bands + pass mark ===\n');
check('milestonePct: 3/4=75, empty=0, over-clamped to 100',
  milestonePct(3, 4) === 75 && milestonePct(0, 0) === 0 && milestonePct(9, 4) === 100);
check('bands hit at boundaries (90/75/60/40/0)',
  pronunciationBand(95).band === 'excellent' && pronunciationBand(75).band === 'good'
    && pronunciationBand(60).band === 'fair' && pronunciationBand(40).band === 'developing'
    && pronunciationBand(0).band === 'needs-practice');
check('band rejects out-of-range/NaN',
  pronunciationBand(101) === null && pronunciationBand(-1) === null && pronunciationBand('x') === null);
check('pass mark 60: 60 passes, 59.99 fails',
  TRAINING_PASS_MARK === 60 && trainingPassed(60) === true && trainingPassed(59.99) === false);

console.log('\n=== progress: voice stub + audio path + flags ===\n');
check('stub scorer deterministic for same input',
  (() => {
    const a = stubPronunciationScore('hello world', 'a/b.mp3');
    const b = stubPronunciationScore('hello world', 'a/b.mp3');
    return a.score === b.score && a.provider === 'stub';
  })());
check('stub scorer in 55..97, 2dp, clearly labeled stub',
  (() => {
    const s = stubPronunciationScore('the quick fox', 'x.wav');
    return s.score >= 55 && s.score <= 97 && /^\d+\.\d{2}$/.test(String(s.score))
      && s.provider === 'stub' && s.detail && s.detail.stub === true;
  })());
check('stub scorer stable on empty input (no crash)',
  (() => {
    const s = stubPronunciationScore('', null);
    return Number.isFinite(s.score) && s.provider === 'stub';
  })());
check('isAudioPath accepts audio exts, rejects exe/empty/traversal/non-string',
  isAudioPath('u/12/att.webm') && isAudioPath('A.M4A')
    && !isAudioPath('evil.exe') && !isAudioPath('') && !isAudioPath('../x.mp3') && !isAudioPath(42));
check('flags: path=learn.gamify, voice=learn.voice',
  FLAGS.PATH === 'learn.gamify' && FLAGS.VOICE === 'learn.voice', JSON.stringify(FLAGS));
check('full CEFR chain A1→C2 is 5 steps',
  (() => { let c = 'A1'; let n = 0; while (nextCefr(c)) { c = nextCefr(c); n++; } return c === 'C2' && n === 5; })());

console.log(`\n${passed} passed, ${failed} failed (${passed + failed} checks)\n`);
process.exit(failed ? 1 : 0);
