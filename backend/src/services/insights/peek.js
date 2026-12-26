/**
 * "Peek" payloads — everything the record drawer needs, in one round trip.
 *
 * The drawer answers a single question: tell me the story of this row. That is
 * a KPI strip, a short trend, and the most recent things that happened, in the
 * same shape for every entity so the drawer component stays generic.
 *
 * Access control lives in the routes (requireBatchScope / canViewStudent), not
 * here: by the time these run the caller has already been proved to be allowed
 * to read the record.
 */
'use strict';

const db = require('../../config/database');

const round1 = (v) => (v === null || v === undefined ? null : Math.round(Number(v) * 10) / 10);
const num = (v) => (v === null || v === undefined ? 0 : Number(v));

/** Weekly attendance for one student across their batches. */
async function studentAttendanceTrend(tenantId, studentId, weeks = 8) {
  const { rows } = await db.query(
    `WITH batches AS (
       SELECT DISTINCT batch_id
         FROM batch_students
        WHERE tenant_id = $1 AND student_id = $2 AND status = 'active'
     ),
     cls AS (
       SELECT lc.id, lc.scheduled_at
         FROM live_classes lc
         JOIN batches b ON b.batch_id = lc.batch_id
        WHERE lc.tenant_id = $1
          AND lc.status IN ('completed', 'live')
          AND lc.scheduled_at >= NOW() - make_interval(weeks => $3)
     )
     SELECT to_char(date_trunc('week', c.scheduled_at), 'YYYY-MM-DD') AS week,
            COUNT(DISTINCT c.id)::int AS classes,
            COUNT(DISTINCT cp.class_id)::int AS attended
       FROM cls c
       LEFT JOIN class_participants cp ON cp.class_id = c.id AND cp.user_id = $2
      GROUP BY 1
      ORDER BY 1`,
    [tenantId, studentId, weeks]
  );

  return rows.map((r) => ({
    label: r.week,
    value: Number(r.classes) > 0
      ? Math.round((Number(r.attended) / Number(r.classes)) * 100)
      : null,
  }));
}

/** Weekly attendance for a whole batch (seats filled). */
async function batchAttendanceTrend(tenantId, batchId, weeks = 8) {
  const { rows } = await db.query(
    `WITH cls AS (
       SELECT id, scheduled_at
         FROM live_classes
        WHERE tenant_id = $1 AND batch_id = $2
          AND status IN ('completed', 'live')
          AND scheduled_at >= NOW() - make_interval(weeks => $3)
     ),
     seats AS (
       SELECT COUNT(*)::int AS students
         FROM batch_students
        WHERE tenant_id = $1 AND batch_id = $2 AND status = 'active'
     )
     SELECT to_char(date_trunc('week', c.scheduled_at), 'YYYY-MM-DD') AS week,
            COUNT(DISTINCT c.id)::int AS classes,
            COUNT(cp.id)::int AS joins,
            (SELECT students FROM seats) AS students
       FROM cls c
       LEFT JOIN class_participants cp ON cp.class_id = c.id
      GROUP BY 1
      ORDER BY 1`,
    [tenantId, batchId, weeks]
  );

  return rows.map((r) => {
    const capacity = Number(r.classes) * Number(r.students || 0);
    return {
      label: r.week,
      value: capacity > 0 ? Math.min(100, Math.round((Number(r.joins) / capacity) * 100)) : null,
    };
  });
}

