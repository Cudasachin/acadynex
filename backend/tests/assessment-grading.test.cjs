/**
 * assessment-grading.test.cjs — the marking core and the answer-key firewall.
 *
 * These are the two things in the new assessment module that must never be
 * wrong or leak: how marks (including negative marking) are computed, and what
 * a student is allowed to receive. Both are pure, so no database is involved.
 *
 * Run: node tests/assessment-grading.test.cjs
 */

'use strict';

const path = require('path');

// The controller only needs `pg` at call time, but it does require the pool at
// module load — stub it the way the other tests do.
const dbPath = path.join(path.resolve(__dirname, '..'), 'src', 'config', 'database.js');
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: async () => ({ rows: [] }),
    connect: async () => ({ query: async () => ({ rows: [] }), release: () => {} }),
  },
};

const { _internals } = require('../src/controllers/assessmentController');
const { scoreResponses, validateQuestionPayload, sameIndexSet, studentViewOfQuestion, makeRng, shuffledCopy } = _internals;

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

const q = (over = {}) => ({
  id: 1,
  options: [{ text: 'a' }, { text: 'b' }, { text: 'c' }, { text: 'd' }],
  correct_options: [1],
  answer_type: 'single',
  marks: '4.00',
  negative_marks: '1.00',
  ...over,
});

const policy = { defaultMarks: '4.00', defaultNegative: '1.00', partialCreditForMultiple: false };

console.log('\nMarking: single-correct with negative marking');
{
  const r = scoreResponses({
    order: [1, 2, 3],
    questionsById: new Map([[1, q({ id: 1 })], [2, q({ id: 2 })], [3, q({ id: 3 })]]),
    answers: new Map([[1, [1]], [2, [0]]]), // 3rd unanswered
    policy,
  });
  check('correct answer earns full marks', r.correct === 1, `correct=${r.correct}`);
  check('wrong answer costs the negative marks', r.wrong === 1);
  check('unanswered is tracked separately', r.unanswered === 1);
  check('score = 4 - 1 + 0 = 3 hundredths-correct', r.scoreH === 300, `scoreH=${r.scoreH}`);
  check('max = 3 x 4 = 1200 hundredths', r.maxH === 1200, `maxH=${r.maxH}`);
}

console.log('\nMarking: all wrong goes negative (JEE/NEET convention)');
{
  const r = scoreResponses({
    order: [1, 2],
    questionsById: new Map([[1, q({ id: 1 })], [2, q({ id: 2 })]]),
    answers: new Map([[1, [0]], [2, [3]]]),
    policy,
  });
  check('raw score can be negative', r.scoreH === -200, `scoreH=${r.scoreH}`);
  check('both counted as wrong', r.wrong === 2);
}

console.log('\nMarking: fractional penalty (0.33 x 3 must not drift)');
{
  const r = scoreResponses({
    order: [1, 2, 3],
    questionsById: new Map([[1, q({ id: 1, marks: '1.00', negative_marks: '0.33' })],
                            [2, q({ id: 2, marks: '1.00', negative_marks: '0.33' })],
                            [3, q({ id: 3, marks: '1.00', negative_marks: '0.33' })]]),
    answers: new Map([[1, [0]], [2, [0]], [3, [0]]]),
    policy: { defaultMarks: '1.00', defaultNegative: '0.33', partialCreditForMultiple: false },
  });
  check('3 x -0.33 = -99 hundredths exactly', r.scoreH === -99, `scoreH=${r.scoreH}`);
}

console.log('\nMarking: multi-correct partial credit');
{
  const multi = q({ id: 1, answer_type: 'multiple', correct_options: [0, 2], marks: '5.00', negative_marks: '1.00' });
  const full = scoreResponses({
    order: [1], questionsById: new Map([[1, multi]]),
    answers: new Map([[1, [2, 0]]]), policy: { ...policy, partialCreditForMultiple: true },
  });
  const partial = scoreResponses({
    order: [1], questionsById: new Map([[1, multi]]),
    answers: new Map([[1, [0]]]), policy: { ...policy, partialCreditForMultiple: true },
  });
  const wrongPick = scoreResponses({
    order: [1], questionsById: new Map([[1, multi]]),
    answers: new Map([[1, [0, 1]]]), policy: { ...policy, partialCreditForMultiple: true },
  });
  check('selection order does not matter', full.scoreH === 500, `scoreH=${full.scoreH}`);
  check('one of two correct = half marks', partial.scoreH === 250, `scoreH=${partial.scoreH}`);
  check('right + a wrong pick is penalised and floored at 0', wrongPick.scoreH === Math.max(0, 250 - 100), `scoreH=${wrongPick.scoreH}`);

  const strict = scoreResponses({
    order: [1], questionsById: new Map([[1, multi]]),
    answers: new Map([[1, [0]]]), policy: { ...policy, partialCreditForMultiple: false },
  });
  check('with partial credit off, an incomplete answer is simply wrong and is penalised',
    strict.scoreH === -100 && strict.wrong === 1, `scoreH=${strict.scoreH} wrong=${strict.wrong}`);
}

