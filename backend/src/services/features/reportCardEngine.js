/**
 * reportCardEngine.js — the report-card policy and its arithmetic.
 *
 * Two halves, deliberately separated:
 *   1. Pure functions (validation, component scoring, weighting, grading) that
 *      can be unit-tested without a database.
 *   2. Data loaders that read the existing ledgers. No score is invented: every
 *      component is sourced from a live table and a component with no data is
 *      returned as available:false with a human-readable note, never as zero.
 *
 * The weighted total re-normalises over the components that actually have
 * data. That is not "silently filling in zero": it is the only defensible way
 * to print a card for a cohort where, say, H5P has not been used yet. The
 * response carries available_weight, missing_weight and missing_components so
 * the sheet and the UI can say exactly what was scored.
 *
 * Tenancy: every query pins tenant_id and every batch is resolved through that
 * predicate. Role checks stay in the controller (scope.js helpers), because
 * this module also serves jobs that have no request.
 */

'use strict';

const pool = require('../../config/database');

const COMPONENTS = [
  {
    key: 'tests',
    label: 'Tests',
    source: 'assessment_results / assessments',
    formula: 'Average percentage across published assessment results.',
    description: 'Published test results only. Unpublished papers never count.',
  },
  {
    key: 'assignments',
    label: 'Assignments',
    source: 'assignment_submissions / assignments',
    formula: 'Equal blend of submission rate and graded marks, when both exist; otherwise whichever exists.',
    description: 'Submission rate plus marks on graded submissions for this batch.',
  },
  {
    key: 'attendance',
    label: 'Attendance',
    source: 'class_participants / live_classes',
    formula: 'Present or late in completed classes after enrolment, divided by those classes.',
    description: 'Completed live classes after the student enrolled.',
  },
  {
    key: 'h5p',
    label: 'H5P',
    source: 'h5p_content_results / h5p_contents',
    formula: 'Average score percentage across published H5P activities with a recorded result.',
    description: 'Published interactive content in this batch.',
  },
  {
    key: 'participation',
    label: 'Participation',
    source: 'batch_chat_messages / batch_doubts / batch_doubt_answers / h5p_content_access',
    formula: 'Engagement points (message 1, doubt 3, answer 2, H5P open 1), normalised to the most active student in the cohort.',
    description: 'Student engagement in chat, doubts and interactive content.',
  },
];

const COMPONENT_KEYS = COMPONENTS.map((component) => component.key);

const DEFAULT_WEIGHTS = Object.freeze({
  tests: 40,
  assignments: 20,
  attendance: 20,
  h5p: 10,
  participation: 10,
});

const DEFAULT_GRADE_BANDS = Object.freeze([
  { grade: 'A+', min_percent: 90 },
  { grade: 'A', min_percent: 80 },
  { grade: 'B+', min_percent: 70 },
  { grade: 'B', min_percent: 60 },
  { grade: 'C', min_percent: 50 },
  { grade: 'D', min_percent: 40 },
  { grade: 'F', min_percent: 0 },
]);

// ── small numeric helpers ────────────────────────────────────────────────────

function numberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function clampPercent(value) {
  const number = numberOrNull(value);
  if (number === null) return null;
  return round2(Math.max(0, Math.min(100, number)));
}

function cloneWeights(weights) {
  return { ...weights };
}

function cloneBands(bands) {
  return bands.map((band) => ({ ...band }));
}

function builtinTemplate() {
  return {
    id: null,
    tenant_id: null,
    batch_id: null,
    name: 'Built-in default report card',
    weights: cloneWeights(DEFAULT_WEIGHTS),
    grade_bands: cloneBands(DEFAULT_GRADE_BANDS),
    is_default: true,
    created_at: null,
    updated_at: null,
  };
}

// ── template validation ──────────────────────────────────────────────────────

/**
 * Validate weights, not just coerce them. Returns `{ ok, errors, weights,
 * total }`. Missing keys, unknown components and a total other than 100 are
 * errors: a report card whose weights do not add up is not editable policy,
 * it is a corrupt document.
 */
function validateWeights(input) {
  const errors = [];
  const weights = {};

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {
      ok: false,
      errors: ['Weights must be an object with tests, assignments, attendance, h5p and participation.'],
      weights: null,
      total: null,
    };
  }

  for (const component of COMPONENTS) {
    const value = numberOrNull(input[component.key]);
    if (value === null) {
      errors.push(`${component.label} weight is required and must be a number.`);
      continue;
    }
    if (value < 0 || value > 100) {
      errors.push(`${component.label} weight must be between 0 and 100.`);
      continue;
    }
    weights[component.key] = round2(value);
  }

  const unknown = Object.keys(input).filter((key) => !COMPONENT_KEYS.includes(key));
  if (unknown.length > 0) {
    errors.push(`Unknown weight component(s): ${unknown.join(', ')}.`);
  }

  const total = round2(
    COMPONENT_KEYS.reduce((sum, key) => sum + (numberOrNull(weights[key]) || 0), 0)
  );
  if (errors.length === 0 && total !== 100) {
    errors.push(`Weights must add up to 100; they currently add up to ${total}.`);
  }

  return {
    ok: errors.length === 0,
    errors,
    weights: errors.length === 0 ? weights : null,
    total,
  };
}

