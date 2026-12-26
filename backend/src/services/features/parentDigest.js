/**
 * parentDigest.js — the weekly parent digest.
 *
 * WHY THIS IS A FEATURE AND NOT AN EMAIL
 * A coaching institute's renewal decision is made by the director watching
 * whether parents are calmer on Monday than they were on Friday. One weekly
 * message per student — attendance, fee position, the classes coming up, the
 * last test score, and the notices the batch received — is what makes that
 * true, and it is the single strongest "this platform pays for itself" artefact
 * after the dues list. Classplus and Graphy send a version of this; Teachmint
 * does not send it to a guardian address the institute owns.
 *
 * THE CONSENT RULE, RESPECTED AT THE ONE DECISION POINT
 * Nothing here re-derives whether a message may go out. Preference resolution
 * belongs to src/email/preferences.js (`emailAllowedFor`) and the queue/suppress
 * write belongs to notificationService.queueEmail, which lands an email_outbox
 * row with status 'pending' OR 'suppressed' — that row is the DPDP evidence
 * trail. This file therefore:
 *   - never calls emailService directly,
 *   - never decides "transactional beats an opt-out" on its own,
 *   - passes category 'academic' so the student's existing switch governs it,
 *   - and re-checks the WhatsApp channel preference separately, because a
 *     WhatsApp opt-out is a different row (010 keys on channel x category).
 *
 * A quiet degradation, twice over: whatsappService may have no keys configured
 * (it then logs a mock and returns success), and email may not be configured (the
 * row stays pending in the outbox and is delivered when SMTP arrives). Neither
 * path throws into the cron.
 *
 * IDEMPOTENT BY TABLE, NOT BY HOPE
 * `parent_digest_runs` has a UNIQUE (tenant, student, batch, week_start) key.
 * A cron that restarts, a manual re-run after a wording fix, and a double-ticked
 * admin button all produce exactly one digest per student per week. Without it a
 * retried cron mails every parent in the institute twice, which is the fastest
 * way to lose a customer.
 */

'use strict';

const pool = require('../../config/database');
const templates = require('../../email/templates');
const L = require('../../email/templates/_layout');
const { emailAllowedFor } = require('../../email/preferences');
const notificationService = require('../notificationService');
const whatsappService = require('../whatsappService');
const quota = require('../quotaService');
const { toPaise, paiseToFixed } = require('../../utils/money');
const { toISTString } = require('../../utils/timezone');

const int = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
};
const inr = (value) => `₹${paiseToFixed(toPaise(value))}`;
const dayText = (value) => (value ? String(toISTString(value)).slice(0, 10) : '');
const dateKey = (d) => new Date(d).toISOString().slice(0, 10);

const DIGEST_TEMPLATE_KEY = 'parent_weekly_digest';
const DIGEST_CATEGORY = 'academic';
const WEEK_DAYS = 7;
const PER_TENANT_LIMIT = Math.max(1, Number(process.env.PARENT_DIGEST_BATCH) || 500);
// Per-student work is a handful of I/O-bound queries; a small pool overlaps them
// instead of running 500 students strictly one after another. claimRun/finishRun
// and quota.recordUsage are atomic, so concurrent students cannot double-send or
// lose a usage increment.
const DIGEST_CONCURRENCY = Math.max(1, Number(process.env.PARENT_DIGEST_CONCURRENCY) || 5);

// ── the email template, registered additively ────────────────────────────────

