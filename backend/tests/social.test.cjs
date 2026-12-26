/**
 * social.test.cjs — pure social/experience rules. NO database.
 * Covers points table, streak updates, leaderboard rank, badge award eval,
 * tier gating, and reaction toggling. Requires ONLY socialRules.js.
 * Run: node backend/tests/social.test.cjs
 */

'use strict';

const {
  FLAGS,
  pointsFor,
  updateStreak,
  leaderboardRank,
  evaluateBadgeAward,
  tierGateCheck,
  normalizeReaction,
  toggleReaction,
} = require('../src/services/features/socialRules');

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n=== social: flags + points ===\n');
check('three flags learn.gamify/community/memberships',
  FLAGS.GAMIFY === 'learn.gamify' && FLAGS.COMMUNITY === 'learn.community' && FLAGS.MEMBERSHIPS === 'learn.memberships',
  JSON.stringify(FLAGS));
check('points table (resolve 20 > ask 5, unknown 0)',
  pointsFor('doubt_resolved') === 20 && pointsFor('doubt_asked') === 5 && pointsFor('nope') === 0);

console.log('\n=== social: streaks ===\n');
check('first ever starts at 1',
  JSON.stringify(updateStreak({ count: 0, last_at: null }, '2026-11-10')) === '{"count":1,"last_at":"2026-11-10"}');
check('consecutive day increments',
  updateStreak({ count: 3, last_at: '2026-11-09' }, '2026-11-10').count === 4);
check('same day unchanged',
  JSON.stringify(updateStreak({ count: 3, last_at: '2026-11-10' }, '2026-11-10')) === '{"count":3,"last_at":"2026-11-10"}');
check('gap resets to 1 (month boundary safe)',
  JSON.stringify(updateStreak({ count: 9, last_at: '2026-10-31' }, '2026-11-10')) === '{"count":1,"last_at":"2026-11-10"}');
check('bad today leaves state untouched',
  updateStreak({ count: 2, last_at: '2026-11-09' }, 'not-a-day').count === 2);

console.log('\n=== social: leaderboard + badges + tiers ===\n');
check('competition rank ties share 2nd, next is 4th',
  leaderboardRank([{ user_id: 1, total: 100 }, { user_id: 2, total: 50 }, { user_id: 3, total: 50 }, { user_id: 4, total: 10 }], 3) === 2
    && leaderboardRank([{ user_id: 1, total: 100 }, { user_id: 2, total: 50 }, { user_id: 3, total: 50 }, { user_id: 4, total: 10 }], 4) === 4);
check('missing user ranks null',
  leaderboardRank([{ user_id: 1, total: 5 }], 9) === null);
check('badge eval: points>=100 true, streak kind 7 false at 6, bad op false',
  evaluateBadgeAward({ metric: 'points_total', op: '>=', value: 100 }, { points_total: 120 }) === true
    && evaluateBadgeAward({ metric: 'streak', kind: 'login', op: '>=', value: 7 }, { streaks: { login: 6 } }) === false
    && evaluateBadgeAward({ metric: 'points_total', op: '≈', value: 1 }, { points_total: 9 }) === false);
check('tier gate: 2>=1 true, 0>=1 false, missing false',
  tierGateCheck(2, 1) === true && tierGateCheck(0, 1) === false && tierGateCheck(null, 0) === false);
check('badge eval: custom metric + year-boundary streak',
  evaluateBadgeAward({ metric: 'doubts_resolved', op: '==', value: 3 }, { doubts_resolved: 3 }) === true
    && updateStreak({ count: 5, last_at: '2025-12-31' }, '2026-01-01').count === 6);

console.log('\n=== social: reactions ===\n');
check('normalize trims, rejects empty/oversize',
  normalizeReaction('  👍 ') === '👍' && normalizeReaction('') === null && normalizeReaction('x'.repeat(17)) === null);
check('toggle adds then removes, drops empty keys, no mutate',
  (() => {
    const src = { '👍': [7] };
    const added = toggleReaction(src, 9, '👍');
    const removed = toggleReaction(added, 7, '👍');
    const emptied = toggleReaction(removed, 9, '👍');
    return src['👍'].length === 1 && added['👍'].join(',') === '7,9'
      && removed['👍'].join(',') === '9' && !('👍' in emptied);
  })());
check('toggle with bad emoji returns copy unchanged',
  (() => {
    const out = toggleReaction({ '❤️': [1] }, 2, '');
    return out['❤️'].join(',') === '1' && Object.keys(out).length === 1;
  })());

console.log(`\n social: ${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