/**
 * Accept either [{ grade, min_percent }] (canonical) or a legacy
 * { "A+": 90 } object. Returns bands sorted descending so grade lookup is a
 * single pass, and requires a band at 0 so every score maps to a grade.
 */
function validateGradeBands(input) {
  const errors = [];
  let raw = null;

  if (Array.isArray(input)) {
    raw = input;
  } else if (input && typeof input === 'object') {
    raw = Object.entries(input).map(([grade, min]) => ({ grade, min_percent: min }));
  }

  if (!raw) {
    return {
      ok: false,
      errors: ['Grade bands must be an array of { grade, min_percent } objects.'],
      bands: null,
    };
  }
  if (raw.length === 0) {
    return { ok: false, errors: ['At least one grade band is required.'], bands: null };
  }
  if (raw.length > 20) {
    return { ok: false, errors: ['A maximum of 20 grade bands is supported.'], bands: null };
  }

  const bands = [];
  const seenGrades = new Set();
  const seenThresholds = new Set();

  raw.forEach((band, index) => {
    const row = index + 1;
    const grade = String(band?.grade ?? band?.label ?? '').trim();
    const min = numberOrNull(band?.min_percent ?? band?.min ?? band?.threshold);

    if (!grade) {
      errors.push(`Band ${row}: a grade label is required.`);
      return;
    }
    if (grade.length > 12) {
      errors.push(`Band ${row}: grade labels must be 12 characters or fewer.`);
      return;
    }
    if (min === null) {
      errors.push(`Band ${row}: minimum percentage is required.`);
      return;
    }
    if (min < 0 || min > 100) {
      errors.push(`Band ${row}: minimum percentage must be between 0 and 100.`);
      return;
    }

    const gradeKey = grade.toLowerCase();
    if (seenGrades.has(gradeKey)) {
      errors.push(`Band ${row}: grade "${grade}" is already used.`);
      return;
    }
    const threshold = round2(min);
    if (seenThresholds.has(threshold)) {
      errors.push(`Band ${row}: another band already starts at ${threshold}%.`);
      return;
    }

    seenGrades.add(gradeKey);
    seenThresholds.add(threshold);
    bands.push({ grade, min_percent: threshold });
  });

  if (errors.length === 0 && !bands.some((band) => band.min_percent === 0)) {
    errors.push('Add a band starting at 0 so every score gets a grade.');
  }

  return {
    ok: errors.length === 0,
    errors,
    bands: errors.length === 0 ? bands.sort((a, b) => b.min_percent - a.min_percent) : null,
  };
}

function gradeForPercentage(bands, percentage) {
  const value = numberOrNull(percentage);
  if (value === null || !Array.isArray(bands) || bands.length === 0) return null;
  const sorted = [...bands].sort((a, b) => b.min_percent - a.min_percent);
  for (const band of sorted) {
    if (value >= Number(band.min_percent)) return band.grade;
  }
  return null;
}

// ── component scoring (pure) ─────────────────────────────────────────────────

function unavailable(note, detail = {}) {
  return {
    pct: null,
    available: false,
    note,
    detail: { ...detail, available: false, status: 'not_available' },
  };
}

function scoreTests(rows) {
  const list = Array.isArray(rows) ? rows : [];
  if (list.length === 0) {
    return unavailable('No published test results for this student.', { tests_taken: 0, tests: [] });
  }

  const percentages = list
    .map((row) => numberOrNull(row.percentage))
    .filter((value) => value !== null);

  if (percentages.length === 0) {
    return unavailable('Published test results do not contain a percentage.', { tests_taken: 0, tests: [] });
  }

  // Weight by max_score when every paper carries a positive max_score so a
  // 5-mark quiz cannot equal a 100-mark final; fall back cleanly otherwise.
  let totalScore = 0;
  let totalMax = 0;
  for (const row of list) {
    const s = numberOrNull(row.score);
    const m = numberOrNull(row.max_score);
    if (s !== null && m !== null && m > 0) {
      totalScore += s;
      totalMax += m;
    }
  }
  const average = totalMax > 0
    ? (totalScore / totalMax) * 100
    : percentages.reduce((sum, value) => sum + value, 0) / percentages.length;
  return {
    pct: clampPercent(average),
    available: true,
    note: null,
    detail: {
      available: true,
      status: 'available',
      tests_taken: list.length,
      average: round2(average),
      best: round2(Math.max(...percentages)),
      lowest: round2(Math.min(...percentages)),
      tests: list.map((row) => ({
        assessment_id: Number(row.assessment_id),
        title: row.title || 'Test',
        subject: row.subject || null,
        percentage: clampPercent(row.percentage),
        rank: numberOrNull(row.rank),
        outcome: row.outcome || null,
      })),
    },
  };
}

