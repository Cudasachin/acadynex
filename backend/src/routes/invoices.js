'use strict';

/**
 * invoices.js — GST invoices + credit notes.
 *   GET  /            list (tenant-scoped, ?status=)
 *   GET  /:id         one invoice
 *   POST /            issue (admin; TENANT/FY/SEQ numbering)
 *   PATCH /:id/status issued|partial|paid|cancelled (admin)
 *   GET  /:id/pdf-data shaped payload for PDF rendering
 *   POST /:id/credit-note issue a credit note (admin)
 * No hard delete: invoices are immutable; cancel via PATCH.
 */

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');
router.param('id', numericIdParam('id'));

const { auth, authorize, requirePermission } = require('../middleware/auth');
const { tenantIdOf, tenantClause } = require('../middleware/scope');
const pool = require('../config/database');
const { issueInvoice, issueCreditNote, getInvoice } = require('../services/invoiceService');
const { taxSplit, INVOICE_STATUSES, invoiceScopeClause } = require('../services/features/invoiceRules');

// Built in parallel — pass-through + console fallbacks keep this slice loadable.
let auditLog = async (a) => console.log('🧾 audit (noop):', a && a.action);
try {
  auditLog = require('../services/auditLog').auditLog;
} catch (_) { /* console fallback above */ }

const R = 'payments';
const ADM = ['admin', 'sub_admin'];

// ── Scoped invoice reads ─────────────────────────────────────────────────────
// Proven broken: requirePermission('payments','read') answered 403 for every
// teacher and student, so the invoice surface was admin-only. Admins keep the
// full tenant ledger; sub_admins keep the permission check; teachers see
// invoices of students they teach and students see only their own rows.
const scopedInvoiceRead = (req, res, next) => {
  const role = req.user && req.user.role;
  if (role === 'admin') return next();
  if (role === 'sub_admin') return requirePermission(R, 'read')(req, res, next);
  if (role === 'teacher' || role === 'student') return next();
  return res.status(403).json({ error: 'Access denied', code: 'OUT_OF_SCOPE' });
};

/** Null when this caller may not see the invoice (answered as 404, no oracle). */
async function visibleInvoiceOrNull(req, id) {
  const inv = await getInvoice({ tenantId: tenantIdOf(req.user), id });
  if (!inv) return null;
  const role = req.user.role;
  if (role === 'admin' || role === 'sub_admin') return inv;
  if (role === 'student') {
    return Number(inv.student_id) === Number(req.user.id) ? inv : null;
  }
  if (role === 'teacher') {
    if (!inv.student_id) return null;
    const r = await pool.query(
      `SELECT 1 FROM batch_students bs
         JOIN batch_teachers bt ON bt.batch_id = bs.batch_id
         JOIN batches b ON b.id = bs.batch_id
        WHERE bt.teacher_id = $1 AND bs.student_id = $2 AND b.tenant_id = $3 LIMIT 1`,
      [req.user.id, inv.student_id, tenantIdOf(req.user)]
    );
    return r.rows.length ? inv : null;
  }
  return null;
}

// ── GET / ────────────────────────────────────────────────────────────────────
router.get('/', auth, scopedInvoiceRead, async (req, res) => {
  try {
    const params = [];
    const t = tenantClause(req, 'i', params);
    let sql = `SELECT * FROM invoices i WHERE ${t}`;
    const scope = invoiceScopeClause(req.user.role, req.user.id, params.length + 1);
    if (scope.clause) {
      sql += ` ${scope.clause}`;
      params.push(...scope.params);
    }
    if (req.query.status) {
      if (!INVOICE_STATUSES.includes(req.query.status)) return res.status(400).json({ error: 'Unknown status' });
      params.push(req.query.status);
      sql += ` AND i.status = $${params.length}`;
    }
    params.push(Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50)));
    sql += ` ORDER BY i.id DESC LIMIT $${params.length}`;
    const r = await pool.query(sql, params);
    return res.json({ invoices: r.rows });
  } catch (err) {
    console.error('❌ GET /invoices failed:', err.message);
    return res.status(500).json({ error: 'Could not load invoices' });
  }
});