const digestTemplate = {
  key: DIGEST_TEMPLATE_KEY,
  category: DIGEST_CATEGORY,

  subject(data = {}) {
    const week = data.weekLabel || 'this week';
    return `${data.studentName || 'Your child'}: weekly update for ${week}`;
  },

  render(data = {}, ctx) {
    const attendanceLine = data.attendance
      ? `${data.attendance.present}/${data.attendance.held} classes attended${data.attendance.percent === null ? '' : ` (${data.attendance.percent} %)`}`
      : 'No classes completed this week';
    const feeLine = data.fee
      ? `${data.fee.access_locked ? 'Class access is on hold' : 'Access is active'} · outstanding ${data.fee.outstanding_inr || '₹0.00'}${data.fee.next_due_label ? ` · next due ${data.fee.next_due_label}` : ''}`
      : 'Fee position: up to date';

    const upcoming = (data.upcoming || []).slice(0, 5)
      .map((c) => `<li>${L.esc(c.when_ist)} — ${L.esc(c.title)}</li>`).join('');
    const notices = (data.announcements || []).slice(0, 3)
      .map((a) => `<li><strong>${L.esc(a.title)}</strong> ${L.esc(String(a.content || '').slice(0, 160))}</li>`).join('');

    const rows = [
      { label: 'Batch', value: data.batchName || '' },
      { label: 'Attendance', value: attendanceLine },
      { label: 'Fees', value: feeLine },
      data.lastTest ? { label: 'Most recent test', value: `${data.lastTest.score}/${data.lastTest.max_score} (${data.lastTest.percent} %) · ${data.lastTest.outcome === 'pass' ? 'Pass' : 'Keep going'}` } : null,
    ].filter(Boolean);

    const blocks = [
      L.p(`Dear Parent/Guardian of <strong>${L.esc(data.studentName || 'your child')}</strong>,`),
      L.p(`Here is the weekly picture for <strong>${L.esc(data.batchName || 'the batch')}</strong>.`),
      L.kv(rows),
      data.upcoming && data.upcoming.length
        ? `${L.strong('Classes coming up')}<ul style="margin:0 0 16px;padding-left:20px;">${upcoming}</ul>`
        : '',
      data.lastTest
        ? L.p(`Most recent published result: <strong>${L.esc(data.lastTest.title)}</strong> — ${L.esc(data.lastTest.score)}/${L.esc(data.lastTest.max_score)} (${L.esc(data.lastTest.percent)} %${data.lastTest.rank ? `, rank #${L.esc(data.lastTest.rank)}` : ''}).`)
        : '',
      data.announcements && data.announcements.length
        ? `${L.strong('Notices from the institute')}<ul style="margin:0 0 16px;padding-left:20px;">${notices}</ul>`
        : '',
      data.fee && data.fee.access_locked
        ? L.note('Classroom access is on hold until the outstanding balance is cleared. It restores automatically the moment a payment is recorded.')
        : '',
      L.p('Questions about any of this? Reply to this email or call the office — the batch teacher sees the same numbers.'),
      L.signOff(ctx, 'Class Office'),
    ];

    return {
      html: L.shell({ ctx, preheader: 'Your child’s week in one email.', title: 'Weekly progress update', blocks }),
      text: L.textShell({
        ctx,
        title: 'Weekly progress update',
        paragraphs: [
          `Dear Parent/Guardian of ${data.studentName || 'your child'},`,
          `Here is the weekly picture for ${data.batchName || 'the batch'}.`,
        ],
        rows: L.kvText(rows),
        signOffTeam: 'Class Office',
      }),
    };
  },
};

/**
 * Register the digest template with the lifecycle registry IF it is not already
 * there. The registry lives outside this file's ownership, so the sanctioned
 * templates file wins whenever it gains a native `parent_weekly_digest` entry —
 * this only fills the gap until it does, and it never overwrites.
 */
function ensureDigestTemplate() {
  try {
    if (templates.registry && !templates.registry[DIGEST_TEMPLATE_KEY]) {
      templates.registry[DIGEST_TEMPLATE_KEY] = digestTemplate;
      return { registered: true, source: 'feature_pack' };
    }
    return { registered: false, source: 'email_templates' };
  } catch (err) {
    console.error(`[DIGEST] Template registration failed: ${err.message}`);
    return { registered: false, source: 'none', error: err.message };
  }
}

// ── pure payload assembly ────────────────────────────────────────────────────

/**
 * The week's boundaries, Monday-anchored, in the deployment's own calendar.
 * Pure so the cron's window is testable without a clock trick.
 */
function weekWindow(reference = new Date()) {
  const base = new Date(reference);
  if (Number.isNaN(base.getTime())) throw new Error('Invalid digest reference date');
  const day = base.getUTCDay(); // 0 = Sunday
  const offsetToMonday = day === 0 ? -6 : 1 - day;
  const start = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth(), base.getUTCDate()));
  start.setUTCDate(start.getUTCDate() + offsetToMonday);
  const end = new Date(start.getTime());
  end.setUTCDate(end.getUTCDate() + WEEK_DAYS);
  return {
    week_start: dateKey(start),
    week_end: dateKey(end),
    label: `${dateKey(start)} to ${dateKey(new Date(end.getTime() - 86400000))}`,
  };
}