/**
 * Assignments combine how much was handed in with how well it was marked.
 * A submission is not zero marks: an ungraded submission contributes to the
 * completion half only. With no graded work the score is the submission rate,
 * and the note says so. With no assignments (or none after enrolment) the
 * component is not available.
 */
function scoreAssignments(assignments, submissions, enrolledAt) {
  const enrolledTime = enrolledAt ? new Date(enrolledAt).getTime() : null;
  const relevant = (Array.isArray(assignments) ? assignments : []).filter((assignment) => {
    if (!Number.isFinite(enrolledTime) || !assignment.created_at) return true;
    const created = new Date(assignment.created_at).getTime();
    return Number.isNaN(created) || created >= enrolledTime;
  });

  if (relevant.length === 0) {
    return unavailable(
      Array.isArray(assignments) && assignments.length > 0
        ? 'No assignments were created after this student enrolled.'
        : 'No assignments in this cohort yet.',
      { assigned: 0, submitted: 0, graded: 0, submission_pct: null, graded_pct: null }
    );
  }

  const assignmentById = new Map(relevant.map((assignment) => [Number(assignment.id), assignment]));
  const mine = (Array.isArray(submissions) ? submissions : []).filter((submission) =>
    assignmentById.has(Number(submission.assignment_id))
  );

  const submitted = mine.length;
  const graded = mine.filter((submission) => numberOrNull(submission.grade) !== null);

  let gradedEarned = 0;
  let gradedPossible = 0;
  for (const submission of graded) {
    const assignment = assignmentById.get(Number(submission.assignment_id));
    const maxScore = numberOrNull(assignment?.max_score);
    if (maxScore === null || maxScore <= 0) continue;
    gradedEarned += numberOrNull(submission.grade) || 0;
    gradedPossible += maxScore;
  }

  const submissionPct = clampPercent((submitted / relevant.length) * 100);
  const gradedPct = gradedPossible > 0 ? clampPercent((gradedEarned / gradedPossible) * 100) : null;

  let pct;
  if (submissionPct !== null && gradedPct !== null) pct = round2((submissionPct + gradedPct) / 2);
  else if (gradedPct !== null) pct = gradedPct;
  else pct = submissionPct;

  return {
    pct,
    available: true,
    note: graded.length === 0
      ? 'No submissions have been graded yet; this score is the submission rate only.'
      : null,
    detail: {
      available: true,
      status: 'available',
      assigned: relevant.length,
      submitted,
      missing: Math.max(0, relevant.length - submitted),
      graded: graded.length,
      submission_pct: submissionPct,
      graded_pct: gradedPct,
      earned_marks: gradedPossible > 0 ? round2(gradedEarned) : null,
      possible_marks: gradedPossible > 0 ? round2(gradedPossible) : null,
    },
  };
}

function scoreAttendance(present, held) {
  const heldCount = numberOrNull(held);
  if (heldCount === null || heldCount <= 0) {
    return unavailable('No completed classes in this cohort yet.', { present: 0, held: 0, absent: 0 });
  }

  const attendanceCount = Math.max(0, Math.min(heldCount, numberOrNull(present) || 0));
  return {
    pct: clampPercent((attendanceCount / heldCount) * 100),
    available: true,
    note: null,
    detail: {
      available: true,
      status: 'available',
      present: attendanceCount,
      held: heldCount,
      absent: Math.max(0, heldCount - attendanceCount),
    },
  };
}

