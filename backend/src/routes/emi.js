'use strict';

/**
 * emi.js — EMI plans + installments (flag: billing.emi).
 *   GET  /plans         list plans with pay/due counts
 *   POST /plans         create plan + installments (amounts sum exactly)
 *   GET  /plans/:id     plan with installments
 *   POST /plans/:id/pay mark one instalment paid ({ seq })
 *
 * Reminders: runEmiReminders(pool) nags due-soon + overdue instalments.
 * Cron (UTC): 0 9 * * * cd /app/backend && node -e "require('./src/routes/emi').runEmiReminders(require('./src/config/database'))"
 */

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));

const { auth, authorize, requirePermission } = require('../middleware/auth');
const { tenantIdOf, tenantClause } = require('../middleware/scope');
const pool = require('../config/database');
const { emiSplit, emiDueDates } = require('../services/features/invoiceRules');

// Built in parallel — pass-through + console fallbacks keep this slice loadable.
let emiFlag = (req, res, next) => next();
try {
  emiFlag = require('../services/featureFlags').requireFlag('billing.emi');
} catch (_) { /* pass-through above */ }
let auditLog = async (a) => console.log('💳 audit (noop):', a && a.action);
try {
  auditLog = require('../services/auditLog').auditLog;
} catch (_) { /* console fallback above */ }

const R = 'payments';
const ADM = ['admin', 'sub_admin'];

function normCurrency(code) {
  const c = String(code || 'INR').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(c)) throw new RangeError('currency must be an ISO-4217 code');
  return c;
}

// ── GET /plans ───────────────────────────────────────────────────────────────
router.get('/plans', auth, requirePermission(R, 'read'), async (req, res) => {
  try {
    const params = [];
    const t = tenantClause(req, 'p', params);
    const r = await pool.query(
      `SELECT p.*, COALESCE(paid.c,0)::int AS paid_count, COALESCE(due.c,0)::int AS due_count
       FROM emi_plans p
       LEFT JOIN (SELECT plan_id, COUNT(*) c FROM emi_installments WHERE status='paid' GROUP BY 1) paid ON paid.plan_id = p.id
       LEFT JOIN (SELECT plan_id, COUNT(*) c FROM emi_installments WHERE status='due' GROUP BY 1) due ON due.plan_id = p.id
       WHERE ${t} ORDER BY p.id DESC LIMIT 100`,
      params
    );
    return res.json({ plans: r.rows });
  } catch (err) {
    console.error('❌ GET /emi/plans failed:', err.message);
    return res.status(500).json({ error: 'Could not load EMI plans' });
  }
});

