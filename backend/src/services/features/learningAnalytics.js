/**
 * learningAnalytics.js — the pedagogical layer.
 *
 * WHY THIS FILE EXISTS
 * ---------------------------------------------------------------------------
 * Every serious LMS has a "learning analytics" surface and this one did not.
 * `COMPETITIVE_BENCHMARK.md` §2.1 marks "Learning analytics (at-risk, mastery,
 * streaks)" as **Not shipped** and lists it as the single highest-value LMS
 * gap; §7 forbids even *claiming* it. Every dashboard we shipped was
 * OPERATIONAL ("how many students", "how much money") and none was
 * PEDAGOGICAL ("who is about to leave, and why").
 *
 * The good news is that no new data collection was needed. Every signal below
 * is already written by the product:
 *
 *   attendance  <- class_participants (join/leave captured by the classroom)
 *   homework    <- assignments + assignment_submissions
 *   exams       <- assessment_attempts (+ per-question attempt_responses)
 *   mastery     <- attempt_responses joined to assessment_questions.subject
 *   money       <- fee_installments (overdue, grace period)
 *   engagement  <- h5p_content_access, study_material_access, batch_chat_messages
 *
 * WHAT IT DOES
 * ---------------------------------------------------------------------------
 * For each active enrolment in a batch it computes a 0-100 risk score from
 * weighted signals, a level (critical / high / medium / low / ok) and the
 * human-readable reasons behind it. It also produces a cohort funnel
 * (attendance -> homework -> exams) and a per-subject mastery profile, which
 * is the part a teacher can act on directly ("40% of this batch is weak on
 * Thermodynamics").
 *
 * The scoring is a PURE function (`computeRisk`) with no database access, so
 * it is exhaustively unit-testable — see tests/learning-analytics.test.cjs.
 */

'use strict';

const pool = require('../../config/database');

// ── Thresholds ───────────────────────────────────────────────────────────────
// These are the knobs an operator eventually wants to tune per tenant. They
// are collected here rather than sprinkled through the scoring function so a
// tenant-specific override has exactly one home.
const DEFAULT_THRESHOLDS = {
  // Attendance.
  //
  // These are coaching-institute numbers, not university numbers. A student at
  // 80% attendance in an Indian coaching batch is already disengaging — the
  // peer group carries them and the exam comes back at them. "Below this"
  // semantics: strictly less than the threshold is penalised, so a student
  // exactly AT the threshold sits in the band above it.
  attendanceCriticalPct: 60,   // below this → severe attendance risk
  attendanceWarnPct: 85,       // below this → moderate attendance risk
  inactivityCriticalDays: 21,  // no class attended for this long → severe
  inactivityWarnDays: 14,      // …and this long → moderate

  // Homework
  homeworkCriticalPct: 40,     // submission rate below this → severe
  homeworkWarnPct: 70,         // …below this → moderate

  // Exams
  scoreCriticalPct: 40,        // average assessment percentage → severe
  scoreWarnPct: 60,            // …→ moderate

  // Engagement (materials, H5P, chat)
  engagementCriticalDays: 35,
  engagementWarnDays: 21,

  // Credits
  lowCreditsThreshold: 2,      // this many sessions left or fewer
};

/**
 * Weights. They sum to 100 so the score is directly readable as "how bad".
 * Each weight is the maximum contribution of its signal.
 */
const WEIGHTS = {
  attendance: 25,
  inactivity: 15,
  homework: 15,
  scores: 20,
  mastery: 5,
  fees: 10,
  accessLock: 5,
  credits: 3,
  engagement: 2,
};

const LEVELS = [
  { key: 'critical', min: 70, label: 'Critical', tone: 'bad' },
  { key: 'high', min: 45, label: 'High', tone: 'bad' },
  { key: 'medium', min: 25, label: 'Medium', tone: 'warn' },
  { key: 'low', min: 1, label: 'Low', tone: 'warn' },
  { key: 'ok', min: 0, label: 'On track', tone: 'ok' },
];