function scoreH5P(results, contentCount) {
  const assignedCount = Math.max(0, numberOrNull(contentCount) || 0);
  const usable = (Array.isArray(results) ? results : []).filter((result) => {
    const maxScore = numberOrNull(result.max_score);
    return maxScore !== null && maxScore > 0 && numberOrNull(result.score) !== null;
  });

  if (usable.length === 0) {
    return unavailable(
      assignedCount > 0
        ? 'No H5P results recorded for this student.'
        : 'No published H5P content in this cohort.',
      { content_assigned: assignedCount, attempted: 0, completed: 0, items: [] }
    );
  }

  const percentages = usable.map((result) => {
    const score = numberOrNull(result.score) || 0;
    const maxScore = numberOrNull(result.max_score) || 1;
    return (score / maxScore) * 100;
  });
  const denominator = Math.max(usable.length, assignedCount);
  const average = percentages.reduce((sum, value) => sum + value, 0) / denominator;

  return {
    pct: clampPercent(average),
    available: true,
    note: usable.length < assignedCount
      ? `Attempted ${usable.length} of ${assignedCount} published activities (unattempted count as 0%).`
      : null,
    detail: {
      available: true,
      status: 'available',
      content_assigned: assignedCount,
      attempted: usable.length,
      completed: usable.filter((result) => result.completed === true).length,
      average: round2(average),
      items: usable.map((result) => ({
        content_id: Number(result.content_id),
        title: result.title || 'H5P activity',
        score: numberOrNull(result.score),
        max_score: numberOrNull(result.max_score),
        percentage: clampPercent((numberOrNull(result.score) || 0) / (numberOrNull(result.max_score) || 1) * 100),
        completed: result.completed === true,
      })),
    },
  };
}

function participationPoints(counts) {
  const safe = counts || {};
  return (
    (numberOrNull(safe.messages) || 0) * 1 +
    (numberOrNull(safe.doubts) || 0) * 3 +
    (numberOrNull(safe.answers) || 0) * 2 +
    (numberOrNull(safe.h5p_opens) || 0) * 1
  );
}

/**
 * Participation is explicitly peer-normalised: the most active student in the
 * cohort earns 100, everyone else is a share of that. There is no hidden
 * "expected messages" constant to drift. If nobody has any recorded activity
 * (chat/doubts/H5P opens), the component is unavailable rather than a room
 * full of zeroes.
 */
function scoreParticipation(counts, cohortMaxPoints) {
  const safe = {
    messages: numberOrNull(counts?.messages) || 0,
    doubts: numberOrNull(counts?.doubts) || 0,
    answers: numberOrNull(counts?.answers) || 0,
    h5p_opens: numberOrNull(counts?.h5p_opens) || 0,
  };
  const points = participationPoints(safe);
  const maxPoints = numberOrNull(cohortMaxPoints);

  if (maxPoints === null || maxPoints <= 0) {
    return unavailable('No participation activity recorded in this cohort.', {
      ...safe,
      points,
      cohort_max_points: 0,
    });
  }

  return {
    pct: clampPercent((points / maxPoints) * 100),
    available: true,
    note: 'Participation is normalised to the most active student in this cohort.',
    detail: {
      available: true,
      status: 'available',
      ...safe,
      points,
      cohort_max_points: round2(maxPoints),
    },
  };
}

// ── weighting and cards (pure) ───────────────────────────────────────────────

function buildCard(student, template, scoredComponents) {
  const weights = template.weights;
  const availableWeight = round2(
    COMPONENT_KEYS.reduce(
      (sum, key) => sum + (scoredComponents[key]?.available ? (numberOrNull(weights[key]) || 0) : 0),
      0
    )
  );
  const totalWeight = round2(
    COMPONENT_KEYS.reduce((sum, key) => sum + (numberOrNull(weights[key]) || 0), 0)
  );
  const missingWeight = round2(Math.max(0, totalWeight - availableWeight));

  const components = COMPONENTS.map((definition) => {
    const scored = scoredComponents[definition.key] || unavailable('Component not scored.');
    const weight = numberOrNull(weights[definition.key]) || 0;
    const effectiveWeight = scored.available && availableWeight > 0
      ? round2((weight / availableWeight) * 100)
      : 0;
    const weightedPoints = scored.available && availableWeight > 0
      ? round2((scored.pct * weight) / availableWeight)
      : null;

    return {
      key: definition.key,
      label: definition.label,
      source: definition.source,
      formula: definition.formula,
      description: definition.description,
      weight,
      effective_weight: effectiveWeight,
      weighted_points: weightedPoints,
      pct: scored.pct,
      available: scored.available,
      note: scored.note,
      detail: scored.detail,
    };
  });

  const used = components.filter((component) => component.available);
  const computedRaw = availableWeight > 0
    ? used.reduce((sum, component) => sum + ((numberOrNull(component.pct) || 0) * component.weight), 0) / availableWeight
    : null;
  const computedPercentage = computedRaw === null ? null : round2(computedRaw);

  return {
    student_id: Number(student.student_id),
    name: student.name,
    roll_number: student.roll_number || null,
    enrolled_at: student.enrolled_at || null,
    weights: cloneWeights(weights),
    components,
    computed_percentage: computedPercentage,
    computed_grade: gradeForPercentage(template.grade_bands, computedPercentage),
    final_percentage: computedPercentage,
    final_grade: gradeForPercentage(template.grade_bands, computedPercentage),
    is_overridden: false,
    override: null,
    available_weight: availableWeight,
    missing_weight: missingWeight,
    weight_coverage_percent: totalWeight > 0 ? round2((availableWeight / totalWeight) * 100) : 0,
    is_complete: missingWeight === 0,
    missing_components: components
      .filter((component) => !component.available)
      .map((component) => ({ key: component.key, label: component.label, note: component.note })),
    computed_at: new Date().toISOString(),
  };
}

