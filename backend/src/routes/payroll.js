/**
 * payroll.js — faculty timesheets, rates and payout records.
 *
 * ACCESS MODEL
 *   - `teacher` may see their OWN timesheet and their OWN vouchers: the role gate
 *     allows the route, then the handler overwrites any requested teacher_id with
 *     req.user.id. A teacher asking for a colleague's hours is shown their own,
 *     which is both correct and non-disclosing.
 *   - Rate cards and voucher approval are admin/sub_admin only: a teacher must
 *     not be able to price themselves, and the institute owner signs the record.
 *
 * NOTHING HERE MOVES MONEY. A voucher is a record of what is owed; there is no
 * payment execution, no gateway call and no `payments` row created by this file
 * (see facultyPayroll.js for the reasoning and 016 for the CHECK constraints that
 * keep it that way).
 */

'use strict';

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));

const { auth, authorize, requirePermission, requireManagerPermission } = require('../middleware/auth');
const { tenantIdOf } = require('../middleware/scope');
const pool = require('../config/database');
const payroll = require('../services/features/facultyPayroll');
const exporter = require('../services/features/exportService');
const corpRules = require('../services/features/corporateRules');

// Flag: payroll.auto (kill-switch, missing row = enabled). try/catch so a missing
// flags table never 500s payroll at boot.
let flagCheck = (req, res, next) => next();
try {
  flagCheck = require('../services/featureFlags').requireFlag('payroll.auto');
} catch (_) { /* fail open */ }

let auditLog = async () => null;
try {
  ({ auditLog } = require('../services/auditLog'));
} catch (_) { /* best-effort */ }

async function audit(fields) {
  try { await auditLog(fields); } catch (err) {
    console.warn(`⚠️ [PAYROLL] audit failed: ${err.message}`);
  }
}

const staffAndTeachers = authorize('admin', 'sub_admin', 'teacher');
const adminsOnly = authorize('admin', 'sub_admin');
// Writes are money-moving, so a manager needs payroll:write specifically.
// The read routes stay on staffAndTeachers on purpose: a teacher is entitled
// to see their own timesheet and rates.
const adminsOnlyCanWrite = [adminsOnly, requireManagerPermission('payroll', 'write')];

const positiveInt = (value, fallback = null) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : fallback;
};
const isoDate = (value) => {
  if (!value) return null;
  const s = String(value).trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
};

/**
 * A teacher can never widen their own view. Admins/sub_admins may pass a
 * teacher_id to look at one person, or omit it for the whole institute.
 */
function effectiveTeacherId(req) {
  if (req.user.role === 'teacher') return req.user.id;
  return positiveInt(req.query.teacher_id ?? req.body?.teacher_id ?? req.params.teacherId, null);
}

// ── timesheet ────────────────────────────────────────────────────────────────

/** GET /api/payroll/timesheet?from=YYYY-MM-DD&to=YYYY-MM-DD&teacher_id= */
router.get('/timesheet', auth, staffAndTeachers, async (req, res) => {
  try {
    const teacherId = effectiveTeacherId(req);
    const report = await payroll.getPayroll({
      tenantId: tenantIdOf(req.user),
      from: isoDate(req.query.from) || undefined,
      to: isoDate(req.query.to) || undefined,
      teacherId,
    });
    res.json(report);
    return undefined;
  } catch (err) {
    console.error('[PAYROLL] timesheet failed:', err.message);
    return res.status(500).json({ error: 'Could not build the timesheet' });
  }
});

