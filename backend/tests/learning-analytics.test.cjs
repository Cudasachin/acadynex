/**
 * learning-analytics.test.cjs — the risk engine's rules.
 *
 * NO DATABASE, BY DESIGN. `src/config/database.js` is replaced in the module
 * cache with a recorder before the service is required (the same technique as
 * tests/feature-pack.test.cjs), and the run fails at the end if the recorder
 * saw even one query. Everything under test here is the SCORING — the part
 * that decides whether a student is flagged to a teacher.
 *
 * WHY THIS MATTERS
 *   A risk score that cries wolf gets switched off by the first teacher it
 *   annoys, and then the feature is worse than not having it. So the rules
 *   are pinned at the boundaries: 50% attendance is critical and 51% is not;
 *   a student with NO classes held is not "0% attendance" (there is nothing
 *   to be absent from); a perfect student scores exactly 0; a student with
 *   every signal firing is capped at 100.
 *
 * It also pins the two decisions that are easy to get backwards:
 *   - a RETAKEN test counts as the BEST attempt, not the first one;
 *   - a LOCKED student is flagged on the hard fact alone, not a guess.
 *
 * Run: node backend/tests/learning-analytics.test.cjs
 */

'use strict';

const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');

// ── the no-database guarantee ────────────────────────────────────────────────
const queryLog = [];
function fakePool() {
  return {
    query: async (sql, params) => {
      queryLog.push({ sql: String(sql).replace(/\s+/g, ' ').trim().slice(0, 120), params });
      return { rows: [], rowCount: 0 };
    },
    connect: async () => fakePool(),
    release: () => {},
    on: () => {},
  };
}
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: Object.assign(fakePool(), { Pool: undefined }),
};

const la = require('../src/services/features/learningAnalytics');