function overrideView(row) {
  if (!row) return null;
  const score = numberOrNull(row.score ?? row.override_score);
  if (score === null) return null;

  return {
    id: row.id ?? null,
    score: round2(score),
    remarks: row.remarks || null,
    by_id: row.overridden_by ?? null,
    by_name: row.overridden_by_name || null,
    at: row.overridden_at || null,
    computed_percentage_snapshot: numberOrNull(row.computed_percentage_snapshot ?? row.computed_percentage),
    computed_grade_snapshot: row.computed_grade_snapshot || null,
  };
}

/**
 * Apply a teacher override without destroying the computed card. The final
 * score and grade change; computed_percentage/computed_grade stay untouched so
 * the sheet can print both and the reason is auditable.
 */
function applyOverride(card, override, gradeBands) {
  const view = overrideView(override);
  if (!view) {
    return {
      ...card,
      override: null,
      final_percentage: card.computed_percentage,
      final_grade: card.computed_grade,
      is_overridden: false,
    };
  }

  return {
    ...card,
    override: view,
    final_percentage: view.score,
    final_grade: gradeForPercentage(gradeBands, view.score),
    is_overridden: true,
  };
}

function summariseCards(cards) {
  const finals = cards
    .map((card) => numberOrNull(card.final_percentage))
    .filter((value) => value !== null);
  const computed = cards
    .map((card) => numberOrNull(card.computed_percentage))
    .filter((value) => value !== null);

  return {
    total_students: cards.length,
    graded_students: finals.length,
    computed_students: computed.length,
    overridden: cards.filter((card) => card.is_overridden).length,
    average_final: finals.length
      ? round2(finals.reduce((sum, value) => sum + value, 0) / finals.length)
      : null,
    average_computed: computed.length
      ? round2(computed.reduce((sum, value) => sum + value, 0) / computed.length)
      : null,
    highest_final: finals.length ? round2(Math.max(...finals)) : null,
    lowest_final: finals.length ? round2(Math.min(...finals)) : null,
  };
}

// ── data loading ─────────────────────────────────────────────────────────────

function groupByStudent(rows, key = 'student_id') {
  const map = new Map();
  for (const row of rows || []) {
    const studentId = Number(row[key]);
    if (!Number.isFinite(studentId)) continue;
    if (!map.has(studentId)) map.set(studentId, []);
    map.get(studentId).push(row);
  }
  return map;
}

function emptyComponentData() {
  return {
    testsByStudent: new Map(),
    assignments: [],
    submissionsByStudent: new Map(),
    attendanceByStudent: new Map(),
    h5pContents: [],
    h5pResultsByStudent: new Map(),
    participationByStudent: new Map(),
    cohortParticipationMax: 0,
  };
}

async function loadBatch(tenantId, batchId) {
  const result = await pool.query(
    `SELECT b.id, b.name, b.start_date, b.end_date, b.course_id,
            c.title AS course_title
       FROM batches b
       LEFT JOIN courses c ON c.id = b.course_id AND c.tenant_id = $2
      WHERE b.id = $1 AND b.tenant_id = $2`,
    [batchId, tenantId]
  );
  return result.rows[0] || null;
}

async function loadRoster(tenantId, batchId, studentId = null) {
  const params = [batchId, tenantId];
  let filter = '';
  if (studentId !== null && studentId !== undefined) {
    params.push(Number(studentId));
    filter = ` AND bs.student_id = $${params.length}`;
  }
  const result = await pool.query(
    `SELECT u.id AS student_id, u.name, u.roll_number, u.email,
            bs.enrolled_at, bs.status
       FROM batch_students bs
       JOIN users u ON u.id = bs.student_id AND u.tenant_id = $2
      WHERE bs.batch_id = $1 AND bs.tenant_id = $2 AND bs.status = 'active'${filter}
      ORDER BY u.name ASC, u.id ASC`,
    params
  );
  return result.rows.map((row) => ({
    ...row,
    student_id: Number(row.student_id),
  }));
}

function hydrateTemplate(row) {
  if (!row) return null;
  const weights = validateWeights(row.weights).weights || cloneWeights(DEFAULT_WEIGHTS);
  const bands = validateGradeBands(row.grade_bands).bands || cloneBands(DEFAULT_GRADE_BANDS);
  return {
    id: Number(row.id),
    tenant_id: Number(row.tenant_id),
    batch_id: row.batch_id === null || row.batch_id === undefined ? null : Number(row.batch_id),
    name: row.name || 'Report card',
    weights,
    grade_bands: bands,
    is_default: row.batch_id === null || row.batch_id === undefined,
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
  };
}