// ── POST /plans ──────────────────────────────────────────────────────────────
router.post('/plans', auth, emiFlag, authorize(...ADM), requirePermission(R, 'write'), async (req, res) => {
  const client = await pool.connect();
  try {
    const tid = tenantIdOf(req.user);
    const studentId = Number(req.body.student_id);
    const batchId = req.body.batch_id ? Number(req.body.batch_id) : null;
    const totalMinor = Math.round(Number(req.body.total_minor));
    const n = parseInt(req.body.num_installments, 10);
    if (!Number.isSafeInteger(studentId) || studentId < 1) return res.status(400).json({ error: 'student_id must be a positive integer' });
    if (!Number.isSafeInteger(totalMinor) || totalMinor <= 0) return res.status(400).json({ error: 'total_minor must be a positive integer' });
    if (!Number.isSafeInteger(n) || n < 1 || n > 60) return res.status(400).json({ error: 'num_installments must be 1..60' });
    const studentOwned = await pool.query(
      `SELECT id FROM users WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`,
      [studentId, tid]
    );
    if (!studentOwned.rows.length) return res.status(404).json({ error: 'Student not found in this institute' });

    const currency = normCurrency(req.body.currency);
    const frequency = req.body.frequency || 'monthly';
    const startsOn = req.body.starts_on || new Date().toISOString().slice(0, 10);
    const amounts = emiSplit({ totalMinor, numInstallments: n }); // throws RangeError on bad input
    const dates = emiDueDates({ startsOn, numInstallments: n, frequency });

    if (batchId) {
      const bRes = await pool.query(
        `SELECT start_date, end_date, payment_months FROM batches WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`,
        [batchId, tid]
      );
      if (!bRes.rows.length) return res.status(404).json({ error: 'Batch not found' });
      const b = bRes.rows[0];
      if (b.payment_months >= 2 && n > Number(b.payment_months)) {
        return res.status(400).json({ error: `Batch allows at most ${b.payment_months} EMI installments` });
      }
      if (b.end_date) {
        const endIso = new Date(b.end_date).toISOString().slice(0, 10);
        if (dates[dates.length - 1] > endIso) {
          return res.status(400).json({ error: `EMI schedule ending ${dates[dates.length - 1]} exceeds batch end date (${endIso})` });
        }
      }
    }
    await client.query('BEGIN');
    const p = await client.query(
      `INSERT INTO emi_plans (tenant_id, student_id, total_minor, currency, num_installments, status, razorpay_subscription_id)
       VALUES ($1,$2,$3,$4,$5,'active',$6) RETURNING *`,
      [tid, studentId, totalMinor, currency, n, req.body.razorpay_subscription_id || null]
    );
    for (let i = 0; i < n; i++) {
      await client.query(
        `INSERT INTO emi_installments (plan_id, seq, due_at, amount_minor, status) VALUES ($1,$2,$3,$4,'due')`,
        [p.rows[0].id, amounts[i].seq, dates[i], amounts[i].amountMinor]
      );
    }
    await client.query('COMMIT');
    await auditLog({ tenantId: tid, actorId: req.user.id, action: 'emi.plan_create', entity: 'emi_plan', entityId: p.rows[0].id, meta: { studentId, totalMinor, n, frequency } });
    console.log(`💳 EMI plan ${p.rows[0].id} created: ${n}x for student ${studentId}`);
    return res.status(201).json({ plan: p.rows[0], installments: amounts.map((a, i) => ({ ...a, due_at: dates[i], status: 'due' })) });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* already clean */ }
    console.error('❌ POST /emi/plans failed:', err.message);
    if (err instanceof RangeError) return res.status(400).json({ error: err.message });
    return res.status(500).json({ error: 'Could not create EMI plan' });
  } finally {
    client.release();
  }
});

// ── GET /plans/:id ───────────────────────────────────────────────────────────
router.get('/plans/:id', auth, requirePermission(R, 'read'), async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const p = await pool.query('SELECT * FROM emi_plans WHERE id = $1 AND tenant_id = $2', [req.params.id, tid]);
    if (!p.rows.length) return res.status(404).json({ error: 'EMI plan not found' });
    const inst = await pool.query('SELECT * FROM emi_installments WHERE plan_id = $1 ORDER BY seq', [req.params.id]);
    return res.json({ plan: p.rows[0], installments: inst.rows });
  } catch (err) {
    console.error('❌ GET /emi/plans/:id failed:', err.message);
    return res.status(500).json({ error: 'Could not load EMI plan' });
  }
});

// ── POST /plans/:id/pay ──────────────────────────────────────────────────────
router.post('/plans/:id/pay', auth, emiFlag, authorize(...ADM), requirePermission(R, 'write'), async (req, res) => {
  const client = await pool.connect();
  try {
    const tid = tenantIdOf(req.user);
    const seq = parseInt(req.body.seq, 10);
    if (!Number.isSafeInteger(seq) || seq < 1) return res.status(400).json({ error: 'seq must be a positive integer' });
    await client.query('BEGIN');
    const p = await client.query('SELECT * FROM emi_plans WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [req.params.id, tid]);
    if (!p.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'EMI plan not found' }); }
    const inst = await client.query(
      'SELECT * FROM emi_installments WHERE plan_id = $1 AND seq = $2 FOR UPDATE', [req.params.id, seq]
    );
    if (!inst.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Instalment not found' }); }
    if (inst.rows[0].status === 'paid') { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Instalment already paid' }); }
    await client.query(`UPDATE emi_installments SET status='paid', paid_at=NOW() WHERE plan_id=$1 AND seq=$2`, [req.params.id, seq]);
    const left = await client.query(`SELECT COUNT(*)::int c FROM emi_installments WHERE plan_id=$1 AND status='due'`, [req.params.id]);
    let plan = p.rows[0];
    if (left.rows[0].c === 0) {
      const u = await client.query(`UPDATE emi_plans SET status='completed', updated_at=NOW() WHERE id=$1 RETURNING *`, [req.params.id]);
      plan = u.rows[0];
    }
    await client.query('COMMIT');
    await auditLog({ tenantId: tid, actorId: req.user.id, action: 'emi.instalment_pay', entity: 'emi_plan', entityId: plan.id, meta: { seq, amountMinor: inst.rows[0].amount_minor } });
    console.log(`💳 EMI plan ${plan.id} seq ${seq} paid`);
    return res.json({ plan, paid_seq: seq });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* already clean */ }
    console.error('❌ POST /emi/plans/:id/pay failed:', err.message);
    return res.status(500).json({ error: 'Could not record payment' });
  } finally {
    client.release();
  }
});

