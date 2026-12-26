/**
 * assessment-integrity.test.cjs — the pure integrity rules.
 *
 * The design rule is as important as the code: these signals are evidence for
 * a human, never an automatic penalty. This suite pins the allowlist, the
 * detail sanitiser (a client cannot store arbitrary nested payloads) and the
 * aggregation used by the teacher review panel.
 */

'use strict';

const {
  INTEGRITY_EVENT_TYPES,
  MAX_EVENTS_PER_ATTEMPT,
  isValidIntegrityEvent,
  sanitizeIntegrityDetail,
  summarizeIntegrityEvents,
  computeIntegrityScore,
  SCORING_VERSION,
  EVENT_WEIGHTS,
} = require('../src/services/features/assessmentIntegrity');

let passed = 0;
let failed = 0;
function check(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n=== assessment integrity rules ===\n');

check('tab_hidden is accepted', isValidIntegrityEvent('tab_hidden'));
check('fullscreen_exit is accepted', isValidIntegrityEvent('fullscreen_exit'));
check('an arbitrary client event is rejected', !isValidIntegrityEvent('teacher_is_cheating'));
check('an empty event is rejected', !isValidIntegrityEvent(''));
check('case is not silently normalised into a different event', !isValidIntegrityEvent('TAB_HIDDEN'));
check('the allowlist has the expected ten signals', INTEGRITY_EVENT_TYPES.size === 10);

const cleaned = sanitizeIntegrityDetail({
  visibility: 'hidden',
  seconds_hidden: 12,
  ok: true,
  nested: { a: 1 },
  '<script>': 'x',
  long: 'x'.repeat(500),
});
check('scalar detail survives', cleaned.visibility === 'hidden' && cleaned.seconds_hidden === 12 && cleaned.ok === true);
check('nested payload is dropped', cleaned.nested === undefined);
check('invalid key is dropped', cleaned['<script>'] === undefined);
check('long string is truncated', cleaned.long.length === 120);
check('array detail is rejected', Object.keys(sanitizeIntegrityDetail([])).length === 0);

const events = [
  { attempt_id: 1, student_id: 10, student_name: 'Asha', event_type: 'tab_hidden', occurred_at: '2026-10-20T10:00:00Z' },
  { attempt_id: 1, student_id: 10, student_name: 'Asha', event_type: 'tab_hidden', occurred_at: '2026-10-20T10:01:00Z' },
  { attempt_id: 1, student_id: 10, student_name: 'Asha', event_type: 'fullscreen_exit', occurred_at: '2026-10-20T10:02:00Z' },
  { attempt_id: 2, student_id: 11, student_name: 'Ravi', event_type: 'copy', occurred_at: '2026-10-20T10:00:30Z' },
];
const summary = summarizeIntegrityEvents(events);
check('one row per attempt', summary.length === 2);
check('attempt 1 is first because it has more signals', summary[0].attempt_id === 1);
check('counts are grouped by signal', summary[0].counts.tab_hidden === 2 && summary[0].counts.fullscreen_exit === 1);
check('total is the sum of signals', summary[0].total === 3);
check('first and last timestamps are tracked', summary[0].first_at !== summary[0].last_at);
check('an empty event set is safe', summarizeIntegrityEvents([]).length === 0);
check('the server caps runaway events', MAX_EVENTS_PER_ATTEMPT === 500);

// ── review-priority scoring ────────────────────────────────────────────────
// The score ranks attempts for a teacher; it is never a verdict, and every
// point must be readable as a sentence.
const ev = (type, n = 1) => Array.from({ length: n }, () => ({ event_type: type }));

const clean = computeIntegrityScore([]);
check('no signals = clean 100', clean.score === 100 && clean.points === 0 && clean.band.key === 'clean');
check('scoring is versioned so history stays explainable', clean.scoring_version === SCORING_VERSION);

const oneTab = computeIntegrityScore(ev('tab_hidden'));
check('a single tab switch costs a little, not a verdict', oneTab.score === 94 && oneTab.points === 6 && oneTab.band.key === 'clean');

const benign = computeIntegrityScore(ev('tab_visible', 20).concat(ev('window_focus', 20)));
check('benign signals (returning, refocusing) score zero', benign.points === 0 && benign.score === 100);

const capped = computeIntegrityScore(ev('copy', 50));
check('one signal cannot run away with the score', capped.points === 8 * EVENT_WEIGHTS.copy.points);
check('a capped signal says so in its reason', capped.reasons[0].capped === true);

const heavy = computeIntegrityScore(ev('tab_hidden', 10).concat(ev('fullscreen_exit', 6)).concat(ev('copy', 8)));
check('heavy evidence lands in the review bands', heavy.score <= 40 && ['review', 'high'].includes(heavy.band.key));

check('the score never goes below zero', computeIntegrityScore(ev('tab_hidden', 1000).concat(ev('copy', 1000))).score === 0);
check('every point is attributable to a reason', heavy.reasons.reduce((sum, r) => sum + r.points, 0) === heavy.points);
check('reasons are ordered worst-first', heavy.reasons[0].points >= heavy.reasons[heavy.reasons.length - 1].points);
check('unknown event types are ignored by scoring', computeIntegrityScore([{ event_type: 'made_up' }]).points === 0);

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);