/**
 * Resolve the effective template: cohort first, then tenant default, then the
 * built-in defaults for a tenant created after migration 042. Every layer is
 * returned so the editor can show what it is editing and what it inherits.
 */
async function loadResolvedTemplate(tenantId, batchId) {
  const queries = [
    pool.query(
      `SELECT * FROM report_card_templates
        WHERE tenant_id = $1 AND batch_id IS NULL
        LIMIT 1`,
      [tenantId]
    ),
  ];

  if (batchId !== null && batchId !== undefined) {
    queries.push(
      pool.query(
        `SELECT * FROM report_card_templates
          WHERE tenant_id = $1 AND batch_id = $2
          LIMIT 1`,
        [tenantId, batchId]
      )
    );
  }

  const [tenantResult, cohortResult] = await Promise.all(queries);
  const tenantTemplate = hydrateTemplate(tenantResult.rows[0]);
  const cohortTemplate = cohortResult ? hydrateTemplate(cohortResult.rows[0]) : null;
  const template = cohortTemplate || tenantTemplate || builtinTemplate();

  return {
    template,
    template_source: cohortTemplate ? 'cohort' : (tenantTemplate ? 'tenant' : 'builtin'),
    cohort_template: cohortTemplate,
    tenant_template: tenantTemplate,
    defaults: builtinTemplate(),
  };
}

async function loadOverrides(tenantId, batchId, studentId = null) {
  const params = [tenantId, batchId];
  let filter = '';
  if (studentId !== null && studentId !== undefined) {
    params.push(Number(studentId));
    filter = ` AND o.student_id = $${params.length}`;
  }
  const result = await pool.query(
    `SELECT o.*, u.name AS overridden_by_name
       FROM report_card_overrides o
       LEFT JOIN users u ON u.id = o.overridden_by AND u.tenant_id = o.tenant_id
      WHERE o.tenant_id = $1 AND o.batch_id = $2${filter}`,
    params
  );

  const map = new Map();
  for (const row of result.rows) {
    map.set(String(row.student_id), row);
  }
  return map;
}

/**
 * One query per source table, not one per student. The tables are small at
 * cohort scale and ten parallel reads are cheaper than N+1 round trips.
 */
