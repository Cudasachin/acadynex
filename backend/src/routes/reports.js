/**
 * reports.js — the director's read-only screens and every artefact they print.
 *
 * Three families of endpoints, all scoped to the CALLER's tenant:
 *   1. /export/:kind      — XLSX, quote-aware CSV and printable HTML for the six
 *                           datasets in services/features/exportService.js.
 *   2. /settlement        — the 0 % commission proof, per transaction.
 *      /recovered-money   — the "money you recovered" widget.
 *      /usage             — the published usage meter with hard numbers.
 *   3. /digest            — weekly parent digest preview and manual run.
 *
 * TENANCY RULES ENFORCED HERE, NOT DOWNSTREAM
 *   - No handler reads `tenant_id` from a query, body or param. The tenant comes
 *     from `tenantIdOf(req.user)`, which `auth` has already normalised.
 *   - A `batch_id` filter is validated against the tenant before it reaches a
 *     service, because the services trust their caller on the batch (they scope
 *     rows by tenant, but a foreign batch id would still return an empty-but-
 *     structured answer, which tells an attacker the id exists).
 *   - Date filters are coerced to 'YYYY-MM-DD' and interpreted in IST, matching
 *     how the product displays every other date to this user.
 *   - The HTML export is the one non-download response: it is a document the
 *     director prints, so it is served inline and everything else is
 *     Content-Disposition: attachment.
 */

'use strict';

const express = require('express');
const router = express.Router();

const pool = require('../config/database');
const { auth, authorize,  requireManagerPermission } = require('../middleware/auth');
const { reportExportLimiter } = require('../middleware/security');
const { tenantIdOf } = require('../middleware/scope');

const exporter = require('../services/features/exportService');
const settlement = require('../services/features/settlementTransparency');
const recovered = require('../services/features/recoveredMoney');
const usageMeter = require('../services/features/usageMeter');
const digest = require('../services/features/parentDigest');
const learningAnalytics = require('../services/features/learningAnalytics');
const riskTrend = require('../services/features/riskTrend');

// ── helpers ──────────────────────────────────────────────────────────────────

/** 'YYYY-MM-DD' or null. Anything else is a client bug, not a fuzzy date. */
function isoDate(value) {
  if (!value) return null;
  const s = String(value).trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
}

const positiveInt = (value, fallback = null) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
};

/**
 * A batch filter is only honoured when the batch belongs to the caller's
 * institute. Returns { batchId } or { error, status }.
 */
async function resolveBatch(req, res) {
  const raw = req.query.batch_id ?? req.body?.batch_id ?? req.params.batchId ?? null;
  if (raw === null || raw === '') return { batchId: null };
  const batchId = positiveInt(raw, null);
  if (!batchId) {
    res.status(400).json({ error: 'batch_id must be a positive integer' });
    return { error: true };
  }
  const check = await pool.query(
    'SELECT id FROM batches WHERE id = $2 AND tenant_id = $1 AND deleted_at IS NULL',
    [tenantIdOf(req.user), batchId]
  );
  if (!check.rows.length) {
    // Same shape as "not found for your filters" — a foreign batch must not be
    // distinguishable from one that does not exist.
    res.status(404).json({ error: 'Batch not found' });
    return { error: true };
  }
  return { batchId };
}

/** Institute block for the printable header, from the caller's own tenant row. */
async function instituteBlock(tenantId) {
  try {
    const res = await pool.query(
      `SELECT key, value FROM system_settings
        WHERE key LIKE 'institute_%' AND (tenant_id = $1 OR tenant_id = 1)
        ORDER BY tenant_id DESC`,
      [tenantId]
    );
    const out = {};
    for (const row of res.rows) {
      const short = row.key.replace('institute_', '');
      if (!(short in out)) out[short] = row.value;
    }
    return out;
  } catch (err) {
    console.warn(`[REPORTS] institute block unreadable: ${err.message}`);
    return {};
  }
}