function levelFor(score) {
  return LEVELS.find((l) => score >= l.min) || LEVELS[LEVELS.length - 1];
}

/**
 * Score one student from their raw signals.
 *
 * PURE — no database, no clock, no randomness. Everything it needs is passed
 * in, which is what makes the thresholds testable.
 *
 * @param {object} s   the student's signals (see `readStudentSignals`)
 * @param {object} [t] threshold overrides
 * @returns {{score:number, level:string, levelLabel:string, reasons:string[], signals:object}}
 */
function computeRisk(s, t = {}) {
  const th = { ...DEFAULT_THRESHOLDS, ...t };
  const reasons = [];
  let score = 0;

  // Coerce every numeric input.
  //
  // Postgres NUMERIC columns arrive as STRINGS ("90.00"), and a string has no
  // toFixed — so `avgBestScorePct.toFixed(0)` threw "toFixed is not a
  // function" and the whole report 500'd on the first student who had sat a
  // test. Coercing here means the function is safe for ANY caller, not just
  // the one that remembered to convert.
  const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
  const signals = {
    classesHeld: num(s.classesHeld) ?? 0,
    classesAttended: num(s.classesAttended) ?? 0,
    homeworkAssigned: num(s.homeworkAssigned) ?? 0,
    homeworkSubmitted: num(s.homeworkSubmitted) ?? 0,
    assessmentsTaken: num(s.assessmentsTaken) ?? 0,
    avgBestScorePct: num(s.avgBestScorePct),
    overdueInstallments: num(s.overdueInstallments) ?? 0,
    outstandingAmount: num(s.outstandingAmount) ?? 0,
    remainingUnits: num(s.remainingUnits),
    daysSinceLastClass: num(s.daysSinceLastClass),
    daysSinceEngagement: num(s.daysSinceEngagement),
    weakestSubjects: s.weakestSubjects || [],
    accessLocked: !!s.accessLocked,
  };

  const pct = (num_, den) => (den > 0 ? (num_ / den) * 100 : null);

  // ── 1. Attendance ─────────────────────────────────────────────────────────
  // A student who attends almost nothing is the definition of at risk.
  const attPct = pct(signals.classesAttended, signals.classesHeld);
  if (attPct !== null && signals.classesHeld > 0) {
    if (attPct < th.attendanceCriticalPct) {
      score += WEIGHTS.attendance;
      reasons.push(`Attended only ${attPct.toFixed(0)}% of classes (${signals.classesAttended}/${signals.classesHeld})`);
    } else if (attPct < th.attendanceWarnPct) {
      score += Math.round(WEIGHTS.attendance * 0.5);
      reasons.push(`Attendance is ${attPct.toFixed(0)}% (${signals.classesAttended}/${signals.classesHeld} classes)`);
    }
  }

  // ── 2. Inactivity (days since the last class attended) ───────────────────
  // Distinct from the attendance RATIO: a student can have a good ratio from
  // a term ago and then vanish. That is the silent drop-out, and it is the
  // one the ratio alone never catches.
  if (signals.daysSinceLastClass !== null) {
    if (signals.daysSinceLastClass >= th.inactivityCriticalDays) {
      score += WEIGHTS.inactivity;
      reasons.push(`No class attended for ${signals.daysSinceLastClass} days`);
    } else if (signals.daysSinceLastClass >= th.inactivityWarnDays) {
      score += Math.round(WEIGHTS.inactivity * 0.5);
      reasons.push(`Last attended a class ${signals.daysSinceLastClass} days ago`);
    }
  }

  // ── 3. Homework ───────────────────────────────────────────────────────────
  const hwPct = pct(signals.homeworkSubmitted, signals.homeworkAssigned);
  if (hwPct !== null && signals.homeworkAssigned > 0) {
    if (hwPct < th.homeworkCriticalPct) {
      score += WEIGHTS.homework;
      reasons.push(`Submitted ${hwPct.toFixed(0)}% of homework (${signals.homeworkSubmitted}/${signals.homeworkAssigned})`);
    } else if (hwPct < th.homeworkWarnPct) {
      score += Math.round(WEIGHTS.homework * 0.5);
      reasons.push(`Homework submission rate is ${hwPct.toFixed(0)}%`);
    }
  }

  // ── 4. Exam scores ────────────────────────────────────────────────────────
  // Uses the student's BEST attempt per assessment, not the average of all
  // attempts. A retake is a recovery, and scoring the first attempt forever
  // punishes exactly the student who tried again.
  if (signals.avgBestScorePct !== null && signals.assessmentsTaken > 0) {
    if (signals.avgBestScorePct < th.scoreCriticalPct) {
      score += WEIGHTS.scores;
      reasons.push(`Average test score ${signals.avgBestScorePct.toFixed(0)}% across ${signals.assessmentsTaken} test(s)`);
    } else if (signals.avgBestScorePct < th.scoreWarnPct) {
      score += Math.round(WEIGHTS.scores * 0.5);
      reasons.push(`Average test score ${signals.avgBestScorePct.toFixed(0)}%`);
    }
  }

  // ── 5. Mastery weakness ───────────────────────────────────────────────────
  // The student is not failing overall but has a hole. Surfaced separately so
  // a teacher can act on the topic, not on the student.
  if (signals.weakestSubjects.length) {
    const weak = signals.weakestSubjects[0];
    if (weak.accuracyPct < 50) {
      score += WEIGHTS.mastery;
      reasons.push(`Weak on ${weak.subject} (${weak.accuracyPct.toFixed(0)}% accuracy)`);
    } else if (weak.accuracyPct < 65) {
      score += Math.round(WEIGHTS.mastery * 0.5);
    }
  }

  // ── 6. Overdue fees ───────────────────────────────────────────────────────
  // Money and motivation are the same signal in a coaching institute: an
  // overdue installment is both a collections problem and a drop-out signal.
  if (signals.overdueInstallments > 0) {
    score += WEIGHTS.fees;
    reasons.push(`${signals.overdueInstallments} overdue fee installment${signals.overdueInstallments === 1 ? '' : 's'}`);
  }

  // ── 7. Access lock ────────────────────────────────────────────────────────
  // A locked student literally cannot attend. This is a hard fact, not a
  // prediction, so it is surfaced at the top of the list.
  if (signals.accessLocked) {
    score += WEIGHTS.accessLock;
    reasons.push('Classroom access is locked (fee dues)');
  }

  // ── 8. Credits nearly exhausted ───────────────────────────────────────────
  if (signals.remainingUnits !== null && signals.remainingUnits <= th.lowCreditsThreshold) {
    score += WEIGHTS.credits;
    reasons.push(`Only ${signals.remainingUnits} class credit${signals.remainingUnits === 1 ? '' : 's'} left`);
  }

  // ── 9. Engagement decay ───────────────────────────────────────────────────
  if (signals.daysSinceEngagement !== null) {
    if (signals.daysSinceEngagement >= th.engagementCriticalDays) {
      score += WEIGHTS.engagement;
      reasons.push(`No material, quiz or chat activity for ${signals.daysSinceEngagement} days`);
    } else if (signals.daysSinceEngagement >= th.engagementWarnDays) {
      score += Math.round(WEIGHTS.engagement * 0.5);
    }
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const level = levelFor(score);

  return {
    score,
    level: level.key,
    levelLabel: level.label,
    tone: level.tone,
    reasons,
    signals: {
      attendance_pct: attPct === null ? null : Number(attPct.toFixed(1)),
      classes_attended: signals.classesAttended,
      classes_held: signals.classesHeld,
      homework_pct: hwPct === null ? null : Number(hwPct.toFixed(1)),
      homework_submitted: signals.homeworkSubmitted,
      homework_assigned: signals.homeworkAssigned,
      avg_best_score_pct: signals.avgBestScorePct === null ? null : Number(signals.avgBestScorePct.toFixed(1)),
      assessments_taken: signals.assessmentsTaken,
      overdue_installments: signals.overdueInstallments,
      outstanding_amount: Number(signals.outstandingAmount.toFixed(2)),
      days_since_last_class: signals.daysSinceLastClass,
      days_since_engagement: signals.daysSinceEngagement,
      weakest_subjects: signals.weakestSubjects,
    },
  };
}

/**
 * Read every signal for one student in one batch.
 *
 * The SQL is written as a single set-based statement with LATERAL joins rather
 * than a per-student query loop: a batch with 300 students must not become
 * 300 round trips, and the batch-level denominators (classes held, homework
 * assigned) are the same for everyone, so computing them once is both faster
 * and impossible to get inconsistently.
 */
function buildSignalsQuery(tenantId, batchId, studentId = null) {
  const params = [tenantId, batchId];
  let studentFilter = '';
  if (studentId !== null && studentId !== undefined) {
    params.push(studentId);
    studentFilter = ` AND bs.student_id = $${params.length}`;
  }
  const sql = `WITH held AS (
       SELECT COUNT(*)::int AS n
         FROM live_classes
        WHERE tenant_id = $1 AND batch_id = $2 AND status = 'completed'
     ),
     assigned_homework AS (
       SELECT COUNT(*)::int AS n
         FROM assignments
        WHERE tenant_id = $1 AND batch_id = $2
     )
     SELECT
       bs.student_id,
       bs.id AS batch_student_id,
       u.name, u.email, u.phone, u.roll_number,
       bs.access_status,
       bs.status,
       bs.remaining_units,
       bs.granted_units,
       bs.total_units,
       bs.paid_amount,
       bs.pending_amount,
       bs.due_amount,
       (SELECT n FROM held) AS classes_held,
       (SELECT n FROM assigned_homework) AS homework_assigned,
       COALESCE(att.attended, 0) AS classes_attended,
       att.last_attended_at,
       COALESCE(hw.submitted, 0) AS homework_submitted,
       COALESCE(ex.assessments_taken, 0) AS assessments_taken,
       ex.avg_best_score_pct,
       COALESCE(fe.overdue_installments, 0) AS overdue_installments,
       COALESCE(fe.outstanding_amount, 0) AS outstanding_amount,
       eng.last_engagement_at
     FROM batch_students bs
     JOIN users u ON u.id = bs.student_id
     LEFT JOIN LATERAL (
       SELECT COUNT(*) FILTER (WHERE cp.joined_at IS NOT NULL OR cp.status IN ('present', 'late'))::int AS attended,
              MAX(COALESCE(cp.joined_at, lc.scheduled_at)) FILTER (WHERE cp.joined_at IS NOT NULL OR cp.status IN ('present', 'late')) AS last_attended_at
         FROM live_classes lc
         LEFT JOIN class_participants cp
                ON cp.class_id = lc.id AND cp.user_id = bs.student_id
        WHERE lc.tenant_id = $1 AND lc.batch_id = $2 AND lc.status = 'completed'
     ) att ON TRUE
     LEFT JOIN LATERAL (
       SELECT COUNT(*)::int AS submitted
         FROM assignments a
         LEFT JOIN assignment_submissions s
                ON s.assignment_id = a.id AND s.student_id = bs.student_id
        WHERE a.tenant_id = $1 AND a.batch_id = $2 AND s.id IS NOT NULL
     ) hw ON TRUE
     LEFT JOIN LATERAL (
       -- BEST attempt per assessment: a retake is a recovery, and scoring the
       -- first attempt forever punishes exactly the student who tried again.
       -- All attempts of one assessment share a question set, so max_score is
       -- identical across them and MAX() of it is that shared value.
       WITH per_assessment AS (
         SELECT at.assessment_id,
                MAX(at.raw_score) AS raw_score,
                MAX(at.max_score) AS max_score
           FROM assessment_attempts at
           JOIN assessments a ON a.id = at.assessment_id
          WHERE at.tenant_id = $1
            AND a.batch_id = $2
            AND at.student_id = bs.student_id
            AND at.status IN ('submitted', 'auto_submitted')
          GROUP BY at.assessment_id
       )
       SELECT COUNT(*)::int AS assessments_taken,
              CASE WHEN SUM(max_score) > 0
                   THEN ROUND((SUM(raw_score) / SUM(max_score)) * 100, 2)
                   ELSE NULL END AS avg_best_score_pct
         FROM per_assessment
     ) ex ON TRUE
     LEFT JOIN LATERAL (
       SELECT COUNT(*) FILTER (
                WHERE fi.status IN ('pending', 'overdue')
                  AND CURRENT_DATE > (fi.due_date + (COALESCE(fi.grace_period_days, 0) * INTERVAL '1 day'))
              )::int AS overdue_installments,
              COALESCE(SUM(fi.amount) FILTER (
                WHERE fi.status IN ('pending', 'overdue')
              ), 0) AS outstanding_amount
         FROM fee_installments fi
        WHERE fi.tenant_id = $1 AND fi.batch_id = $2 AND fi.student_id = bs.student_id
     ) fe ON TRUE
     LEFT JOIN LATERAL (
       SELECT MAX(t) AS last_engagement_at FROM (
         SELECT MAX(h.last_accessed) AS t FROM h5p_content_access h
          WHERE h.tenant_id = $1 AND h.batch_id = $2 AND h.user_id = bs.student_id
         UNION ALL
         SELECT MAX(s.last_accessed) FROM study_material_access s
          WHERE s.tenant_id = $1 AND s.batch_id = $2 AND s.user_id = bs.student_id
         UNION ALL
         SELECT MAX(m.created_at) FROM batch_chat_messages m
          WHERE m.tenant_id = $1 AND m.batch_id = $2 AND m.user_id = bs.student_id
       ) x
     ) eng ON TRUE
     WHERE bs.tenant_id = $1
       AND bs.batch_id = $2
       AND bs.status = 'active'${studentFilter}`;
  return { sql, params };
}

async function readStudentSignals(client, { tenantId, batchId, studentId, db = pool }) {
  const { sql, params } = buildSignalsQuery(tenantId, batchId, studentId);
  const row = await db.query(sql, params);
  return row.rows[0] || null;
}

/** Every active student's signals in ONE query — the cohort form of the above. */
async function readCohortSignals(db, { tenantId, batchId }) {
  const { sql, params } = buildSignalsQuery(tenantId, batchId);
  const res = await db.query(sql, params);
  return res.rows;
}

/**
 * Per-subject mastery for one student.
 *
 * Uses marks awarded against marks available rather than a right/wrong count,
 * so a partially-correct multi-select counts for what it was worth.
 */
function buildMasteryQuery(tenantId, batchId, studentId = null) {
  const params = [tenantId, batchId];
  let studentSelect = '';
  let studentFilter = '';
  let studentGroup = '';
  if (studentId !== null && studentId !== undefined) {
    params.push(studentId);
    studentFilter = ` AND at.student_id = $${params.length}`;
  } else {
    studentSelect = 'at.student_id, ';
    studentGroup = 'at.student_id, ';
  }
  const sql = `SELECT ${studentSelect}q.subject,
            COUNT(*)::int AS questions,
            COALESCE(SUM(COALESCE(q.marks, 0)), 0) AS marks_available,
            COALESCE(SUM(ar.marks_awarded), 0) AS marks_earned
       FROM attempt_responses ar
       JOIN assessment_attempts at ON at.id = ar.attempt_id
       JOIN assessments a ON a.id = at.assessment_id
       JOIN assessment_questions q ON q.id = ar.question_id
      WHERE at.tenant_id = $1
        AND a.batch_id = $2${studentFilter}
        AND at.status IN ('submitted', 'auto_submitted')
        AND q.subject IS NOT NULL
        AND btrim(q.subject) <> ''
      GROUP BY ${studentGroup}q.subject
      ORDER BY ${studentGroup}q.subject`;
  return { sql, params };
}

function masteryRowsToSubjects(rows) {
  return rows.map(r => {
    const available = Number(r.marks_available || 0);
    const earned = Number(r.marks_earned || 0);
    const accuracyPct = available > 0 ? (earned / available) * 100 : null;
    return {
      subject: r.subject,
      questions: r.questions,
      accuracyPct: accuracyPct === null ? null : Number(accuracyPct.toFixed(1)),
    };
  });
}

async function readMastery(client, { tenantId, batchId, studentId, db = pool }) {
  const { sql, params } = buildMasteryQuery(tenantId, batchId, studentId);
  const res = await db.query(sql, params);
  return masteryRowsToSubjects(res.rows);
}

/** Every student's per-subject mastery in ONE query, keyed by student id. */
async function readCohortMastery(db, { tenantId, batchId }) {
  const { sql, params } = buildMasteryQuery(tenantId, batchId);
  const res = await db.query(sql, params);
  const byStudent = new Map();
  for (const r of res.rows) {
    const sid = String(r.student_id);
    if (!byStudent.has(sid)) byStudent.set(sid, []);
    byStudent.get(sid).push(r);
  }
  const out = new Map();
  for (const [sid, rows] of byStudent) out.set(sid, masteryRowsToSubjects(rows));
  return out;
}

/** Days between two dates, as a whole number, or null if either is missing. */
function daysBetween(from, to = new Date()) {
  if (!from) return null;
  const a = new Date(from).getTime();
  if (Number.isNaN(a)) return null;
  const b = new Date(to).getTime();
  return Math.max(0, Math.floor((b - a) / 86400000));
}

/**
 * The whole cohort for one batch.
 *
 * Returns the students ordered by risk (worst first) plus the aggregate
 * funnel and the mastery profile of the batch as a whole.
 */
async function getBatchLearningAnalytics({ tenantId, batchId, thresholds = {} }) {
  // The effective threshold set, resolved once so the score and the funnel
  // are always computed against the same numbers.
  const effective = { ...DEFAULT_THRESHOLDS, ...thresholds };

  // Two set-based queries for the WHOLE cohort (signals + mastery), then an
  // in-memory loop. The old shape ran readStudentSignals + readMastery once per
  // student — 2N round trips for an N-student batch.
  const [signalRows, masteryByStudent] = await Promise.all([
    readCohortSignals(pool, { tenantId, batchId }),
    readCohortMastery(pool, { tenantId, batchId }),
  ]);
  signalRows.sort((a, b) => String(a.name).localeCompare(String(b.name)));

  const students = [];
  const now = new Date();

  for (const row of signalRows) {
    const signals = row;
    const mastery = masteryByStudent.get(String(row.student_id)) || [];
    const weakest = mastery
      .filter(m => m.accuracyPct !== null)
      .sort((a, b) => a.accuracyPct - b.accuracyPct)
      .slice(0, 3);

    const risk = computeRisk({
      classesHeld: Number(signals.classes_held) || 0,
      classesAttended: Number(signals.classes_attended) || 0,
      daysSinceLastClass: daysBetween(signals.last_attended_at, now),
      homeworkAssigned: Number(signals.homework_assigned) || 0,
      homeworkSubmitted: Number(signals.homework_submitted) || 0,
      assessmentsTaken: Number(signals.assessments_taken) || 0,
      // NUMERIC columns come back from pg as STRINGS ("90.00"). Without this
      // coercion `avgBestScorePct.toFixed(0)` throws "toFixed is not a
      // function" — the report would 500 on the first student who has sat a
      // test. The integration test caught it.
      avgBestScorePct: signals.avg_best_score_pct === null || signals.avg_best_score_pct === undefined
        ? null
        : Number(signals.avg_best_score_pct),
      weakestSubjects: weakest,
      overdueInstallments: Number(signals.overdue_installments) || 0,
      outstandingAmount: Number(signals.outstanding_amount) || 0,
      accessLocked: signals.access_status === 'locked',
      remainingUnits: signals.remaining_units === null || signals.remaining_units === undefined
        ? null
        : Number(signals.remaining_units),
      daysSinceEngagement: daysBetween(signals.last_engagement_at, now),
    }, effective);

    students.push({
      student_id: row.student_id,
      batch_student_id: row.batch_student_id,
      name: row.name,
      email: row.email,
      phone: row.phone,
      roll_number: row.roll_number,
      access_status: row.access_status,
      remaining_units: Number(row.remaining_units || 0),
      paid_amount: Number(row.paid_amount || 0),
      pending_amount: Number(row.pending_amount || 0),
      due_amount: Number(row.due_amount || 0),
      ...risk,
    });
  }

  students.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));

  return {
    batch_id: batchId,
    generated_at: new Date().toISOString(),
    cohort_size: students.length,
    risk_counts: LEVELS.reduce((acc, l) => {
      acc[l.key] = students.filter(s => s.level === l.key).length;
      return acc;
    }, {}),
    // The cohort funnel — the shape every LMS calls the "engagement funnel".
    // It is the honest answer to "is this batch actually working?".
    funnel: {
      classes_held: signalRows.length
        ? (students[0]?.signals?.classes_held ?? 0)
        : 0,
      students_attended_any: students.filter(s => s.signals.classes_attended > 0).length,
      // "Attended most of the class" uses the same cut-off as the attendance
      // warning band, so the funnel and the score never disagree.
      students_attended_most: students.filter(
        s => (s.signals.attendance_pct || 0) >= effective.attendanceWarnPct
      ).length,
      students_submitted_homework: students.filter(s => s.signals.homework_submitted > 0).length,
      students_taken_a_test: students.filter(s => s.signals.assessments_taken > 0).length,
    },
    // Batch-level mastery: which TOPICS this cohort is weak in. This is the
    // part a teacher acts on, and it is what no competitor in our benchmark
    // surfaced for a coaching institute.
    mastery: buildBatchMastery(students, masteryByStudent),
    students,
  };
}

/** Aggregate the per-student mastery into a per-subject cohort profile. */
function buildBatchMastery(students, masteryByStudent = null) {
  const bySubject = new Map();
  for (const s of students) {
    const subjects = masteryByStudent
      ? (masteryByStudent.get(String(s.student_id)) || []).filter(m => m.accuracyPct !== null)
      : (s.signals?.weakest_subjects || []);
    for (const m of subjects) {
      const agg = bySubject.get(m.subject) || { subject: m.subject, students: 0, sum: 0, count: 0 };
      agg.students += 1;
      agg.sum += m.accuracyPct || 0;
      agg.count += 1;
      bySubject.set(m.subject, agg);
    }
  }
  return [...bySubject.values()]
    .map(a => ({
      subject: a.subject,
      students_weak: a.students,
      avg_accuracy_pct: a.count ? Number((a.sum / a.count).toFixed(1)) : 0,
    }))
    .sort((a, b) => a.avg_accuracy_pct - b.avg_accuracy_pct);
}

module.exports = {
  DEFAULT_THRESHOLDS,
  WEIGHTS,
  LEVELS,
  computeRisk,
  levelFor,
  daysBetween,
  readStudentSignals,
  readMastery,
  buildBatchMastery,
  getBatchLearningAnalytics,
};