async function loadComponentData(tenantId, batchId, roster, { singleStudentId = null } = {}) {
  const isSingle = singleStudentId !== null && singleStudentId !== undefined;
  const sp = isSingle ? [batchId, tenantId, Number(singleStudentId)] : [batchId, tenantId];
  const sCol = (col) => (isSingle ? ` AND ${col} = $3` : '');
  const [
    testsResult,
    assignmentsResult,
    submissionsResult,
    attendanceResult,
    h5pContentsResult,
    h5pResultsResult,
    chatResult,
    doubtsResult,
    answersResult,
    h5pAccessResult,
    cohortMaxResult,
  ] = await Promise.all([
    pool.query(
      `SELECT r.student_id, r.assessment_id, r.score, r.max_score, r.percentage,
              r.rank, r.outcome, a.title, a.subject, a.starts_at
         FROM assessment_results r
         JOIN assessments a ON a.id = r.assessment_id
        WHERE a.batch_id = $1 AND a.tenant_id = $2 AND r.tenant_id = $2
          AND a.results_published_at IS NOT NULL${sCol('r.student_id')}
        ORDER BY a.starts_at ASC NULLS FIRST, a.id ASC`,
      sp
    ),
    pool.query(
      `SELECT a.id, a.title, a.max_score, a.due_date, a.created_at
         FROM assignments a
        WHERE a.batch_id = $1 AND a.tenant_id = $2
        ORDER BY a.created_at ASC NULLS FIRST, a.id ASC`,
      [batchId, tenantId]
    ),
    pool.query(
      `SELECT s.assignment_id, s.student_id, s.grade, s.submitted_at
         FROM assignment_submissions s
         JOIN assignments a ON a.id = s.assignment_id
        WHERE a.batch_id = $1 AND a.tenant_id = $2 AND s.tenant_id = $2${sCol('s.student_id')}`,
      sp
    ),
    pool.query(
      `SELECT bs.student_id,
              COUNT(DISTINCT lc.id)::int AS held,
              COUNT(DISTINCT lc.id) FILTER (
                WHERE cp.user_id IS NOT NULL
                  AND (
                    cp.status IN ('present', 'late')
                    OR (cp.status IS NULL AND cp.joined_at IS NOT NULL)
                  )
              )::int AS present
         FROM batch_students bs
         LEFT JOIN live_classes lc
           ON lc.batch_id = bs.batch_id
          AND lc.tenant_id = $2
          AND lc.status = 'completed'
          AND (bs.enrolled_at IS NULL OR lc.scheduled_at >= bs.enrolled_at)
         LEFT JOIN class_participants cp
           ON cp.class_id = lc.id
          AND cp.user_id = bs.student_id
          AND cp.tenant_id = $2
        WHERE bs.batch_id = $1 AND bs.tenant_id = $2 AND bs.status = 'active'${sCol('bs.student_id')}
        GROUP BY bs.student_id`,
      sp
    ),
    pool.query(
      `SELECT hc.id, hc.title, hc.max_score
         FROM h5p_contents hc
        WHERE hc.batch_id = $1 AND hc.tenant_id = $2 AND hc.is_published = TRUE
        ORDER BY hc.created_at ASC NULLS FIRST, hc.id ASC`,
      [batchId, tenantId]
    ),
    pool.query(
      `SELECT hcr.user_id AS student_id, hcr.content_id, hcr.score, hcr.max_score,
              hcr.completed, hcr.finished, hc.title
         FROM h5p_content_results hcr
         JOIN h5p_contents hc ON hc.id = hcr.content_id
        WHERE hc.batch_id = $1 AND hc.tenant_id = $2 AND hc.is_published = TRUE
          AND hcr.tenant_id = $2${sCol('hcr.user_id')}`,
      sp
    ),
    pool.query(
      `SELECT m.user_id AS student_id, COUNT(*)::int AS messages
         FROM batch_chat_messages m
         JOIN users u ON u.id = m.user_id AND u.tenant_id = $2 AND u.role = 'student'
        WHERE m.batch_id = $1 AND m.tenant_id = $2 AND m.is_deleted = FALSE${sCol('m.user_id')}
        GROUP BY m.user_id`,
      sp
    ),
    pool.query(
      `SELECT d.student_id, COUNT(*)::int AS doubts
         FROM batch_doubts d
         JOIN users u ON u.id = d.student_id AND u.tenant_id = $2 AND u.role = 'student'
        WHERE d.batch_id = $1 AND d.tenant_id = $2${sCol('d.student_id')}
        GROUP BY d.student_id`,
      sp
    ),
    pool.query(
      `SELECT da.user_id AS student_id, COUNT(*)::int AS answers
         FROM batch_doubt_answers da
         JOIN batch_doubts d ON d.id = da.doubt_id AND d.tenant_id = $2
         JOIN users u ON u.id = da.user_id AND u.tenant_id = $2 AND u.role = 'student'
        WHERE d.batch_id = $1 AND da.tenant_id = $2${sCol('da.user_id')}
        GROUP BY da.user_id`,
      sp
    ),
    pool.query(
      `SELECT a.user_id AS student_id, COUNT(*)::int AS h5p_opens
         FROM h5p_content_access a
         JOIN users u ON u.id = a.user_id AND u.tenant_id = $2 AND u.role = 'student'
        WHERE a.batch_id = $1 AND a.tenant_id = $2${sCol('a.user_id')}
        GROUP BY a.user_id`,
      sp
    ),
    isSingle
      ? pool.query(
          `SELECT COALESCE(MAX(pts), 0)::int AS max_pts FROM (
             SELECT bs.student_id,
                    COALESCE((SELECT COUNT(*) FROM batch_chat_messages m WHERE m.batch_id = $1 AND m.tenant_id = $2 AND m.user_id = bs.student_id AND m.is_deleted = FALSE), 0) * 1
                  + COALESCE((SELECT COUNT(*) FROM batch_doubts d WHERE d.batch_id = $1 AND d.tenant_id = $2 AND d.student_id = bs.student_id), 0) * 3
                  + COALESCE((SELECT COUNT(*) FROM batch_doubt_answers da JOIN batch_doubts d ON d.id = da.doubt_id AND d.tenant_id = $2 WHERE d.batch_id = $1 AND da.tenant_id = $2 AND da.user_id = bs.student_id), 0) * 2
                  + COALESCE((SELECT COUNT(*) FROM h5p_content_access ha WHERE ha.batch_id = $1 AND ha.tenant_id = $2 AND ha.user_id = bs.student_id), 0) * 1 AS pts
               FROM batch_students bs
              WHERE bs.batch_id = $1 AND bs.tenant_id = $2 AND bs.status = 'active'
           ) t`,
          [batchId, tenantId]
        )
      : Promise.resolve(null),
  ]);

  const participationByStudent = new Map();
  const addParticipation = (rows, field) => {
    for (const row of rows) {
      const studentId = Number(row.student_id);
      if (!Number.isFinite(studentId)) continue;
      const current = participationByStudent.get(studentId) || {
        messages: 0,
        doubts: 0,
        answers: 0,
        h5p_opens: 0,
      };
      current[field] += Number(row[field]) || 0;
      participationByStudent.set(studentId, current);
    }
  };
  addParticipation(chatResult.rows, 'messages');
  addParticipation(doubtsResult.rows, 'doubts');
  addParticipation(answersResult.rows, 'answers');
  addParticipation(h5pAccessResult.rows, 'h5p_opens');

  let cohortParticipationMax = 0;
  if (isSingle && cohortMaxResult) {
    cohortParticipationMax = Number(cohortMaxResult.rows[0]?.max_pts) || 0;
  } else {
    for (const student of roster) {
      const counts = participationByStudent.get(Number(student.student_id));
      const points = participationPoints(counts);
      if (points > cohortParticipationMax) cohortParticipationMax = points;
    }
  }

  const attendanceByStudent = new Map();
  for (const row of attendanceResult.rows) {
    attendanceByStudent.set(Number(row.student_id), {
      present: Number(row.present) || 0,
      held: Number(row.held) || 0,
    });
  }

  return {
    testsByStudent: groupByStudent(testsResult.rows),
    assignments: assignmentsResult.rows,
    submissionsByStudent: groupByStudent(submissionsResult.rows),
    attendanceByStudent,
    h5pContents: h5pContentsResult.rows,
    h5pResultsByStudent: groupByStudent(h5pResultsResult.rows),
    participationByStudent,
    cohortParticipationMax,
  };
}