/**
 * Assemble one digest payload from already-read facts. No database, no channel
 * decisions — the test suite pins this shape directly.
 */
function assembleDigest(facts = {}) {
  const student = facts.student || {};
  const attendance = facts.attendance || { held: 0, present: 0 };
  const held = int(attendance.held, 0);
  const present = int(attendance.present, 0);
  const percent = held > 0 ? Math.round((present / held) * 10000) / 100 : null;

  const feeFacts = facts.fee || {};
  const outstandingPaise = Math.max(0, toPaise(feeFacts.outstanding_amount ?? 0));
  const fee = {
    access_status: feeFacts.access_status || 'active',
    access_locked: feeFacts.access_status === 'locked',
    outstanding_paise: outstandingPaise,
    outstanding_inr: outstandingPaise ? inr(feeFacts.outstanding_amount) : '₹0.00',
    paid_paise: Math.max(0, toPaise(feeFacts.paid_amount ?? 0)),
    total_paise: Math.max(0, toPaise(feeFacts.total_course_price ?? 0)),
    overdue_instalments: int(feeFacts.overdue_count, 0),
    next_due_date: feeFacts.next_due_date ? dateKey(new Date(feeFacts.next_due_date)) : null,
    next_due_label: feeFacts.next_due_date
      ? `${dayText(feeFacts.next_due_date)} (${inr(feeFacts.next_due_amount)})`
      : null,
  };

  const test = facts.lastTest || null;
  const lastTest = test
    ? {
      assessment_id: int(test.assessment_id, null),
      title: test.title || 'Test',
      subject: test.subject || null,
      score: Number(test.score),
      max_score: Number(test.max_score),
      percent: Number(test.percentage),
      rank: test.rank === null || test.rank === undefined ? null : int(test.rank, null),
      outcome: test.outcome || null,
      published_on: test.starts_at ? dayText(test.starts_at) : null,
    }
    : null;

  return {
    student_id: int(student.id, null),
    studentName: student.name || null,
    roll_number: student.roll_number || null,
    batch_id: int(student.batch_id, null),
    batchName: student.batch_name || null,
    course: student.course_title || null,
    week_start: facts.week_start || null,
    week_end: facts.week_end || null,
    weekLabel: facts.week_label || null,
    tenant_id: int(student.tenant_id, 1),
    attendance: { held, present, absent: Math.max(0, held - present), percent },
    fee,
    upcoming: (facts.upcoming || []).map((c) => ({
      class_id: int(c.id, null),
      title: c.title,
      when_ist: c.scheduled_at ? String(toISTString(c.scheduled_at)).replace('T', ' ') : '',
      duration_minutes: int(c.duration, 60),
    })),
    lastTest,
    announcements: (facts.announcements || []).map((a) => ({
      id: int(a.id, null),
      title: a.title,
      content: String(a.content || '').slice(0, 400),
      created_at: a.created_at,
    })),
    generated_at: new Date().toISOString(),
    // The email template reads exactly these fields.
    emailData: {
      studentName: student.name || null,
      batchName: student.batch_name || null,
      weekLabel: facts.week_label || null,
      attendance: { held, present, percent },
      fee,
      upcoming: (facts.upcoming || []).map((c) => ({ title: c.title, when_ist: c.scheduled_at ? String(toISTString(c.scheduled_at)).replace('T', ' ') : '' })),
      lastTest,
      announcements: (facts.announcements || []).map((a) => ({ title: a.title, content: String(a.content || '').slice(0, 160) })),
      userId: int(student.id, null),
      tenantId: int(student.tenant_id, 1),
    },
    whatsapp_text: [
      `*${student.name || 'Your child'}* — weekly update (${facts.week_label || ''})`,
      `Attendance: ${present}/${held} classes${percent === null ? '' : ` (${percent} %)`}`,
      `Fees: ${fee.access_locked ? 'access on hold' : 'active'}, outstanding ${fee.outstanding_inr}`,
      lastTest ? `Last test: ${lastTest.score}/${lastTest.max_score} (${lastTest.percent} %)` : null,
      `Next class: ${facts.upcoming && facts.upcoming.length ? dayText(facts.upcoming[0].scheduled_at) : 'not scheduled'}`,
    ].filter(Boolean).join('\n'),
  };
}