/** GET /api/payroll/entries?teacher_id= — the class-by-class rows behind a total */
router.get('/entries', auth, staffAndTeachers, async (req, res) => {
  try {
    const teacherId = effectiveTeacherId(req);
    const entries = await payroll.fetchPresence({
      tenantId: tenantIdOf(req.user),
      from: isoDate(req.query.from) || undefined,
      to: isoDate(req.query.to) || undefined,
      teacherId,
      limit: Math.min(20000, positiveInt(req.query.limit, 5000)),
    });
    // Every entry carries its minute arithmetic, so a teacher can check a day
    // they disagree with without anyone re-running the payroll.
    res.json({
      entries: entries.map((e) => ({
        teacher_id: e.teacher_id,
        teacher_name: e.teacher_name,
        class_id: e.class_id,
        class_title: e.class_title,
        batch_name: e.batch_name,
        date: e.class_date,
        joined_at: e.joined_at,
        left_at: e.left_at,
        scheduled_minutes: e.duration,
        present_minutes: e.minutes,
        capped: !e.left_at,
        payable: e.payable,
        exclusion_reason: e.exclusion_reason,
      })),
      count: entries.length,
    });
    return undefined;
  } catch (err) {
    console.error('[PAYROLL] entries failed:', err.message);
    return res.status(500).json({ error: 'Could not read the timesheet entries' });
  }
});

// ── rate card ────────────────────────────────────────────────────────────────

/** GET /api/payroll/rates?teacher_id= */
router.get('/rates', auth, staffAndTeachers, async (req, res) => {
  try {
    const grouped = await payroll.fetchRates({
      tenantId: tenantIdOf(req.user),
      teacherId: req.user.role === 'teacher' ? req.user.id : positiveInt(req.query.teacher_id, null),
    });
    const rows = Object.values(grouped).flat();
    res.json({
      rate_kinds: payroll.RATE_KINDS,
      rates: rows.map((r) => ({
        id: r.id,
        teacher_id: r.teacher_id,
        rate_kind: r.rate_kind,
        amount_paise: Number(r.amount_paise),
        amount_inr: Number(r.amount_paise) / 100,
        currency: r.currency,
        effective_from: r.effective_from,
        effective_to: r.effective_to,
        is_active: r.is_active,
        notes: r.notes,
      })),
      note: 'Rates are effective-dated in integer paise per hour or per class. Changing a rate never re-prices a closed period.',
    });
    return undefined;
  } catch (err) {
    console.error('[PAYROLL] rates read failed:', err.message);
    return res.status(500).json({ error: 'Could not read the rate card' });
  }
});

/**
 * POST /api/payroll/rates
 * { teacher_id, rate_kind: 'per_hour'|'per_class', amount_inr | amount_paise,
 *   effective_from, effective_to?, notes? }
 */