async function studentPeek(tenantId, studentId) {
  const [userRes, batchesRes, paymentsRes, classesRes, doubtsRes, assessmentsRes, trend, metrics] = await Promise.all([
    db.query(
      `SELECT id, name, email, phone, role, is_suspended, created_at
         FROM users WHERE id = $1 AND tenant_id = $2`,
      [studentId, tenantId]
    ),
    db.query(
      `SELECT b.id, b.name, bs.remaining_units, bs.granted_units, bs.used_units,
              bs.access_status, bs.payment_status
         FROM batch_students bs
         JOIN batches b ON b.id = bs.batch_id
        WHERE bs.tenant_id = $1 AND bs.student_id = $2 AND bs.status = 'active'
        ORDER BY b.name`,
      [tenantId, studentId]
    ),
    db.query(
      `SELECT id, amount, payment_method, payment_status, receipt_number,
              COALESCE(payment_date, verified_at, created_at) AS at
         FROM payments
        WHERE tenant_id = $1 AND user_id = $2
        ORDER BY COALESCE(payment_date, verified_at, created_at) DESC NULLS LAST
        LIMIT 5`,
      [tenantId, studentId]
    ),
    db.query(
      `SELECT lc.title, lc.scheduled_at, cp.joined_at
         FROM class_participants cp
         JOIN live_classes lc ON lc.id = cp.class_id
        WHERE cp.user_id = $1 AND lc.tenant_id = $2
        ORDER BY cp.joined_at DESC
        LIMIT 5`,
      [studentId, tenantId]
    ),
    db.query(
      `SELECT id, title, status, created_at
         FROM batch_doubts
        WHERE tenant_id = $1 AND student_id = $2
        ORDER BY created_at DESC
        LIMIT 3`,
      [tenantId, studentId]
    ),
    db.query(
      `SELECT a.title, ar.percentage, ar.computed_at
         FROM assessment_results ar
         JOIN assessments a ON a.id = ar.assessment_id
        WHERE ar.student_id = $1
        ORDER BY ar.computed_at DESC
        LIMIT 4`,
      [studentId]
    ),
    studentAttendanceTrend(tenantId, studentId),
    require('./metrics').studentMetrics(db, tenantId, [studentId]),
  ]);

  const user = userRes.rows[0];
  if (!user) return null;
  const m = metrics.get(Number(studentId)) || {};

  const timeline = [
    ...paymentsRes.rows.map((p) => ({
      at: p.at,
      kind: 'payment',
      title: `₹${num(p.amount).toLocaleString('en-IN')} ${p.payment_status === 'completed' ? 'received' : p.payment_status}`,
      meta: [p.payment_method, p.receipt_number ? `receipt ${p.receipt_number}` : null].filter(Boolean).join(' · '),
    })),
    ...classesRes.rows.map((c) => ({
      at: c.joined_at,
      kind: 'class',
      title: c.title,
      meta: 'Joined live class',
    })),
    ...doubtsRes.rows.map((d) => ({
      at: d.created_at,
      kind: 'doubt',
      title: d.title,
      meta: `Doubt · ${d.status}`,
    })),
  ]
    .filter((t) => t.at)
    .sort((a, b) => new Date(b.at) - new Date(a.at))
    .slice(0, 8);

  return {
    subject: {
      id: user.id,
      name: user.name,
      subtitle: user.email,
      meta: batchesRes.rows[0]?.name || null,
      status: user.is_suspended ? 'suspended' : 'active',
    },
    kpis: [
      { key: 'attendance', label: 'Attendance', value: m.attendance_pct, unit: '%', tone: 'mint' },
      { key: 'score', label: 'Avg score', value: m.avg_score_pct, unit: '%', tone: 'lilac' },
      { key: 'dues', label: 'Outstanding', value: m.dues, unit: '₹', tone: m.dues > 0 ? 'amber' : 'mint' },
      { key: 'credits', label: 'Credits left', value: m.credits_left, unit: '', tone: 'sky' },
    ],
    trend: { label: 'Attendance · last 8 weeks', points: trend, unit: '%' },
    timeline,
    related: [
      {
        label: 'Batches',
        items: batchesRes.rows.map((b) => ({
          id: b.id,
          title: b.name,
          meta: `${num(b.remaining_units)} of ${num(b.granted_units)} credits left`,
          tone: b.access_status === 'locked' ? 'amber' : 'sky',
        })),
      },
      {
        label: 'Recent assessments',
        items: assessmentsRes.rows.map((a) => ({
          id: a.title,
          title: a.title,
          meta: `${round1(a.percentage)}%`,
          tone: num(a.percentage) >= 40 ? 'mint' : 'amber',
        })),
      },
    ],
  };
}