/**
 * PURE channel gate. A digest is an 'academic' message, so the blockable
 * categories govern it — and WhatsApp has its own consent row.
 * `emailPrefMap` / `whatsappPrefMap` are the shapes
 * preferences.getPreferenceMap() returns.
 */
function resolveChannels({ emailPrefMap = {}, whatsappPrefMap = {}, wantEmail = true, wantWhatsapp = false }) {
  const email = wantEmail ? emailAllowedFor(DIGEST_CATEGORY, emailPrefMap) : false;
  const whatsapp = wantWhatsapp ? emailAllowedFor(DIGEST_CATEGORY, whatsappPrefMap) : false;
  return {
    email,
    whatsapp,
    reasons: {
      email: email ? 'allowed' : 'preference_disabled',
      whatsapp: whatsapp ? 'allowed' : wantWhatsapp ? 'preference_disabled' : 'not_requested',
    },
  };
}

// ── the reads ────────────────────────────────────────────────────────────────

async function readStudentWeek(db, { tenantId, batchId, studentId, weekStart, weekEnd }) {
  const studentRes = await db.query(
    `SELECT u.id, u.name, u.roll_number, u.email, u.phone,
            u.guardian_email, u.guardian_phone,
            u.tenant_id, bs.batch_id, bs.status AS enrollment_status,
            bs.access_status, bs.total_course_price, bs.paid_amount, bs.pending_amount,
            b.name AS batch_name, c.title AS course_title
       FROM batch_students bs
       JOIN users u ON u.id = bs.student_id AND u.tenant_id = $1
       JOIN batches b ON b.id = bs.batch_id AND b.tenant_id = $1
       LEFT JOIN courses c ON c.id = b.course_id
      WHERE bs.tenant_id = $1 AND bs.batch_id = $2 AND bs.student_id = $3`,
    [tenantId, batchId, studentId]
  );
  const student = studentRes.rows[0];
  if (!student) return null;

  const [attendance, upcoming, lastTest, announcements, dues] = await Promise.all([
    db.query(
      `SELECT COUNT(*)::int AS held,
              COUNT(cp.id)::int AS present
         FROM live_classes lc
         LEFT JOIN class_participants cp ON cp.class_id = lc.id AND cp.user_id = $2
                                      AND cp.joined_at IS NOT NULL
        WHERE lc.tenant_id = $1 AND lc.batch_id = $3
          AND lc.status = 'completed'
          AND lc.scheduled_at >= $4::date AND lc.scheduled_at < $5::date`,
      [tenantId, studentId, batchId, weekStart, weekEnd]
    ),
    db.query(
      `SELECT id, title, scheduled_at, duration
         FROM live_classes
        WHERE tenant_id = $1 AND batch_id = $2
          AND status IN ('scheduled','live') AND scheduled_at >= NOW()
        ORDER BY scheduled_at LIMIT 5`,
      [tenantId, batchId]
    ),
    db.query(
      `SELECT r.assessment_id, r.score, r.max_score, r.percentage, r.rank, r.outcome,
              a.title, a.subject, a.starts_at
         FROM assessment_results r
         JOIN assessments a ON a.id = r.assessment_id AND a.tenant_id = $1
        WHERE r.tenant_id = $1 AND r.student_id = $2 AND a.batch_id = $3
          AND a.results_published_at IS NOT NULL
        ORDER BY a.starts_at DESC LIMIT 1`,
      [tenantId, studentId, batchId]
    ),
    db.query(
      `SELECT id, title, content, created_at
         FROM batch_announcements
        WHERE tenant_id = $1 AND batch_id = $2 AND COALESCE(is_deleted, false) = false
          AND created_at >= $3::date AND created_at < $4::date
        ORDER BY is_pinned DESC NULLS LAST, created_at DESC LIMIT 3`,
      [tenantId, batchId, weekStart, weekEnd]
    ),
    db.query(
      `SELECT COUNT(*) FILTER (WHERE fi.status = 'overdue')::int AS overdue_count,
              COALESCE(SUM(fi.amount) FILTER (WHERE fi.status IN ('pending','overdue')), 0) AS outstanding_amount,
              MIN(fi.due_date) FILTER (WHERE fi.status IN ('pending','overdue')) AS next_due_date,
              COALESCE(SUM(fi.amount) FILTER (WHERE fi.due_date = (
                  SELECT MIN(x.due_date) FROM fee_installments x
                   WHERE x.tenant_id = $1 AND x.batch_id = $3 AND x.student_id = $2
                     AND x.status IN ('pending','overdue')
              ) AND fi.status IN ('pending','overdue')), 0) AS next_due_amount
         FROM fee_installments fi
        WHERE fi.tenant_id = $1 AND fi.batch_id = $3 AND fi.student_id = $2`,
      [tenantId, studentId, batchId]
    ),
  ]);

  return {
    student,
    attendance: attendance.rows[0] || { held: 0, present: 0 },
    upcoming: upcoming.rows,
    lastTest: lastTest.rows[0] || null,
    announcements: announcements.rows,
    fee: {
      ...dues.rows[0],
      access_status: student.access_status,
      total_course_price: student.total_course_price,
      paid_amount: student.paid_amount,
      outstanding_amount: dues.rows[0]?.outstanding_amount ?? student.pending_amount,
    },
    week_start: weekStart,
    week_end: weekEnd,
  };
}