router.post('/rates', auth, adminsOnlyCanWrite, async (req, res) => {
  try {
    const body = req.body || {};
    const teacherId = positiveInt(body.teacher_id, null);
    if (!teacherId) return res.status(400).json({ error: 'teacher_id is required' });
    if (body.amount_paise === undefined && body.amount_inr === undefined && body.amount === undefined) {
      return res.status(400).json({ error: 'amount_inr or amount_paise is required' });
    }
    const amountPaise = body.amount_paise !== undefined
      ? Math.trunc(Number(body.amount_paise))
      : Math.round(Number(body.amount_inr ?? body.amount) * 100);
    if (!Number.isFinite(amountPaise) || amountPaise < 0) {
      return res.status(400).json({ error: 'amount must be zero or a positive number' });
    }

    const result = await payroll.upsertFacultyRate({
      tenantId: tenantIdOf(req.user),
      teacherId,
      rateKind: body.rate_kind,
      amountPaise,
      effectiveFrom: isoDate(body.effective_from) || undefined,
      effectiveTo: isoDate(body.effective_to) || null,
      createdBy: req.user.id,
      notes: body.notes,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.status(result.status).json({ rate: result.rate });
    return undefined;
  } catch (err) {
    console.error('[PAYROLL] rate write failed:', err.message);
    return res.status(500).json({ error: 'Could not save that rate' });
  }
});

// ── vouchers ─────────────────────────────────────────────────────────────────

/** GET /api/payroll/vouchers?from=&to=&status= */
router.get('/vouchers', auth, staffAndTeachers, async (req, res) => {
  try {
    const rows = await payroll.fetchVouchers({
      tenantId: tenantIdOf(req.user),
      from: isoDate(req.query.from),
      to: isoDate(req.query.to),
      teacherId: req.user.role === 'teacher' ? req.user.id : positiveInt(req.query.teacher_id, null),
      status: req.query.status ? String(req.query.status) : undefined,
    });
    res.json({
      vouchers: rows.map((v) => ({
        id: v.id,
        voucher_number: v.voucher_number,
        teacher_id: v.teacher_id,
        teacher_name: v.teacher_name,
        period_start: v.period_start,
        period_end: v.period_end,
        classes_count: v.classes_count,
        teaching_minutes: v.teaching_minutes,
        payable_paise: Number(v.payable_paise),
        adjustment_paise: Number(v.adjustment_paise),
        net_paise: Number(v.net_paise),
        payable_inr: Number(v.net_paise) / 100,
        status: v.status,
        raised_at: v.raised_at,
        approved_at: v.approved_at,
        notes: v.notes,
        rate_snapshot: v.rate_snapshot,
      })),
      money_moved: false,
      note: 'Vouchers are records of what is owed. Payment is executed by the institute, outside Acadynex.',
    });
    return undefined;
  } catch (err) {
    console.error('[PAYROLL] vouchers failed:', err.message);
    return res.status(500).json({ error: 'Could not read the payout vouchers' });
  }
});

/** POST /api/payroll/vouchers { teacher_id?, from, to, notes? } — raise/refresh for one or all teachers. */
router.post('/vouchers', auth, adminsOnlyCanWrite, async (req, res) => {
  try {
    const teacherId = positiveInt(req.body?.teacher_id, null);
    const common = {
      tenantId: tenantIdOf(req.user),
      from: isoDate(req.body?.from) || undefined,
      to: isoDate(req.body?.to) || undefined,
      createdBy: req.user.id,
      notes: req.body?.notes,
    };
    if (teacherId) {
      const result = await payroll.createPayoutVoucher({ ...common, teacherId });
      if (!result.ok) return res.status(result.status).json({ error: result.error });
      res.status(201).json({ voucher: result.voucher, payroll: result.payroll, created: 1 });
      return undefined;
    }
    const batch = await payroll.createAllPayoutVouchers(common);
    if (!batch.ok) return res.status(batch.status).json({ error: batch.error });
    res.status(201).json({ created: batch.created, vouchers: batch.vouchers });
    return undefined;
  } catch (err) {
    console.error('[PAYROLL] voucher raise failed:', err.message);
    return res.status(500).json({ error: 'Could not raise that voucher' });
  }
});

/** PATCH /api/payroll/vouchers/:id { status: draft|approved|recorded|void } */
router.patch('/vouchers/:id', auth, adminsOnlyCanWrite, async (req, res) => {
  try {
    const voucherId = positiveInt(req.params.id, null);
    if (!voucherId) return res.status(400).json({ error: 'voucher id is required' });
    const result = await payroll.setVoucherStatus({
      tenantId: tenantIdOf(req.user),
      voucherId,
      status: req.body?.status,
      actorId: req.user.id,
    });
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    res.json({ voucher: result.voucher });
    return undefined;
  } catch (err) {
    console.error('[PAYROLL] voucher status failed:', err.message);
    return res.status(500).json({ error: 'Could not change that voucher' });
  }
});

// ── export ───────────────────────────────────────────────────────────────────

/**
 * GET /api/payroll/export?format=csv|xlsx|html&from=&to=&teacher_id=
 * Delegates to exportService's `payroll` dataset, so a payroll sheet and a dues
 * sheet are built by the same writer and share one set of money rules.
 */
router.get('/export', auth, staffAndTeachers, async (req, res) => {
  try {
    const tenantId = tenantIdOf(req.user);
    const teacherId = effectiveTeacherId(req);
    const from = isoDate(req.query.from) || undefined;
    const to = isoDate(req.query.to) || undefined;
    const format = ['csv', 'xlsx', 'html'].includes(String(req.query.format)) ? String(req.query.format) : 'csv';

    const rows = await payroll.payrollExportRows({ tenantId, from, to, teacherId });
    const rowCount = await exporter.sendExport({
      res,
      kind: 'payroll',
      format,
      tenantId,
      rows,
      from,
      to,
      meta: { teachers: rows.length, period: `${from || 'month start'} to ${to || 'today'}`, basis: 'class_participants timestamps' },
      filenameTag: teacherId ? `teacher-${teacherId}` : '',
    });
    // Audit the payroll export specifically: a salary sheet leaving the building
    // is a different risk from a dues list leaving it.
    require('../config/database').query(
      `INSERT INTO feature_export_log (tenant_id, kind, format, row_count, filters, requested_by, requester_role)
       VALUES ($1, 'payroll', $2, $3, $4::jsonb, $5, $6)`,
      [tenantId, format, Math.max(0, rowCount || 0), JSON.stringify({ from, to, teacher_id: teacherId }), req.user.id, req.user.role]
    ).catch((err) => console.warn(`[PAYROLL] export audit failed: ${err.message}`));
    return undefined;
  } catch (err) {
    console.error('[PAYROLL] export failed:', err.message);
    if (res.headersSent) return res.end();
    return res.status(500).json({ error: 'Could not export payroll' });
  }
});

// ── 055 class-count price cards + draft runs (flag: payroll.auto) ──────────────
// NOTE: the timesheet/voucher routes above are the facultyPayroll source of
// truth (class_participants timestamps). These 055 routes are the simple
// per-class price cards + draft runs for institutes that pay per class. The
// two never share a table, so neither slice can corrupt the other.
// Mount (server.js — frozen): app.use('/api/payroll', require('./routes/payroll'));

const payrollAdmins = authorize('admin', 'sub_admin');

function monthBounds(period) {
  const m = String(period || '').trim().match(/^(\d{4})-(\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  if (mo < 1 || mo > 12) return null;
  const start = `${m[1]}-${m[2]}-01`;
  const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return { start, end: `${m[1]}-${m[2]}-${String(last).padStart(2, '0')}` };
}

/** GET /api/payroll/rules?teacher_id= */
router.get('/rules', auth, flagCheck, payrollAdmins, requirePermission('payroll', 'read'), async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const params = [tid];
    let sql = 'SELECT * FROM payroll_rules WHERE tenant_id = $1';
    const teacherId = positiveInt(req.query.teacher_id, null);
    if (req.query.teacher_id !== undefined && req.query.teacher_id !== null && req.query.teacher_id !== '' && !teacherId) {
      return res.status(400).json({ error: 'teacher_id is invalid' });
    }
    if (teacherId) { params.push(teacherId); sql += ` AND teacher_id = $${params.length}`; }
    sql += ' ORDER BY effective_from DESC NULLS LAST, id DESC';
    const r = await pool.query(sql, params);
    return res.json(r.rows);
  } catch (err) {
    console.error('❌ [PAYROLL] GET /rules failed:', err.message);
    return res.status(500).json({ error: 'Failed to load payroll rules' });
  }
});

/** POST /api/payroll/rules { teacher_id?, per_class_minor, per_hour_minor?, effective_from? } */
router.post('/rules', auth, flagCheck, payrollAdmins, requirePermission('payroll', 'write'), async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const body = req.body || {};
    let perClass;
    try {
      perClass = corpRules.assertMinor(body.per_class_minor ?? 0, 'per_class_minor');
    } catch (e) {
      return res.status(400).json({ error: e.message });
    }
    let perHour = null;
    if (body.per_hour_minor !== undefined && body.per_hour_minor !== null && body.per_hour_minor !== '') {
      try {
        perHour = corpRules.assertMinor(body.per_hour_minor, 'per_hour_minor');
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
    }
    const teacherId = body.teacher_id === undefined || body.teacher_id === null || body.teacher_id === ''
      ? null : positiveInt(body.teacher_id, null);
    if (body.teacher_id !== undefined && body.teacher_id !== null && body.teacher_id !== '' && !teacherId) {
      return res.status(400).json({ error: 'teacher_id is invalid' });
    }
    const effectiveFrom = body.effective_from ? isoDate(body.effective_from) : null;
    if (body.effective_from && !effectiveFrom) return res.status(400).json({ error: 'effective_from must be YYYY-MM-DD' });
    const r = await pool.query(
      `INSERT INTO payroll_rules (tenant_id, teacher_id, per_class_minor, per_hour_minor, effective_from)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [tid, teacherId, perClass, perHour, effectiveFrom]
    );
    await audit({ tenantId: tid, actorId: req.user.id, action: 'payroll.rule.upsert', entity: 'payroll_rule', entityId: r.rows[0].id, meta: { teacherId, perClass } });
    console.log(`💰 [PAYROLL] rule ${r.rows[0].id} saved (t${tid})`);
    return res.status(201).json(r.rows[0]);
  } catch (err) {
    console.error('❌ [PAYROLL] POST /rules failed:', err.message);
    return res.status(500).json({ error: 'Failed to save payroll rule' });
  }
});

/** GET /api/payroll/rules/:id */
router.get('/rules/:id', auth, flagCheck, payrollAdmins, requirePermission('payroll', 'read'), async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM payroll_rules WHERE id = $1 AND tenant_id = $2', [req.params.id, tenantIdOf(req.user)]);
    if (!r.rows.length) return res.status(404).json({ error: 'Payroll rule not found' });
    return res.json(r.rows[0]);
  } catch (err) {
    console.error('❌ [PAYROLL] GET /rules/:id failed:', err.message);
    return res.status(500).json({ error: 'Failed to load payroll rule' });
  }
});

/** PUT /api/payroll/rules/:id */
router.put('/rules/:id', auth, flagCheck, payrollAdmins, requirePermission('payroll', 'write'), async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const cur = await pool.query('SELECT * FROM payroll_rules WHERE id = $1 AND tenant_id = $2', [req.params.id, tid]);
    if (!cur.rows.length) return res.status(404).json({ error: 'Payroll rule not found' });
    const body = req.body || {};
    const prev = cur.rows[0];
    let perClass = Number(prev.per_class_minor);
    if (body.per_class_minor !== undefined) {
      try { perClass = corpRules.assertMinor(body.per_class_minor, 'per_class_minor'); }
      catch (e) { return res.status(400).json({ error: e.message }); }
    }
    let perHour = prev.per_hour_minor === null || prev.per_hour_minor === undefined ? null : Number(prev.per_hour_minor);
    if (body.per_hour_minor !== undefined) {
      if (body.per_hour_minor === null || body.per_hour_minor === '') perHour = null;
      else {
        try { perHour = corpRules.assertMinor(body.per_hour_minor, 'per_hour_minor'); }
        catch (e) { return res.status(400).json({ error: e.message }); }
      }
    }
    let teacherId = prev.teacher_id;
    if (body.teacher_id !== undefined) {
      if (body.teacher_id === null || body.teacher_id === '') teacherId = null;
      else {
        teacherId = positiveInt(body.teacher_id, null);
        if (!teacherId) return res.status(400).json({ error: 'teacher_id is invalid' });
      }
    }
    let effectiveFrom = prev.effective_from
      ? (prev.effective_from instanceof Date ? prev.effective_from.toISOString().slice(0, 10) : String(prev.effective_from).slice(0, 10))
      : null;
    if (body.effective_from !== undefined) {
      if (!body.effective_from) effectiveFrom = null;
      else {
        effectiveFrom = isoDate(body.effective_from);
        if (!effectiveFrom) return res.status(400).json({ error: 'effective_from must be YYYY-MM-DD' });
      }
    }
    const r = await pool.query(
      `UPDATE payroll_rules SET teacher_id = $3, per_class_minor = $4, per_hour_minor = $5, effective_from = $6
       WHERE id = $1 AND tenant_id = $2 RETURNING *`,
      [req.params.id, tid, teacherId, perClass, perHour, effectiveFrom]
    );
    await audit({ tenantId: tid, actorId: req.user.id, action: 'payroll.rule.update', entity: 'payroll_rule', entityId: req.params.id, meta: { teacherId, perClass } });
    console.log(`💰 [PAYROLL] rule ${req.params.id} updated (t${tid})`);
    return res.json(r.rows[0]);
  } catch (err) {
    console.error('❌ [PAYROLL] PUT /rules/:id failed:', err.message);
    return res.status(500).json({ error: 'Failed to update payroll rule' });
  }
});

/** DELETE /api/payroll/rules/:id */
router.delete('/rules/:id', auth, flagCheck, payrollAdmins, requirePermission('payroll', 'write'), async (req, res) => {
  try {
    const r = await pool.query('DELETE FROM payroll_rules WHERE id = $1 AND tenant_id = $2 RETURNING id', [req.params.id, tenantIdOf(req.user)]);
    if (!r.rows.length) return res.status(404).json({ error: 'Payroll rule not found' });
    await audit({ tenantId: tenantIdOf(req.user), actorId: req.user.id, action: 'payroll.rule.delete', entity: 'payroll_rule', entityId: req.params.id, meta: {} });
    console.log(`💰 [PAYROLL] rule ${req.params.id} deleted (t${tenantIdOf(req.user)})`);
    return res.json({ deleted: Number(req.params.id) });
  } catch (err) {
    console.error('❌ [PAYROLL] DELETE /rules/:id failed:', err.message);
    return res.status(500).json({ error: 'Failed to delete payroll rule' });
  }
});

/**
 * POST /api/payroll/runs/draft
 * { period_start, period_end } or { period: "YYYY-MM" }, plus
 * counts: [{ teacher_id, classes, hours? }] — caller-supplied class counts.
 * Lines are priced from payroll_rules via corporateRules.payrollLine.
 */
router.post('/runs/draft', auth, flagCheck, payrollAdmins, requirePermission('payroll', 'write'), async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const body = req.body || {};
    let periodStart = isoDate(body.period_start);
    let periodEnd = isoDate(body.period_end);
    if ((!periodStart || !periodEnd) && body.period) {
      const b = monthBounds(body.period);
      if (b) { periodStart = b.start; periodEnd = b.end; }
    }
    if (!periodStart || !periodEnd) return res.status(400).json({ error: 'period_start and period_end (YYYY-MM-DD) or period (YYYY-MM) are required' });
    if (periodEnd < periodStart) return res.status(400).json({ error: 'period_end is before period_start' });
    const counts = body.counts;
    if (!Array.isArray(counts) || !counts.length) return res.status(400).json({ error: 'counts must be a non-empty array' });
    if (counts.length > 500) return res.status(400).json({ error: 'counts exceeds 500 rows' });
    const lines = [];
    for (const c of counts) {
      const teacherId = positiveInt(c?.teacher_id, null);
      if (!teacherId) return res.status(400).json({ error: 'each count needs a teacher_id' });
      const ruleRes = await pool.query(
        `SELECT * FROM payroll_rules WHERE tenant_id = $1 AND (teacher_id = $2 OR teacher_id IS NULL)
         AND (effective_from IS NULL OR effective_from <= $3)
         ORDER BY teacher_id NULLS LAST, effective_from DESC NULLS LAST LIMIT 1`,
        [tid, teacherId, periodEnd]
      );
      const rule = ruleRes.rows[0] || { id: null, per_class_minor: 0, per_hour_minor: 0 };
      let priced;
      try {
        priced = corpRules.payrollLine({
          classes: c.classes ?? 0,
          hours: c.hours ?? 0,
          perClassMinor: Number(rule.per_class_minor) || 0,
          perHourMinor: rule.per_hour_minor === null || rule.per_hour_minor === undefined ? 0 : Number(rule.per_hour_minor),
        });
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
      lines.push({ teacher_id: teacherId, rule_id: rule.id || null, ...priced });
    }
    const grandMinor = lines.reduce((a, l) => a + l.totalMinor, 0);
    const teacherCount = new Set(lines.map((l) => l.teacher_id)).size;
    const r = await pool.query(
      `INSERT INTO payroll_runs (tenant_id, period_start, period_end, status, lines)
       VALUES ($1, $2, $3, 'draft', $4::jsonb) RETURNING *`,
      [tid, periodStart, periodEnd, JSON.stringify({ lines, grandMinor, teacherCount, currency: 'INR' })]
    );
    await audit({ tenantId: tid, actorId: req.user.id, action: 'payroll.run.create', entity: 'payroll_run', entityId: r.rows[0].id, meta: { periodStart, periodEnd, grandMinor } });
    console.log(`💰 [PAYROLL] run ${r.rows[0].id} drafted: ${grandMinor} minor (t${tid})`);
    return res.status(201).json(r.rows[0]);
  } catch (err) {
    console.error('❌ [PAYROLL] POST /runs/draft failed:', err.message);
    return res.status(500).json({ error: 'Failed to draft payroll run' });
  }
});

/** GET /api/payroll/runs */
router.get('/runs', auth, flagCheck, payrollAdmins, requirePermission('payroll', 'read'), async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM payroll_runs WHERE tenant_id = $1 ORDER BY id DESC LIMIT 100', [tenantIdOf(req.user)]);
    return res.json(r.rows);
  } catch (err) {
    console.error('❌ [PAYROLL] GET /runs failed:', err.message);
    return res.status(500).json({ error: 'Failed to load payroll runs' });
  }
});

/** GET /api/payroll/runs/:id */
router.get('/runs/:id', auth, flagCheck, payrollAdmins, requirePermission('payroll', 'read'), async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM payroll_runs WHERE id = $1 AND tenant_id = $2', [req.params.id, tenantIdOf(req.user)]);
    if (!r.rows.length) return res.status(404).json({ error: 'Payroll run not found' });
    return res.json(r.rows[0]);
  } catch (err) {
    console.error('❌ [PAYROLL] GET /runs/:id failed:', err.message);
    return res.status(500).json({ error: 'Failed to load payroll run' });
  }
});

/** POST /api/payroll/runs/:id/approve (draft → approved) */
router.post('/runs/:id/approve', auth, flagCheck, payrollAdmins, requirePermission('payroll', 'write'), async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const r = await pool.query(
      `UPDATE payroll_runs SET status = 'approved' WHERE id = $1 AND tenant_id = $2 AND status = 'draft' RETURNING *`,
      [req.params.id, tid]
    );
    if (r.rows.length) {
      await audit({ tenantId: tid, actorId: req.user.id, action: 'payroll.run.approve', entity: 'payroll_run', entityId: req.params.id, meta: {} });
      console.log(`💰 [PAYROLL] run ${req.params.id} → approved (t${tid})`);
      return res.json(r.rows[0]);
    }
    const cur = await pool.query('SELECT status FROM payroll_runs WHERE id = $1 AND tenant_id = $2', [req.params.id, tid]);
    if (!cur.rows.length) return res.status(404).json({ error: 'Payroll run not found' });
    return res.status(400).json({ error: `Only draft runs can be approved (now ${cur.rows[0].status})` });
  } catch (err) {
    console.error('❌ [PAYROLL] POST /runs/:id/approve failed:', err.message);
    return res.status(500).json({ error: 'Failed to approve payroll run' });
  }
});

/** POST /api/payroll/runs/:id/pay (approved → paid) */
router.post('/runs/:id/pay', auth, flagCheck, payrollAdmins, requirePermission('payroll', 'write'), async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const r = await pool.query(
      `UPDATE payroll_runs SET status = 'paid' WHERE id = $1 AND tenant_id = $2 AND status = 'approved' RETURNING *`,
      [req.params.id, tid]
    );
    if (r.rows.length) {
      await audit({ tenantId: tid, actorId: req.user.id, action: 'payroll.run.pay', entity: 'payroll_run', entityId: r.rows[0].id, meta: {} });
      console.log(`💰 [PAYROLL] run ${req.params.id} → paid (t${tid})`);
      return res.json(r.rows[0]);
    }
    const cur = await pool.query('SELECT status FROM payroll_runs WHERE id = $1 AND tenant_id = $2', [req.params.id, tid]);
    if (!cur.rows.length) return res.status(404).json({ error: 'Payroll run not found' });
    return res.status(400).json({ error: `Only approved runs can be paid (now ${cur.rows[0].status})` });
  } catch (err) {
    console.error('❌ [PAYROLL] POST /runs/:id/pay failed:', err.message);
    return res.status(500).json({ error: 'Failed to mark payroll run paid' });
  }
});

module.exports = router;