// ── orchestration ────────────────────────────────────────────────────────────

function buildCards({ roster, template, overrides, data }) {
  const overrideMap = overrides instanceof Map ? overrides : new Map();
  const componentData = data || emptyComponentData();

  return (roster || []).map((student) => {
    const studentId = Number(student.student_id);
    const scored = {
      tests: scoreTests(componentData.testsByStudent.get(studentId) || []),
      assignments: scoreAssignments(
        componentData.assignments,
        componentData.submissionsByStudent.get(studentId) || [],
        student.enrolled_at
      ),
      attendance: (() => {
        const attendance = componentData.attendanceByStudent.get(studentId);
        return scoreAttendance(attendance?.present, attendance?.held);
      })(),
      h5p: scoreH5P(
        componentData.h5pResultsByStudent.get(studentId) || [],
        componentData.h5pContents.length
      ),
      participation: scoreParticipation(
        componentData.participationByStudent.get(studentId),
        componentData.cohortParticipationMax
      ),
    };

    const card = buildCard(student, template, scored);
    return applyOverride(card, overrideMap.get(String(studentId)), template.grade_bands);
  });
}

async function buildBatchCards(tenantId, batchId) {
  const [batch, roster, templateInfo, overrides] = await Promise.all([
    loadBatch(tenantId, batchId),
    loadRoster(tenantId, batchId),
    loadResolvedTemplate(tenantId, batchId),
    loadOverrides(tenantId, batchId),
  ]);

  const data = roster.length > 0
    ? await loadComponentData(tenantId, batchId, roster)
    : emptyComponentData();

  const students = buildCards({
    roster,
    template: templateInfo.template,
    overrides,
    data,
  });

  return {
    batch,
    ...templateInfo,
    students,
    summary: summariseCards(students),
    component_definitions: COMPONENTS,
    generated_at: new Date().toISOString(),
  };
}

async function buildStudentCard(tenantId, batchId, studentId) {
  const [batch, roster, templateInfo, overrides] = await Promise.all([
    loadBatch(tenantId, batchId),
    loadRoster(tenantId, batchId, studentId),
    loadResolvedTemplate(tenantId, batchId),
    loadOverrides(tenantId, batchId, studentId),
  ]);
  if (!batch || roster.length === 0) return null;

  const data = await loadComponentData(tenantId, batchId, roster, { singleStudentId: studentId });
  const cards = buildCards({
    roster,
    template: templateInfo.template,
    overrides,
    data,
  });
  const card = cards[0];
  if (!card) return null;
  return {
    card,
    batch,
    ...templateInfo,
  };
}

module.exports = {
  COMPONENTS,
  COMPONENT_KEYS,
  DEFAULT_WEIGHTS,
  DEFAULT_GRADE_BANDS,
  builtinTemplate,
  validateWeights,
  validateGradeBands,
  gradeForPercentage,
  scoreTests,
  scoreAssignments,
  scoreAttendance,
  scoreH5P,
  scoreParticipation,
  participationPoints,
  buildCard,
  applyOverride,
  summariseCards,
  buildCards,
  loadBatch,
  loadRoster,
  loadResolvedTemplate,
  loadOverrides,
  loadComponentData,
  buildBatchCards,
  buildStudentCard,
};