/**
 * Build one student's digest payload. Public, read-only, safe to call from the
 * preview endpoint — it sends nothing.
 */
async function buildDigest({ tenantId, batchId, studentId, client, weekStart }) {
  const db = client || pool;
  const window = weekStart ? { ...weekWindow(new Date(`${String(weekStart).slice(0, 10)}T00:00:00Z`)) } : weekWindow(new Date());
  const facts = await readStudentWeek(db, {
    tenantId: int(tenantId, 1),
    batchId: int(batchId, 0),
    studentId: int(studentId, 0),
    weekStart: window.week_start,
    weekEnd: window.week_end,
  });
  if (!facts) return null;
  return assembleDigest({ ...facts, week_label: window.label });
}

/**
 * Deliver one digest. Returns a per-channel outcome and NEVER throws: the caller
 * is a cron walking a roster, and one bad row must not stop the other 499.
 */
async function sendDigest({ digest, client, channels = { email: true, whatsapp: false }, prefMaps = {}, dryRun = false }) {
  const db = client || pool;
  const gate = resolveChannels({
    emailPrefMap: prefMaps.email || {},
    whatsappPrefMap: prefMaps.whatsapp || {},
    wantEmail: channels.email !== false,
    wantWhatsapp: channels.whatsapp === true,
  });
  const out = {
    student_id: digest.student_id,
    batch_id: digest.batch_id,
    week_start: digest.week_start,
    email: 'not_requested',
    whatsapp: 'not_requested',
    dry_run: Boolean(dryRun),
  };

  if (gate.email) {
    const data = digest.emailData;
    // Guardian address first, then the student's own — resolved by the caller in
    // `_guardianEmail` so this function stays a pure delivery step.
    const recipient = digest._guardianEmail || null;
    if (!recipient) {
      out.email = 'no_recipient';
    } else if (dryRun) {
      out.email = 'would_queue';
    } else {
      const queued = await notificationService.queueEmail({
        template: DIGEST_TEMPLATE_KEY,
        data,
        userId: digest.student_id,
        category: DIGEST_CATEGORY,
        to: recipient,
        source: 'parent_weekly_digest',
        tenantId: digest.tenant_id,
      });
      if (!queued.ok) {
        out.email = 'queue_failed';
        out.email_error = queued.error || queued.reason;
      } else {
        out.email = queued.status;
        out.outbox_id = queued.outboxId;
        // The digest is a tenant's message about its own student: pin the row to
        // that tenant so per-tenant mail metering and the bulk-credits invoice
        // count it against the right institute.
        if (queued.outboxId) {
          await db.query('UPDATE email_outbox SET tenant_id = $2 WHERE id = $1', [queued.outboxId, digest.tenant_id])
            .catch((err) => console.warn(`[DIGEST] outbox tenant pin failed: ${err.message}`));
        }
      }
    }
  } else if (channels.email !== false) {
    out.email = 'suppressed_preference';
  }

  if (gate.whatsapp) {
    if (dryRun) {
      out.whatsapp = 'would_send';
    } else {
      const phone = digest._guardianPhone || digest.phone || null;
      if (!phone) {
        out.whatsapp = 'no_phone';
      } else {
        try {
          const sent = await whatsappService.dispatchMessage({
            tenantId: digest.tenant_id,
            recipientPhone: phone,
            studentId: digest.student_id,
            triggerType: 'parent_weekly_digest',
            templateName: 'parent_weekly_digest',
            messageText: digest.whatsapp_text,
          });
          out.whatsapp = sent && sent.success ? (sent.mock ? 'mocked' : 'sent') : 'failed';
          if (sent && sent.success && !sent.mock) {
            await quota.recordUsage(digest.tenant_id, { whatsapp_sent: 1 });
          }
        } catch (err) {
          // Degrade quietly: a provider outage is not the director's problem at
          // 07:00, and the email half of the digest already went out.
          out.whatsapp = 'failed';
          out.whatsapp_error = err.message;
        }
      }
    }
  } else if (channels.whatsapp === true) {
    out.whatsapp = 'suppressed_preference';
  }

  return out;
}