/** Fire-and-forget audit of an export. Never fails the download it describes. */
function logExport({ req, kind, format, rowCount, filters }) {
  pool.query(
    `INSERT INTO feature_export_log (tenant_id, kind, format, row_count, filters, requested_by, requester_role)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
    [
      tenantIdOf(req.user),
      String(kind).slice(0, 40),
      String(format).slice(0, 10),
      Math.max(0, Number(rowCount) || 0),
      JSON.stringify(filters || {}),
      req.user.id,
      req.user.role || null,
    ]
  ).catch((err) => console.warn(`[REPORTS] export audit failed: ${err.message}`));
}

// ── 4. learning analytics (the pedagogical layer) ────────────────────────────

/**
 * GET /api/reports/learning-analytics?batch_id=&min_score=&limit=
 *
 * The at-risk list for a batch: every active enrolment scored 0-100 with the
 * reasons behind the score, plus the cohort funnel and the batch's mastery
 * profile.
 *
 * A `batch_id` is REQUIRED here (unlike the other report endpoints, which
 * tolerate "the whole institute"). Learning analytics without a cohort is
 * meaningless — "who is at risk" is a question about a class — and a
 * whole-institute run would scan every enrolment in the tenant on every
 * request.
 *
 * The batch is validated against the caller's tenant by resolveBatch(), so a
 * foreign batch id answers 404 exactly like a missing one.
 */
router.get('/learning-analytics', auth, authorize('admin', 'sub_admin', 'teacher'), async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const rawBatch = req.query.batch_id;
    if (!rawBatch) {
      return res.status(400).json({ error: 'batch_id is required' });
    }

    const batch = await resolveBatch(req, res);
    if (batch.error) return;

    // A teacher may only read a batch they are actually assigned to. The
    // generic `authorize` gate admits every teacher in the institute, and a
    // teacher's view of student risk is student-level personal data.
    if (req.user.role === 'teacher') {
      const assigned = await pool.query(
        'SELECT 1 FROM batch_teachers WHERE batch_id = $1 AND teacher_id = $2 LIMIT 1',
        [batch.batchId, req.user.id]
      );
      if (assigned.rows.length === 0) {
        return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
      }
    }

    const minScore = Number(req.query.min_score);
    const limit = Math.min(Math.max(Number(req.query.limit) || 100, 1), 500);

    const report = await learningAnalytics.getBatchLearningAnalytics({
      tenantId,
      batchId: batch.batchId,
    });

    const filtered = Number.isFinite(minScore)
      ? report.students.filter((s) => s.score >= minScore)
      : report.students;

    res.json({
      ...report,
      students: filtered.slice(0, limit),
      total_matching: filtered.length,
      at_risk: filtered.filter((s) => s.level === 'critical' || s.level === 'high').length,
    });
  } catch (error) {
    console.error('Learning analytics error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/reports/learning-analytics/trend?batch_id=&weeks=
 *
 * The score over time, for the students a teacher is already looking at. A
 * snapshot says "high risk"; a trend says "rising for three weeks", which is
 * the sentence that changes an intervention.
 */
router.get('/learning-analytics/trend', auth, authorize('admin', 'sub_admin', 'teacher'), async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    if (!req.query.batch_id) {
      return res.status(400).json({ error: 'batch_id is required' });
    }
    const batch = await resolveBatch(req, res);
    if (batch.error) return;

    if (req.user.role === 'teacher') {
      const assigned = await pool.query(
        'SELECT 1 FROM batch_teachers WHERE batch_id = $1 AND teacher_id = $2 AND tenant_id = $3 LIMIT 1',
        [batch.batchId, req.user.id, tenantId]
      );
      if (assigned.rows.length === 0) {
        return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
      }
    }

    const weeks = Math.min(Math.max(parseInt(req.query.weeks, 10) || 8, 2), 12);
    const students = await riskTrend.getBatchTrends({ tenantId, batchId: batch.batchId, weeks });
    res.json({ batch_id: batch.batchId, weeks, students });
  } catch (error) {
    console.error('Learning analytics trend error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

/**
 * GET /api/reports/learning-analytics/cohort?batch_id=
 *
 * The same cohort, but WITHOUT the per-student breakdown — a teacher asking
 * "how is this batch doing?" does not need every student's risk reasons, and
 * the cohort view is safe to put on a wall display.
 */
router.get('/learning-analytics/cohort', auth, authorize('admin', 'sub_admin', 'teacher'), async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const rawBatch = req.query.batch_id;
    if (!rawBatch) {
      return res.status(400).json({ error: 'batch_id is required' });
    }

    const batch = await resolveBatch(req, res);
    if (batch.error) return;

    if (req.user.role === 'teacher') {
      const assigned = await pool.query(
        'SELECT 1 FROM batch_teachers WHERE batch_id = $1 AND teacher_id = $2 LIMIT 1',
        [batch.batchId, req.user.id]
      );
      if (assigned.rows.length === 0) {
        return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
      }
    }

    const report = await learningAnalytics.getBatchLearningAnalytics({
      tenantId,
      batchId: batch.batchId,
    });

    // Aggregate only. The per-student rows are omitted deliberately.
    const { students, ...cohort } = report;
    res.json({
      ...cohort,
      // Average risk across the cohort — the number that answers "is this
      // batch getting worse?".
      avg_risk_score: students.length
        ? Number((students.reduce((a, s) => a + s.score, 0) / students.length).toFixed(1))
        : 0,
    });
  } catch (error) {
    console.error('Learning analytics cohort error:', error);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── catalogue ────────────────────────────────────────────────────────────────
/** What can be exported, and what each one prints. Cheap; used by the UI menu. */
router.get('/kinds', auth, (req, res) => {
  res.json({
    kinds: exporter.listKinds().map((key) => {
      const ds = exporter.getDataset(key);
      return {
        kind: key,
        title: ds.title,
        formats: ['csv', 'xlsx', 'html'],
        printable: Boolean(ds.printable),
        columns: ds.columns.map((c) => c.header),
      };
    }),
  });
});

// ── 1. exports ───────────────────────────────────────────────────────────────

/**
 * GET /api/reports/export/:kind?format=csv|xlsx|html
 *      &batch_id=&student_id=&from=&to=&attendance_filter=present|absent&limit=
 */
router.get('/export/:kind', auth, authorize('admin', 'sub_admin'), requireManagerPermission('reports', 'read'), reportExportLimiter, async (req, res) => {
  try {
    const kind = String(req.params.kind || '');
    if (!exporter.getDataset(kind)) {
      return res.status(400).json({ error: `Unknown export kind. Available: ${exporter.listKinds().join(', ')}` });
    }
    const format = String(req.query.format || 'csv').toLowerCase();
    if (!['csv', 'xlsx', 'html'].includes(format)) {
      return res.status(400).json({ error: 'format must be csv, xlsx or html' });
    }
    const { batchId, error: batchError } = await resolveBatch(req);
    if (batchError) return undefined;

    const tenantId = tenantIdOf(req.user);
    const from = isoDate(req.query.from);
    const to = isoDate(req.query.to);
    const studentId = positiveInt(req.query.student_id, null);
    // 'YYYY-MM-DD' straight through: each dataset converts the IST date against
    // its own column type (DATE vs naive TIMESTAMP vs TIMESTAMPTZ), which is the
    // only way a mixed set of columns can share one filter UI.
    const opts = {
      tenantId,
      batchId,
      studentId,
      from,
      to,
      limit: positiveInt(req.query.limit, null),
      attendanceFilter: ['present', 'absent'].includes(String(req.query.attendance_filter)) ? String(req.query.attendance_filter) : 'all',
      status: Array.isArray(req.query.status)
        ? req.query.status.map(String)
        : (req.query.status ? [String(req.query.status)] : undefined),
      filenameTag: batchId ? `batch-${batchId}` : '',
      meta: {
        filter_batch: batchId ? 'see rows' : 'all batches',
        filter_from: from || 'no start bound',
        filter_to: to || 'no end bound',
        plan: 'per tenant',
      },
    };

    if (format === 'html') opts.institute = await instituteBlock(tenantId);

    const rowCount = await exporter.sendExport({ res, kind, format, ...opts });
    logExport({ req, kind, format, rowCount, filters: { batch_id: batchId, from, to, student_id: studentId } });
    return undefined;
  } catch (err) {
    console.error('[REPORTS] export failed:', err.message);
    if (res.headersSent) {
      // A half-streamed workbook cannot be repaired; end it and let the client
      // see a truncated file rather than a corrupt HTTP response.
      return res.end();
    }
    return res.status(500).json({ error: 'Export failed', detail: err.message });
  }
});

/**
 * One student's printable mark sheet, built from the existing report-card
 * engine (assessmentController.buildReportCard) rather than a second
 * implementation of the same maths.
 */
router.get('/report-card/:studentId/print', auth, authorize('admin', 'sub_admin', 'teacher'), reportExportLimiter, async (req, res) => {
  try {
    const studentId = positiveInt(req.params.studentId, null);
    const batchId = positiveInt(req.query.batch_id, null);
    if (!studentId || !batchId) return res.status(400).json({ error: 'student id and batch_id are required' });

    const { canViewStudent, canAccessBatch } = require('../middleware/scope');
    if (!(await canViewStudent(req.user, studentId)) || !(await canAccessBatch(req.user, batchId))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    const assessmentController = require('../controllers/assessmentController');
    const card = await assessmentController.buildReportCard(studentId, batchId, tenantIdOf(req.user));
    const roster = await pool.query(
      `SELECT u.id, u.name, u.roll_number, b.name AS batch_name, b.start_date, b.end_date, c.title AS course_title
         FROM batch_students bs
         JOIN users u ON u.id = bs.student_id AND u.tenant_id = $1
         JOIN batches b ON b.id = bs.batch_id AND b.tenant_id = $1
         LEFT JOIN courses c ON c.id = b.course_id
        WHERE bs.student_id = $2 AND bs.batch_id = $3`,
      [tenantIdOf(req.user), studentId, batchId]
    );
    if (!roster.rows.length) return res.status(404).json({ error: 'Enrollment not found' });

    const html = exporter.renderReportCardHtml({
      ...card,
      student: roster.rows[0],
      batch: roster.rows[0],
    }, { institute: await instituteBlock(tenantIdOf(req.user)) });

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
    logExport({ req, kind: 'report_card', format: 'html', rowCount: 1, filters: { student_id: studentId, batch_id: batchId } });
    return undefined;
  } catch (err) {
    console.error('[REPORTS] report card print failed:', err.message);
    return res.status(500).json({ error: 'Could not build the report card' });
  }
});

// ── 2. the three admin screens ───────────────────────────────────────────────

/**
 * GET /api/reports/settlement?from=YYYY-MM-DD&to=YYYY-MM-DD&daily=1
 * The 0 % commission proof: gross collected, gateway fee, GST on the fee,
 * effective MDR, net settled, per transaction, plus the aggregator comparison.
 */
router.get('/settlement', auth, authorize('admin', 'sub_admin'), requireManagerPermission('reports', 'read'), async (req, res) => {
  try {
    const from = isoDate(req.query.from);
    const to = isoDate(req.query.to);
    // Default window: the current calendar month in IST. A director who opens
    // this screen is asking "what about this month", and answering with the whole
    // history makes the comparison line meaningless.
    const today = new Date(Date.now() + 5.5 * 3600 * 1000);
    const firstOfMonth = `${today.toISOString().slice(0, 7)}-01`;
    const range = { from: from || firstOfMonth, to: to || today.toISOString().slice(0, 10) };

    const report = await settlement.getSettlementTransparency({
      tenantId: tenantIdOf(req.user),
      from: range.from,
      to: range.to,
    });
    if (req.query.daily === '1' || req.query.daily === 'true') {
      report.daily = settlement.rollupByDay(report.per_transaction);
    }
    res.json(report);
    return undefined;
  } catch (err) {
    console.error('[REPORTS] settlement failed:', err.message);
    return res.status(500).json({ error: 'Could not build the settlement report' });
  }
});

/**
 * POST /api/reports/settlement/ledger  { rows: [ { transaction_reference,
 *   gross_amount | gross_paise, fee_amount | fee_paise, gst_amount?, net_amount?,
 *   refunded_amount?, settled_on, settlement_id?, payment_id? } ] }
 *
 * Import of the gateway's own settlement statement. Idempotent on
 * (tenant, gateway, reference) so re-uploading a month cannot double-count.
 */
router.post('/settlement/ledger', auth, authorize('admin', 'sub_admin'), requireManagerPermission('reports', 'write'), async (req, res) => {
  try {
    const rows = Array.isArray(req.body?.rows) ? req.body.rows : (Array.isArray(req.body) ? req.body : null);
    if (!rows || !rows.length) return res.status(400).json({ error: 'rows[] is required' });
    if (rows.length > 500) return res.status(400).json({ error: 'A maximum of 500 rows can be imported at once' });

    const result = await settlement.recordSettlementRows({
      tenantId: tenantIdOf(req.user),
      createdBy: req.user.id,
      rows,
    });
    res.status(200).json(result);
    return undefined;
  } catch (err) {
    console.error('[REPORTS] settlement import failed:', err.message);
    return res.status(500).json({ error: 'Could not record those settlement rows' });
  }
});

/** GET /api/reports/recovered-money?window_days=30&batch_id=&call_list=1 */
router.get('/recovered-money', auth, authorize('admin', 'sub_admin'), requireManagerPermission('reports', 'read'), async (req, res) => {
  try {
    const { batchId, error: batchError } = await resolveBatch(req);
    if (batchError) return undefined;
    const windowDays = Math.min(365, Math.max(1, positiveInt(req.query.window_days, 30)));
    const report = await recovered.getRecoveredMoney({
      tenantId: tenantIdOf(req.user),
      windowDays,
      batchId,
    });
    if (req.query.call_list === '1' || req.query.call_list === 'true') {
      report.call_list = recovered.callList(report, { limit: positiveInt(req.query.limit, 50) });
    }
    res.json(report);
    return undefined;
  } catch (err) {
    console.error('[REPORTS] recovered money failed:', err.message);
    return res.status(500).json({ error: 'Could not compute recovered money' });
  }
});

/**
 * GET /api/reports/usage — the published meter. Every line carries a hard
 * number against a cap, and the response refuses to publish a line that broke
 * that rule (lint_offences is non-empty only if something is wrong upstream).
 */
router.get('/usage', auth, authorize('admin', 'sub_admin'), requireManagerPermission('reports', 'read'), async (req, res) => {
  try {
    const meter = await usageMeter.getUsageMeter({ tenantId: tenantIdOf(req.user) });
    if (!meter.published) {
      console.error(`[REPORTS] usage meter for tenant ${meter.tenant_id} produced ${meter.lint_offences.length} un-published line(s)`);
    }
    res.json(meter);
    return undefined;
  } catch (err) {
    console.error('[REPORTS] usage meter failed:', err.message);
    return res.status(500).json({ error: 'Could not read the usage meter' });
  }
});

// ── 3. parent digest ─────────────────────────────────────────────────────────

/** GET /api/reports/digest/:studentId?batch_id=&week_start= — payload only. */
router.get('/digest/:studentId', auth, authorize('admin', 'sub_admin', 'teacher'), async (req, res) => {
  try {
    const studentId = positiveInt(req.params.studentId, null);
    if (!studentId) return res.status(400).json({ error: 'student id is required' });

    const { canViewStudent, canAccessBatch } = require('../middleware/scope');
    if (!(await canViewStudent(req.user, studentId))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    let { batchId, error: batchError } = await resolveBatch(req);
    if (batchError) return undefined;

    if (!batchId) {
      // Fallback to the student's active batch within the caller's scope
      const fallbackBatch = req.user.role === 'teacher'
        ? await pool.query(
            `SELECT bs.batch_id
               FROM batch_students bs
               JOIN batch_teachers bt ON bt.batch_id = bs.batch_id AND bt.teacher_id = $3
              WHERE bs.tenant_id = $1 AND bs.student_id = $2
              ORDER BY (bs.status = 'active') DESC, bs.batch_id DESC
              LIMIT 1`,
            [tenantIdOf(req.user), studentId, req.user.id]
          )
        : await pool.query(
            `SELECT bs.batch_id
               FROM batch_students bs
              WHERE bs.tenant_id = $1 AND bs.student_id = $2
              ORDER BY (bs.status = 'active') DESC, bs.batch_id DESC
              LIMIT 1`,
            [tenantIdOf(req.user), studentId]
          );
      batchId = fallbackBatch.rows[0]?.batch_id || null;
    }

    if (!batchId) return res.status(400).json({ error: 'student id and batch_id are required' });

    if (req.user.role === 'teacher' && !(await canAccessBatch(req.user, batchId))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }

    digest.ensureDigestTemplate();
    const payload = await digest.buildDigest({
      tenantId: tenantIdOf(req.user),
      batchId,
      studentId,
      weekStart: isoDate(req.query.week_start) || undefined,
    });
    if (!payload) return res.status(404).json({ error: 'No enrollment for that student and batch' });

    // Show the caller whether it WOULD send, without sending: the preference read
    // is the same one the queue uses, so a preview cannot promise a mail the
    // suppression rule would block.
    const { getPreferenceMap } = require('../email/preferences');
    const emailMap = await getPreferenceMap(studentId, 'email');
    const whatsappMap = await getPreferenceMap(studentId, 'whatsapp');
    res.json({
      digest: payload,
      channels: digest.resolveChannels({
        emailPrefMap: emailMap,
        whatsappPrefMap: whatsappMap,
        wantEmail: true,
        wantWhatsapp: req.query.whatsapp === '1' || req.query.whatsapp === 'true',
      }),
    });
    return undefined;
  } catch (err) {
    console.error('[REPORTS] digest preview failed:', err.message);
    return res.status(500).json({ error: 'Could not build the digest' });
  }
});

/**
 * POST /api/reports/digest/run { batch_id?, student_id?, week_start?, whatsapp?, limit?, dry_run? }
 * Manual trigger of the weekly digest. dry_run defaults to TRUE so a click cannot
 * mail every parent in the institute by accident; the body has to say otherwise.
 */
router.post('/digest/run', auth, authorize('admin', 'sub_admin', 'teacher'), reportExportLimiter, async (req, res) => {
  try {
    let { batchId, error: batchError } = await resolveBatch(req);
    if (batchError) return undefined;
    const studentId = positiveInt(req.body?.student_id, null);
    const tenantId = tenantIdOf(req.user);

    const { canViewStudent, canAccessBatch } = require('../middleware/scope');
    if (studentId && !(await canViewStudent(req.user, studentId))) {
      return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
    }
    if (!batchId && studentId) {
      const fb = await pool.query(
        `SELECT bs.batch_id FROM batch_students bs
          WHERE bs.tenant_id = $1 AND bs.student_id = $2
          ORDER BY (bs.status = 'active') DESC, bs.batch_id DESC LIMIT 1`,
        [tenantId, studentId]
      );
      batchId = fb.rows[0]?.batch_id || null;
    }
    if (req.user.role === 'teacher') {
      if (!batchId || !(await canAccessBatch(req.user, batchId))) {
        return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
      }
    }

    const dryRun = req.body?.dry_run === undefined ? true : Boolean(req.body.dry_run);

    const summary = batchId
      ? await runOneBatch({ tenantId, batchId, studentId, req, dryRun })
      : await digest.runWeeklyParentDigest({
        tenantId,
        weekStart: isoDate(req.body?.week_start) || undefined,
        channels: { email: true, whatsapp: Boolean(req.body?.whatsapp) },
        limit: Math.min(2000, positiveInt(req.body?.limit, 500)),
        dryRun,
      });

    res.json({ dry_run: dryRun, summary });
    return undefined;
  } catch (err) {
    console.error('[REPORTS] digest run failed:', err.message);
    return res.status(500).json({ error: 'Could not run the parent digest' });
  }
});

/**
 * Batch-scoped manual run: one batch's roster, same idempotency key, so the
 * "send this week's update for the Monday batch" button cannot re-mail students
 * who already received the cron copy.
 */
async function runOneBatch({ tenantId, batchId, studentId = null, req, dryRun }) {
  const window = digest.weekWindow(new Date(Date.now() - 86400000 + 5.5 * 3600 * 1000));
  const params = [tenantId, batchId];
  let studentClause = '';
  if (studentId) {
    params.push(studentId);
    studentClause = ` AND bs.student_id = $${params.length}`;
  }
  const roster = await pool.query(
    `SELECT bs.student_id
       FROM batch_students bs
       JOIN users u ON u.id = bs.student_id AND u.tenant_id = $1
      WHERE bs.tenant_id = $1 AND bs.batch_id = $2 AND bs.status = 'active'
        AND COALESCE(u.is_demo, false) = false${studentClause}
      ORDER BY bs.student_id
      LIMIT 1000`,
    params
  );
  const summary = {
    tenant_id: tenantId,
    batch_id: batchId,
    week_start: window.week_start,
    students_considered: roster.rows.length,
    queued: 0,
    suppressed: 0,
    skipped_already_sent: 0,
    no_recipient: 0,
    failed: 0,
    rows: [],
  };
  const { getPreferenceMap } = require('../email/preferences');
  for (const row of roster.rows) {
    const claim = await digest.claimRun({ tenantId, studentId: row.student_id, batchId, weekStart: window.week_start });
    if (!claim.claimed) {
      summary.skipped_already_sent++;
      continue;
    }
    const payload = await digest.buildDigest({ tenantId, batchId, studentId: row.student_id });
    if (!payload) { summary.failed++; continue; }
    payload._guardianEmail = null;
    payload._guardianPhone = null;
    const contacts = await pool.query(
      'SELECT COALESCE(guardian_email, email) AS email, COALESCE(guardian_phone, phone) AS phone FROM users WHERE id = $2 AND tenant_id = $1',
      [tenantId, row.student_id]
    );
    payload._guardianEmail = contacts.rows[0]?.email || null;
    payload._guardianPhone = contacts.rows[0]?.phone || null;

    const result = await digest.sendDigest({
      digest: payload,
      channels: { email: true, whatsapp: false },
      prefMaps: { email: await getPreferenceMap(row.student_id, 'email'), whatsapp: {} },
      dryRun,
    });
    if (result.email === 'pending' || result.email === 'sent' || result.email === 'would_queue') summary.queued++;
    else if (result.email === 'suppressed_preference') summary.suppressed++;
    else if (result.email === 'no_recipient') summary.no_recipient++;
    else summary.failed++;
    summary.rows.push({ student_id: payload.student_id, email: result.email });
  }
  return summary;
}

module.exports = router;