async function batchPeek(tenantId, batchId) {
  const [batchRes, teachersRes, atRiskRes, classesRes, trend, metrics] = await Promise.all([
    db.query(
      `SELECT b.id, b.name, b.start_date, b.end_date, b.is_active, b.is_demo_batch,
              c.title AS course_title
         FROM batches b
         JOIN courses c ON c.id = b.course_id
        WHERE b.id = $1 AND b.tenant_id = $2 AND b.deleted_at IS NULL`,
      [batchId, tenantId]
    ),
    db.query(
      `SELECT u.id, u.name FROM batch_teachers bt JOIN users u ON u.id = bt.teacher_id
        WHERE bt.batch_id = $1 AND bt.tenant_id = $2`,
      [batchId, tenantId]
    ),
    db.query(
      `SELECT u.id, u.name, bs.access_status, bs.remaining_units
         FROM batch_students bs
         JOIN users u ON u.id = bs.student_id
        WHERE bs.batch_id = $1 AND bs.tenant_id = $2 AND bs.status = 'active'
          AND bs.access_status = 'locked'
        ORDER BY bs.remaining_units ASC
        LIMIT 5`,
      [batchId, tenantId]
    ),
    db.query(
      `SELECT lc.id, lc.title, lc.scheduled_at, lc.status,
              (SELECT COUNT(*) FROM class_participants cp WHERE cp.class_id = lc.id)::int AS participants
         FROM live_classes lc
        WHERE lc.batch_id = $1 AND lc.tenant_id = $2
        ORDER BY lc.scheduled_at DESC
        LIMIT 5`,
      [batchId, tenantId]
    ),
    batchAttendanceTrend(tenantId, batchId),
    require('./metrics').batchMetrics(db, tenantId, [batchId]),
  ]);

  const batch = batchRes.rows[0];
  if (!batch) return null;
  const m = metrics.get(Number(batchId)) || {};

  return {
    subject: {
      id: batch.id,
      name: batch.name,
      subtitle: batch.course_title,
      meta: `${new Date(batch.start_date).toLocaleDateString('en-IN')} — ${new Date(batch.end_date).toLocaleDateString('en-IN')}`,
      status: batch.is_active ? 'active' : 'paused',
    },
    kpis: [
      { key: 'students', label: 'Students', value: m.students, unit: '', tone: 'sky' },
      { key: 'attendance', label: 'Attendance', value: m.attendance_pct, unit: '%', tone: 'mint' },
      { key: 'collection', label: 'Fees collected', value: m.collection_pct, unit: '%', tone: 'lilac' },
      { key: 'risk', label: 'Access locked', value: m.at_risk, unit: '', tone: m.at_risk > 0 ? 'amber' : 'mint' },
    ],
    trend: { label: 'Attendance · last 8 weeks', points: trend, unit: '%' },
    timeline: classesRes.rows.map((c) => ({
      at: c.scheduled_at,
      kind: 'class',
      title: c.title,
      meta: `${c.status} · ${c.participants} joined`,
    })),
    related: [
      {
        label: 'Needs attention',
        items: atRiskRes.rows.map((s) => ({
          id: s.id,
          title: s.name,
          meta: `Access locked · ${num(s.remaining_units)} credits`,
          tone: 'amber',
        })),
      },
      {
        label: 'Teachers',
        items: teachersRes.rows.map((t) => ({ id: t.id, title: t.name, meta: 'Faculty', tone: 'lilac' })),
      },
    ],
  };
}

/**
 * Staff peek — a teacher, manager or partner. Same shape as a student's so the
 * drawer stays one component; the KPIs are about their load, not their marks.
 */
async function staffPeek(tenantId, userId) {
  const [userRes, batchesRes, classesRes] = await Promise.all([
    db.query(
      'SELECT id, name, email, role, is_suspended, created_at FROM users WHERE id = $1 AND tenant_id = $2',
      [userId, tenantId]
    ),
    db.query(
      `SELECT b.id, b.name, b.is_active
         FROM batches b
        WHERE b.tenant_id = $1 AND b.deleted_at IS NULL
          AND (b.id IN (SELECT batch_id FROM batch_teachers WHERE teacher_id = $2 AND tenant_id = $1)
               OR b.id IN (SELECT batch_id FROM channel_partner_batches WHERE partner_id = $2))
        ORDER BY b.name`,
      [tenantId, userId]
    ),
    db.query(
      `SELECT lc.title, lc.scheduled_at, lc.status
         FROM live_classes lc
        WHERE lc.tenant_id = $1 AND lc.instructor_id = $2
        ORDER BY lc.scheduled_at DESC
        LIMIT 5`,
      [tenantId, userId]
    ),
  ]);

  const user = userRes.rows[0];
  if (!user) return null;
  const active = batchesRes.rows.filter((b) => b.is_active).length;

  return {
    subject: {
      id: user.id,
      name: user.name,
      subtitle: user.email,
      meta: String(user.role).replace('_', ' '),
      status: user.is_suspended ? 'suspended' : 'active',
    },
    kpis: [
      { key: 'batches', label: 'Batches', value: batchesRes.rows.length, unit: '', tone: 'sky' },
      { key: 'active', label: 'Active', value: active, unit: '', tone: 'mint' },
    ],
    trend: { label: 'Activity', points: [], unit: '' },
    timeline: classesRes.rows.map((c) => ({
      at: c.scheduled_at,
      kind: 'class',
      title: c.title,
      meta: c.status,
    })),
    related: [
      {
        label: 'Batches',
        items: batchesRes.rows.map((b) => ({
          id: b.id,
          title: b.name,
          meta: b.is_active ? 'Active' : 'Paused',
          tone: b.is_active ? 'mint' : 'amber',
        })),
      },
    ],
  };
}

module.exports = { studentPeek, batchPeek, staffPeek, studentAttendanceTrend, batchAttendanceTrend };
