/**
 * alumniVisa.test.cjs — pure alumni + visa rules. NO database.
 * Covers mentorship transitions/decisions, milestone ordering + progress %,
 * and document verify transitions. Requires ONLY alumniVisaRules.js.
 */

'use strict';

const {
  FLAGS,
  MENTORSHIP_TRANSITIONS,
  canTransitionMentorship,
  canDecideMentorship,
  sortMilestones,
  milestoneProgress,
  canAdvanceMilestone,
  VISA_DOC_TRANSITIONS,
  canTransitionDoc,
  canVerifyDoc,
} = require('../src/services/features/alumniVisaRules');

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n=== alumniVisa: flags + mentorship transitions ===\n');
check('flag keys are portal.alumni + visa.tracking',
  FLAGS.ALUMNI === 'portal.alumni' && FLAGS.VISA === 'visa.tracking', JSON.stringify(FLAGS));
check('pending accepts/declines/cancels',
  canTransitionMentorship('pending', 'accepted')
    && canTransitionMentorship('pending', 'declined')
    && canTransitionMentorship('pending', 'cancelled'));
check('accepted is terminal', canTransitionMentorship('accepted', 'pending') === false);
check('declined is terminal', canTransitionMentorship('declined', 'accepted') === false);
check('cancelled is terminal', canTransitionMentorship('cancelled', 'pending') === false);
check('unknown statuses never transition',
  canTransitionMentorship('pending', 'ghost') === false && canTransitionMentorship('ghost', 'pending') === false);
check('transition map covers every status',
  Object.keys(MENTORSHIP_TRANSITIONS).sort().join(',') === 'accepted,cancelled,declined,pending');

console.log('\n=== alumniVisa: mentorship decisions ===\n');
const mentor = { id: 7, role: 'teacher' };
const mentee = { id: 9, role: 'student' };
const admin = { id: 1, role: 'admin' };
const stranger = { id: 42, role: 'student' };
const pending = { status: 'pending', mentee_id: 9, mentor_id: 7 };
check('mentor may accept a pending request', canDecideMentorship(mentor, pending, 'accepted'));
check('mentor may decline a pending request', canDecideMentorship(mentor, pending, 'declined'));
check('mentor may NOT cancel (mentee action)', canDecideMentorship(mentor, pending, 'cancelled') === false);
check('mentee may cancel own pending request', canDecideMentorship(mentee, pending, 'cancelled'));
check('mentee may NOT self-accept', canDecideMentorship(mentee, pending, 'accepted') === false);
check('stranger may do nothing', canDecideMentorship(stranger, pending, 'accepted') === false);
check('admin may accept any pending request', canDecideMentorship(admin, pending, 'accepted'));
check('nobody decides a terminal request',
  canDecideMentorship(mentor, { ...pending, status: 'accepted' }, 'declined') === false);

console.log('\n=== alumniVisa: milestone ordering + progress ===\n');
const ms = [
  { id: 3, sort: 2, completed_at: null },
  { id: 1, sort: 0, completed_at: '2026-01-01T00:00:00Z' },
  { id: 2, sort: 1, completed_at: null },
  { id: 4, sort: null, completed_at: null },
];
const ordered = sortMilestones(ms).map((m) => m.id);
check('sort is by sort ASC, null last, id tiebreak',
  JSON.stringify(ordered) === JSON.stringify([1, 2, 3, 4]), JSON.stringify(ordered));
check('sort does not mutate the input', ms[0].id === 3);
check('sort tolerates non-arrays', sortMilestones(null).length === 0);
const p = milestoneProgress(ms);
check('progress counts done/total + pct', p.total === 4 && p.done === 1 && p.pct === 25, JSON.stringify(p));
check('next is the first incomplete in order', p.next && p.next.id === 2, JSON.stringify(p.next));
check('empty list is 0% with no next',
  (() => { const e = milestoneProgress([]); return e.pct === 0 && e.next === null; })());
check('all-done is 100% with no next',
  (() => { const e = milestoneProgress([{ id: 1, completed_at: 'x' }]); return e.pct === 100 && e.next === null; })());

console.log('\n=== alumniVisa: ordered advance ===\n');
check('only the next incomplete may complete',
  canAdvanceMilestone(ms, 2, true) && !canAdvanceMilestone(ms, 3, true) && !canAdvanceMilestone(ms, 4, true));
check('re-completing a done milestone is rejected', canAdvanceMilestone(ms, 1, true) === false);
check('unknown milestone id is rejected', canAdvanceMilestone(ms, 999, true) === false);
check('only the last completed may reopen', canAdvanceMilestone(ms, 1, false));
check('reopening an open milestone is rejected', canAdvanceMilestone(ms, 2, false) === false);
const two = [
  { id: 1, sort: 0, completed_at: '2026-01-01T00:00:00Z' },
  { id: 2, sort: 1, completed_at: '2026-01-02T00:00:00Z' },
  { id: 3, sort: 2, completed_at: null },
];
check('older completed milestone may NOT reopen while a later one is done',
  canAdvanceMilestone(two, 1, false) === false && canAdvanceMilestone(two, 2, false));

console.log('\n=== alumniVisa: document verify transitions ===\n');
check('pending verifies/rejects',
  canTransitionDoc('pending', 'verified') && canTransitionDoc('pending', 'rejected'));
check('verified is terminal', canTransitionDoc('verified', 'pending') === false);
check('rejected returns to pending on resubmit', canTransitionDoc('rejected', 'pending'));
check('unknown doc statuses never transition', canTransitionDoc('pending', 'ghost') === false);
check('doc map covers every status',
  Object.keys(VISA_DOC_TRANSITIONS).sort().join(',') === 'pending,rejected,verified');
check('staff may verify a pending doc', canVerifyDoc(mentor, { status: 'pending' }, 'verified'));
check('student may NOT verify', canVerifyDoc(mentee, { status: 'pending' }, 'verified') === false);
check('resubmit (rejected→pending) is allowed for the owner path',
  canVerifyDoc(mentee, { status: 'rejected' }, 'pending'));

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