/**
 * Has this student's digest for this week already run? Written before sending so
 * a crash mid-roster resumes rather than restarts.
 */
async function claimRun({ tenantId, studentId, batchId, weekStart, client, status = 'running' }) {
  const db = client || pool;
  try {
    const res = await db.query(
      `INSERT INTO parent_digest_runs (tenant_id, student_id, batch_id, week_start, status)
       VALUES ($1, $2, $3, $4::date, $5)
       ON CONFLICT (tenant_id, student_id, batch_id, week_start) DO NOTHING
       RETURNING id`,
      [int(tenantId, 1), int(studentId, 0), int(batchId, 0), String(weekStart).slice(0, 10), status]
    );
    if (res.rows.length) return { claimed: true, runId: res.rows[0].id };
    const existing = await db.query(
      `SELECT id, status FROM parent_digest_runs
        WHERE tenant_id = $1 AND student_id = $2 AND batch_id = $3 AND week_start = $4::date`,
      [int(tenantId, 1), int(studentId, 0), int(batchId, 0), String(weekStart).slice(0, 10)]
    );
    return { claimed: false, runId: existing.rows[0]?.id || null, priorStatus: existing.rows[0]?.status || null };
  } catch (err) {
    console.error(`[DIGEST] run claim failed: ${err.message}`);
    return { claimed: false, error: err.message };
  }
}

async function finishRun({ runId, result, client }) {
  if (!runId) return;
  const db = client || pool;
  try {
    await db.query(
      `UPDATE parent_digest_runs
          SET status = $2, email_status = $3, whatsapp_status = $4,
              outbox_id = $5, payload = $6::jsonb, completed_at = NOW()
        WHERE id = $1`,
      [runId,
        result.email === 'sent' || result.email === 'pending' || result.email === 'would_queue' ? 'completed'
          : result.email === 'suppressed_preference' ? 'suppressed'
            : result.email === 'queue_failed' ? 'failed' : 'completed',
        result.email || null,
        result.whatsapp || null,
        result.outbox_id || null,
        JSON.stringify({ week_start: result.week_start, batch_id: result.batch_id, student_id: result.student_id }),
      ]
    );
  } catch (err) {
    console.warn(`[DIGEST] run ${runId} completion write failed: ${err.message}`);
  }
}