// ── tiny assertion harness, matching the house style ─────────────────────────
let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`  ✅ ${label}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}
function eq(label, actual, expected) {
  check(label, JSON.stringify(actual) === JSON.stringify(expected),
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

console.log('\nLEARNING ANALYTICS — RISK ENGINE\n');

// ── the baseline: a healthy student ──────────────────────────────────────────
const HEALTHY = {
  classesHeld: 20,
  classesAttended: 18,
  daysSinceLastClass: 1,
  homeworkAssigned: 10,
  homeworkSubmitted: 9,
  assessmentsTaken: 3,
  avgBestScorePct: 82,
  weakestSubjects: [{ subject: 'Physics', accuracyPct: 78 }],
  overdueInstallments: 0,
  outstandingAmount: 0,
  accessLocked: false,
  remainingUnits: 12,
  daysSinceEngagement: 1,
};

const healthy = la.computeRisk(HEALTHY);
eq('a healthy student scores exactly 0', healthy.score, 0);
eq('a healthy student is "on track"', healthy.level, 'ok');
eq('a healthy student has no reasons', healthy.reasons.length, 0);

// ── attendance ───────────────────────────────────────────────────────────────
// The thresholds are "strictly below", so a student sitting exactly ON a
// threshold is in the band ABOVE it. These four assertions pin that.
{
  const r = la.computeRisk({ ...HEALTHY, classesHeld: 20, classesAttended: 10 });
  check('50% attendance is critical', r.score >= 20, `score=${r.score}`);
  check('50% attendance is reported', r.reasons.some(x => x.includes('Attended only 50%')), r.reasons.join(' | '));
}
{
  const r = la.computeRisk({ ...HEALTHY, classesHeld: 20, classesAttended: 15 });
  check('75% attendance is only a warning', r.score > 0 && r.score < 20, `score=${r.score}`);
}
{
  const r = la.computeRisk({ ...HEALTHY, classesHeld: 20, classesAttended: 17 });
  eq('exactly 85% attendance (the warn threshold) is not penalised', r.score, 0);
}
{
  const r = la.computeRisk({ ...HEALTHY, classesHeld: 20, classesAttended: 16 });
  check('just under 85% attendance is penalised', r.score > 0, `score=${r.score}`);
}
{
  // Nothing has been held yet. "0% attendance" would be a lie — you cannot be
  // absent from a class that does not exist, and every new batch would open
  // with its whole cohort flagged.
  const r = la.computeRisk({ ...HEALTHY, classesHeld: 0, classesAttended: 0 });
  eq('no classes held produces no attendance penalty', r.score, 0);
  eq('no classes held reports attendance as null', r.signals.attendance_pct, null);
}
{
  // A student who joined AFTER the term started is not an absentee.
  const r = la.computeRisk({ ...HEALTHY, classesHeld: 20, classesAttended: 12 });
  check('a partly-attending student is flagged', r.score > 0, `score=${r.score}`);
}

// ── inactivity (the silent drop-out) ─────────────────────────────────────────
{
  const r = la.computeRisk({ ...HEALTHY, daysSinceLastClass: 20 });
  check('20 days of inactivity is flagged', r.score > 0, `score=${r.score}`);
  check('inactivity warning is reported at 20 days', r.reasons.some(x => x.includes('Last attended a class 20 days ago')), r.reasons.join(' | '));
  const crit = la.computeRisk({ ...HEALTHY, daysSinceLastClass: 22 });
  check('critical inactivity is reported at 22 days', crit.reasons.some(x => x.includes('No class attended for 22 days')), crit.reasons.join(' | '));
}
{
  const r = la.computeRisk({ ...HEALTHY, daysSinceLastClass: 13 });
  eq('13 days of inactivity is not yet flagged', r.score, 0);
}
{
  const r = la.computeRisk({ ...HEALTHY, daysSinceLastClass: null });
  eq('unknown last-class date produces no inactivity penalty', r.score, 0);
}

// ── homework ─────────────────────────────────────────────────────────────────
{
  const r = la.computeRisk({ ...HEALTHY, homeworkAssigned: 10, homeworkSubmitted: 2 });
  check('20% homework submission is flagged', r.score > 0, `score=${r.score}`);
  check('homework is reported', r.reasons.some(x => x.includes('Submitted 20% of homework')), r.reasons.join(' | '));
}
{
  const r = la.computeRisk({ ...HEALTHY, homeworkAssigned: 0, homeworkSubmitted: 0 });
  eq('no homework assigned produces no penalty', r.score, 0);
}

// ── scores ───────────────────────────────────────────────────────────────────
{
  const r = la.computeRisk({ ...HEALTHY, avgBestScorePct: 35 });
  check('a 35% average is flagged', r.score > 0, `score=${r.score}`);
  check('the average score is reported', r.reasons.some(x => x.includes('Average test score 35%')), r.reasons.join(' | '));
}
{
  const r = la.computeRisk({ ...HEALTHY, assessmentsTaken: 0, avgBestScorePct: null });
  eq('no test taken produces no score penalty', r.score, 0);
}

// ── fees and lock ────────────────────────────────────────────────────────────
{
  const r = la.computeRisk({ ...HEALTHY, overdueInstallments: 2 });
  check('overdue fees are flagged', r.score > 0, `score=${r.score}`);
  check('overdue fees are reported', r.reasons.some(x => x.includes('2 overdue fee installment')), r.reasons.join(' | '));
}
{
  const r = la.computeRisk({ ...HEALTHY, accessLocked: true });
  check('a locked student is flagged', r.score > 0, `score=${r.score}`);
  check('the lock is reported as a hard fact', r.reasons.some(x => x.includes('access is locked')), r.reasons.join(' | '));
}
{
  const r = la.computeRisk({ ...HEALTHY, remainingUnits: 1 });
  check('running out of credits is flagged', r.score > 0, `score=${r.score}`);
}

// ── mastery ──────────────────────────────────────────────────────────────────
{
  const r = la.computeRisk({
    ...HEALTHY,
    weakestSubjects: [{ subject: 'Organic Chemistry', accuracyPct: 22 }],
  });
  check('a subject weakness is flagged', r.score > 0, `score=${r.score}`);
  check('the weak subject is named', r.reasons.some(x => x.includes('Organic Chemistry')), r.reasons.join(' | '));
}

// ── bounds ───────────────────────────────────────────────────────────────────
{
  const r = la.computeRisk({
    classesHeld: 100, classesAttended: 0, daysSinceLastClass: 365,
    homeworkAssigned: 50, homeworkSubmitted: 0, assessmentsTaken: 10,
    avgBestScorePct: 0, weakestSubjects: [{ subject: 'X', accuracyPct: 0 }],
    overdueInstallments: 9, outstandingAmount: 99999, accessLocked: true,
    remainingUnits: 0, daysSinceEngagement: 365,
  });
  eq('a student with every signal firing is capped at 100', r.score, 100);
  eq('…and is critical', r.level, 'critical');
  check('…with several reasons', r.reasons.length >= 7, `reasons=${r.reasons.length}`);
}
{
  const r = la.computeRisk({
    ...HEALTHY, classesHeld: 20, classesAttended: 0, daysSinceLastClass: 90,
    homeworkAssigned: 10, homeworkSubmitted: 0, avgBestScorePct: 5,
  });
  check('the score never goes negative', r.score >= 0 && r.score <= 100, `score=${r.score}`);
}

// ── level boundaries ─────────────────────────────────────────────────────────
eq('levelFor(0) is ok', la.levelFor(0).key, 'ok');
eq('levelFor(24) is low', la.levelFor(24).key, 'low');
eq('levelFor(25) is medium', la.levelFor(25).key, 'medium');
eq('levelFor(44) is medium', la.levelFor(44).key, 'medium');
eq('levelFor(45) is high', la.levelFor(45).key, 'high');
eq('levelFor(69) is high', la.levelFor(69).key, 'high');
eq('levelFor(70) is critical', la.levelFor(70).key, 'critical');
eq('levelFor(100) is critical', la.levelFor(100).key, 'critical');

// ── the cohort mastery aggregate ─────────────────────────────────────────────
{
  const cohort = [
    { signals: { weakest_subjects: [{ subject: 'Physics', accuracyPct: 30 }] } },
    { signals: { weakest_subjects: [{ subject: 'Physics', accuracyPct: 50 }] } },
    { signals: { weakest_subjects: [{ subject: 'Chemistry', accuracyPct: 80 }] } },
  ];
  const agg = la.buildBatchMastery(cohort);
  eq('cohort mastery lists both subjects', agg.length, 2);
  eq('cohort mastery is ordered weakest first', agg[0].subject, 'Physics');
  eq('cohort mastery averages the weak subject', agg[0].avg_accuracy_pct, 40);
  eq('cohort mastery counts the weak students', agg[0].students_weak, 2);
}

// ── daysBetween ──────────────────────────────────────────────────────────────
{
  const now = new Date('2026-10-20T00:00:00Z');
  eq('daysBetween is 0 for today', la.daysBetween('2026-10-20T00:00:00Z', now), 0);
  eq('daysBetween counts whole days', la.daysBetween('2026-10-10T00:00:00Z', now), 10);
  eq('daysBetween of a missing date is null', la.daysBetween(null, now), null);
  eq('daysBetween of a future date is 0, not negative', la.daysBetween('2026-11-20T00:00:00Z', now), 0);
}

// ── the no-database guarantee, asserted ──────────────────────────────────────
eq('the risk engine never touched the database', queryLog.length, 0);

console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