// ── Reminders (cron calls this; safe to run repeatedly) ──────────────────────
async function runEmiReminders(poolArg = pool) {
  try {
    let r;
    let hasReminderCol = true;
    try {
      r = await poolArg.query(
        `SELECT i.id, i.plan_id, i.seq, i.due_at, i.amount_minor, p.tenant_id, p.student_id, p.currency
         FROM emi_installments i JOIN emi_plans p ON p.id = i.plan_id
         WHERE i.status = 'due' AND p.status = 'active'
           AND i.due_at <= NOW() + INTERVAL '3 days'
           AND (i.reminder_sent_at IS NULL OR i.reminder_sent_at < NOW() - INTERVAL '23 hours')
         ORDER BY i.due_at LIMIT 500`
      );
    } catch (colErr) {
      if (!/reminder_sent_at/i.test(colErr.message)) throw colErr;
      hasReminderCol = false;
      r = await poolArg.query(
        `SELECT i.id, i.plan_id, i.seq, i.due_at, i.amount_minor, p.tenant_id, p.student_id, p.currency
         FROM emi_installments i JOIN emi_plans p ON p.id = i.plan_id
         WHERE i.status = 'due' AND p.status = 'active' AND i.due_at <= NOW() + INTERVAL '3 days'
         ORDER BY i.due_at LIMIT 500`
      );
    }
    let queued = 0;
    let enqueue = null;
    try {
      enqueue = require('../services/notificationQueue').enqueueNotification;
    } catch (_) { enqueue = null; }
    const remindedIds = [];
    for (const row of r.rows) {
      const overdue = new Date(row.due_at) < new Date();
      const msg = `${overdue ? 'overdue' : 'due soon'}: plan ${row.plan_id} seq ${row.seq} (${row.currency} ${row.amount_minor} minor, student ${row.student_id})`;
      try {
        if (typeof enqueue !== 'function') throw new Error('no sender export');
        const u = await poolArg.query('SELECT email FROM users WHERE id = $1', [row.student_id]);
        const to = u.rows[0] && u.rows[0].email ? String(u.rows[0].email).trim() : null;
        if (!to) throw new Error('student has no email');
        const qr = await enqueue({
          tenantId: row.tenant_id, channel: 'email', to, template: 'emi_reminder',
          variables: { plan_id: row.plan_id, seq: row.seq, amount_minor: row.amount_minor, currency: row.currency, overdue, due_at: row.due_at },
        });
        if (!qr || !qr.ok) throw new Error((qr && qr.reason) || 'queue refused');
        queued++;
        remindedIds.push(row.id);
      } catch (_) {
        console.log(`📣 EMI reminder (log fallback) — ${msg}`); // queue unavailable or no recipient
      }
    }
    if (hasReminderCol && remindedIds.length > 0) {
      await poolArg.query(
        'UPDATE emi_installments SET reminder_sent_at = NOW() WHERE id = ANY($1::int[])',
        [remindedIds]
      ).catch(() => {});
    }
    console.log(`📣 EMI reminders scanned: ${r.rows.length} instalments, ${queued} queued`);
    return { scanned: r.rows.length, queued };
  } catch (err) {
    console.error('❌ runEmiReminders failed:', err.message);
    return { scanned: 0, queued: 0, error: err.message };
  }
}

module.exports = router;
module.exports.runEmiReminders = runEmiReminders;