/**
 * THE CRON BODY. Weekly, per tenant, bounded per tenant so one large institute
 * cannot hold the mutex for an hour. Returns counts for the log line; never
 * throws.
 */
async function runWeeklyParentDigest({ tenantId, weekStart, channels = { email: true, whatsapp: false }, limit = PER_TENANT_LIMIT, dryRun = false, client } = {}) {
  ensureDigestTemplate();
  const db = client || pool;
  const id = int(tenantId, 1) || 1;
  const window = weekStart
    ? weekWindow(new Date(`${String(weekStart).slice(0, 10)}T00:00:00Z`))
    : weekWindow(new Date(Date.now() - 86400000)); // yesterday: the week that just closed

  const summary = {
    tenant_id: id,
    week_start: window.week_start,
    week_label: window.label,
    students_considered: 0,
    queued: 0,
    suppressed: 0,
    skipped_already_sent: 0,
    no_recipient: 0,
    whatsapp_requested: 0,
    whatsapp_sent: 0,
    failed: 0,
    dry_run: Boolean(dryRun),
    rows: [],
  };

  let roster;
  try {
    roster = await db.query(
      `SELECT bs.batch_id, bs.student_id
         FROM batch_students bs
         JOIN users u ON u.id = bs.student_id AND u.tenant_id = $1
         JOIN batches b ON b.id = bs.batch_id AND b.tenant_id = $1
        WHERE bs.tenant_id = $1
          AND bs.status = 'active'
          AND COALESCE(u.is_demo, false) = false
          AND COALESCE(u.is_active, true) = true
          AND b.is_active = true AND b.deleted_at IS NULL
          AND (COALESCE(u.guardian_email, u.email) IS NOT NULL OR COALESCE(u.guardian_phone, u.phone) IS NOT NULL)
        ORDER BY bs.batch_id, bs.student_id
        LIMIT ${Math.max(1, int(limit, PER_TENANT_LIMIT))}`,
      [id]
    );
  } catch (err) {
    console.error(`[DIGEST] roster read failed for tenant ${id}: ${err.message}`);
    summary.failed++;
    summary.error = err.message;
    return summary;
  }

  // Bounded concurrency over the roster. Each student is independent (claimRun
  // dedups on the unique week key), so overlapping the per-student query bursts
  // is safe. Results are collected by roster index so summary.rows keeps a
  // deterministic order regardless of completion order.
  const rosterRows = roster.rows;
  const rowResults = new Array(rosterRows.length);
  let cursor = 0;
  const workerCount = Math.min(DIGEST_CONCURRENCY, rosterRows.length);
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (cursor < rosterRows.length) {
      const i = cursor++;
      const row = rosterRows[i];
      summary.students_considered++;
      const claim = await claimRun({
        tenantId: id, studentId: row.student_id, batchId: row.batch_id,
        weekStart: window.week_start, client: db,
      });
      if (!claim.claimed) {
        summary.skipped_already_sent++;
        continue;
      }
      try {
        const facts = await readStudentWeek(db, {
          tenantId: id, batchId: row.batch_id, studentId: row.student_id,
          weekStart: window.week_start, weekEnd: window.week_end,
        });
        if (!facts) {
          summary.failed++;
          continue;
        }
        const digest = assembleDigest({ ...facts, week_label: window.label });
        // Recipient resolution: a guardian address first, else the student's own.
        digest._guardianEmail = facts.student.guardian_email || facts.student.email || null;
        digest._guardianPhone = facts.student.guardian_phone || facts.student.phone || null;

        const [emailMap, whatsappMap] = await Promise.all([
          readPrefMap(db, row.student_id, 'email'),
          channels.whatsapp ? readPrefMap(db, row.student_id, 'whatsapp') : Promise.resolve({}),
        ]);

        const result = await sendDigest({
          digest, client: db, channels,
          prefMaps: { email: emailMap, whatsapp: whatsappMap },
          dryRun,
        });
        if (result.email === 'pending' || result.email === 'sent' || result.email === 'would_queue') summary.queued++;
        else if (result.email === 'suppressed_preference') summary.suppressed++;
        else if (result.email === 'no_recipient') summary.no_recipient++;
        else if (result.email === 'queue_failed') summary.failed++;
        if (result.whatsapp === 'sent' || result.whatsapp === 'mocked') summary.whatsapp_sent++;
        if (channels.whatsapp) summary.whatsapp_requested++;
        rowResults[i] = { student_id: digest.student_id, email: result.email, whatsapp: result.whatsapp };
        await finishRun({ runId: claim.runId, result: { ...result, email: dryRun ? 'pending' : result.email }, client: db });
        if (!dryRun && (result.email === 'pending' || result.email === 'sent')) {
          await quota.recordUsage(id, { emails_sent: 1 });
        }
      } catch (err) {
        summary.failed++;
        console.error(`[DIGEST] student ${row.student_id} batch ${row.batch_id} failed: ${err.message}`);
      }
    }
  }));
  for (const r of rowResults) if (r) summary.rows.push(r);

  return summary;
}