console.log('\nMarking: robustness');
{
  const r = scoreResponses({
    order: [1, 99],
    questionsById: new Map([[1, q({ id: 1 })]]),
    answers: new Map([[1, [1]]]),
    policy,
  });
  check('a question id no longer on the paper is skipped, not crashed', r.maxH === 400 && r.correct === 1);

  const empty = scoreResponses({ order: [], questionsById: new Map(), answers: new Map(), policy });
  check('an empty paper yields a clean zero', empty.scoreH === 0 && empty.maxH === 0 && empty.unanswered === 0);
}

console.log('\nAnswer-key firewall: what a student may receive');
{
  const view = studentViewOfQuestion(q({
    id: 7,
    explanation_text: 'B is correct because…',
    explanation_media_url: '/uploads/solution.mp4',
  }));
  const keys = Object.keys(view).sort().join(',');
  check('payload never carries correct_options', !('correct_options' in view), keys);
  check('payload never carries the explanation text', !('explanation_text' in view), keys);
  check('payload never carries the solution media url', !('explanation_media_url' in view), keys);
  check('payload never carries status/created_by', !('status' in view) && !('created_by' in view), keys);
  check('student can still answer: options expose index + text only',
    view.options[0] && view.options.length === 4 && Object.keys(view.options[0]).sort().join(',') === 'image,index,text',
    Object.keys(view.options[0]).join(','));

  const reshuffled = studentViewOfQuestion(q({ id: 7 }), [3, 2, 1, 0]);
  check('option shuffle keeps the original index (so the key stays verifiable server-side)',
    reshuffled.options.map((o) => o.index).join(',') === '3,2,1,0');
}

console.log('\nAuthoring validation');
{
  const base = {
    question_text: 'What is 2 + 2?',
    options: [{ text: '3' }, { text: '4' }, { text: '5' }],
    correct_options: [1],
    marks: 4, negative_marks: 1,
  };
  check('valid question passes', validateQuestionPayload(base).value !== undefined);
  check('one option is rejected', validateQuestionPayload({ ...base, options: [{ text: 'a' }] }).error !== undefined);
  check('nine options are rejected', validateQuestionPayload({ ...base, options: Array.from({ length: 9 }, (_, i) => ({ text: `${i}` })) }).error !== undefined);
  check('an out-of-range key is rejected', validateQuestionPayload({ ...base, correct_options: [7] }).error !== undefined);
  check('single answer with two keys is rejected', validateQuestionPayload({ ...base, correct_options: [1, 2] }).error !== undefined);
  check('empty option text is rejected', validateQuestionPayload({ ...base, options: [{ text: 'a' }, { text: '  ' }] }).error !== undefined);
  check('negative marks above the award are rejected', validateQuestionPayload({ ...base, negative_marks: 9 }).error !== undefined);
  check('marks above 100 are rejected', validateQuestionPayload({ ...base, marks: 500 }).error !== undefined);
  const normalised = validateQuestionPayload({ ...base, difficulty: 'impossible', bloom_level: 'vibes', time_seconds: 99999 });
  check('unknown tags fall back to safe defaults',
    normalised.value.difficulty === 'medium' && normalised.value.bloom_level === 'apply' && normalised.value.time_seconds === 600,
    JSON.stringify(normalised.value));
}

console.log('\nDeterminism (a paper must not reshuffle on refresh)');
{
  const a = [makeRng(42)(), makeRng(42)(), makeRng(42)()];
  const b = [makeRng(42)(), makeRng(42)(), makeRng(42)()];
  check('same seed produces the same sequence', a.every((v, i) => v === b[i]));
  check('different seeds diverge', makeRng(1)() !== makeRng(2)());

  const src = [1, 2, 3, 4, 5, 6];
  const out = shuffledCopy(src, makeRng(7));
  check('shuffle is a permutation, never a lossy sample',
    out.length === src.length && [...out].sort((x, y) => x - y).join(',') === '1,2,3,4,5,6');
  check('the input array is not mutated', src.join(',') === '1,2,3,4,5,6');
}

console.log('\nSet comparison');
{
  check('order-insensitive equality', sameIndexSet([2, 0], [0, 2]) === true);
  check('duplicate picks collapse', sameIndexSet([0, 0, 2], [0, 2]) === true);
  check('a superset is not equal', sameIndexSet([0, 1, 2], [0, 2]) === false);
  check('empty never matches a key', sameIndexSet([], [0]) === false);
}

console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