// ── GET /:id ─────────────────────────────────────────────────────────────────
router.get('/:id', auth, scopedInvoiceRead, async (req, res) => {
  try {
    const inv = await visibleInvoiceOrNull(req, req.params.id);
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    return res.json({ invoice: inv });
  } catch (err) {
    console.error('❌ GET /invoices/:id failed:', err.message);
    return res.status(500).json({ error: 'Could not load invoice' });
  }
});

// ── POST / ───────────────────────────────────────────────────────────────────
router.post('/', auth, authorize(...ADM), requirePermission(R, 'write'), async (req, res) => {
  try {
    const inv = await issueInvoice({
      tenantId: tenantIdOf(req.user),
      invoiceNo: req.body.invoice_no || null,
      tenantPrefix: req.body.tenant_prefix || 'INV',
      studentId: req.body.student_id || null,
      corporateClientId: req.body.corporate_client_id || null,
      lines: req.body.lines,
      gstPercent: req.body.gst_percent === undefined ? 18 : req.body.gst_percent,
      interstate: !!req.body.interstate,
      currency: req.body.currency || 'INR',
      gstin: req.body.gstin || null,
      meta: req.body.meta || {},
      actorId: req.user.id,
    });
    return res.status(201).json({ invoice: inv });
  } catch (err) {
    console.error('❌ POST /invoices failed:', err.message);
    if (err instanceof RangeError) return res.status(400).json({ error: err.message });
    if (err && err.code === '23505') return res.status(409).json({ error: 'Invoice number already exists' });
    return res.status(500).json({ error: 'Could not issue invoice' });
  }
});

// ── PATCH /:id/status ────────────────────────────────────────────────────────
router.patch('/:id/status', auth, authorize(...ADM), requirePermission(R, 'write'), async (req, res) => {
  try {
    const status = req.body.status;
    if (!['issued', 'partial', 'paid', 'cancelled'].includes(status)) {
      return res.status(400).json({ error: 'status must be issued|partial|paid|cancelled' });
    }
    const tid = tenantIdOf(req.user);
    const r = await pool.query(
      `UPDATE invoices SET status = $1, updated_at = NOW() WHERE id = $2 AND tenant_id = $3
       AND status <> 'credit_note' RETURNING *`,
      [status, req.params.id, tid]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Invoice not found' });
    await auditLog({ tenantId: tid, actorId: req.user.id, action: 'invoice.status', entity: 'invoice', entityId: r.rows[0].id, meta: { status } });
    console.log(`🧾 Invoice ${r.rows[0].id} → ${status}`);
    return res.json({ invoice: r.rows[0] });
  } catch (err) {
    console.error('❌ PATCH /invoices/:id/status failed:', err.message);
    return res.status(500).json({ error: 'Could not update invoice' });
  }
});

// ── GET /:id/pdf-data ────────────────────────────────────────────────────────
router.get('/:id/pdf-data', auth, scopedInvoiceRead, async (req, res) => {
  try {
    const inv = await visibleInvoiceOrNull(req, req.params.id);
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    const meta = inv.meta || {};
    const tax = taxSplit({ subtotalMinor: inv.subtotal_minor, gstPercent: meta.gst_percent || 0, interstate: !!meta.interstate });
    return res.json({
      invoice: inv,
      tax_breakup: { cgst_minor: tax.cgstMinor, sgst_minor: tax.sgstMinor, igst_minor: tax.igstMinor },
      generated_at: new Date().toISOString(),
    });
  } catch (err) {
    console.error('❌ GET /invoices/:id/pdf-data failed:', err.message);
    return res.status(500).json({ error: 'Could not build PDF data' });
  }
});

// ── POST /:id/credit-note ────────────────────────────────────────────────────
router.post('/:id/credit-note', auth, authorize(...ADM), requirePermission(R, 'write'), async (req, res) => {
  try {
    const note = await issueCreditNote({
      tenantId: tenantIdOf(req.user),
      invoiceId: req.params.id,
      amountMinor: req.body.amount_minor,
      reason: req.body.reason || null,
      actorId: req.user.id,
    });
    return res.status(201).json({ credit_note: note });
  } catch (err) {
    console.error('❌ POST /invoices/:id/credit-note failed:', err.message);
    if (err && err.status === 404) return res.status(404).json({ error: 'Invoice not found' });
    if (err instanceof RangeError) return res.status(400).json({ error: err.message });
    return res.status(500).json({ error: 'Could not issue credit note' });
  }
});

module.exports = router;