async function readPrefMap(db, userId, channel) {
  try {
    const res = await db.query(
      'SELECT category, enabled FROM communication_preferences WHERE user_id = $1 AND channel = $2',
      [userId, channel]
    );
    const map = {};
    for (const r of res.rows) map[r.category] = !!r.enabled;
    return map;
  } catch (err) {
    console.warn(`[DIGEST] ${channel} preferences unreadable (${err.message}) — falling back to category defaults`);
    return {};
  }
}

/**
 * Fleet entry point for the cron: every non-cancelled tenant, one bounded pass.
 */
async function runWeeklyDigestFleet(opts = {}) {
  const ids = await quota.listActiveTenantIds();
  const totals = { tenants: 0, students: 0, queued: 0, suppressed: 0, skipped: 0, whatsapp: 0, failed: 0, per_tenant: [] };
  for (const id of ids) {
    // Opt-IN, not opt-out. The owner of this deployment rejected the parent
    // loop ("we do not need the parent loop and all") but the Sunday cron had
    // been mailing and WhatsApp-ing parents since before that conversation,
    // because nothing ever switched it off. Defaulting to off makes the
    // rejection real without deleting the feature; an institute that wants the
    // digest turns on `parent_digest_enabled` and it behaves as before.
    const { getTenantSetting } = require('../../middleware/scope');
    const enabled = await getTenantSetting(id, 'parent_digest_enabled', 'false');
    if (String(enabled).toLowerCase() !== 'true') {
      totals.tenants++;
      totals.per_tenant.push({ tenant_id: id, queued: 0, suppressed: 0, skipped: 0, failed: 0, disabled: true });
      continue;
    }
    const summary = await runWeeklyParentDigest({ ...opts, tenantId: id });
    totals.tenants++;
    totals.students += summary.students_considered;
    totals.queued += summary.queued;
    totals.suppressed += summary.suppressed;
    totals.skipped += summary.skipped_already_sent;
    totals.whatsapp += summary.whatsapp_sent;
    totals.failed += summary.failed;
    totals.per_tenant.push({ tenant_id: summary.tenant_id, queued: summary.queued, suppressed: summary.suppressed, skipped: summary.skipped_already_sent, failed: summary.failed });
  }
  return totals;
}

module.exports = {
  DIGEST_TEMPLATE_KEY,
  DIGEST_CATEGORY,
  weekWindow,
  assembleDigest,
  resolveChannels,
  ensureDigestTemplate,
  digestTemplate,
  buildDigest,
  sendDigest,
  runWeeklyParentDigest,
  runWeeklyDigestFleet,
  claimRun,
  readStudentWeek,
};
