'use strict';

/**
 * invoiceService.js — invoice DB orchestration. Math lives in
 * services/features/invoiceRules.js (pure); this file only persists.
 *
 * Numbers come from invoice_counters (048, widened by 073): one atomic
 * INSERT..ON CONFLICT DO UPDATE..RETURNING inside the issuance transaction, so
 * concurrent requests cannot reuse a number and a failed insert cannot leave a
 * gap. Credit notes use their own series ('CN:<invoice id>'), never COUNT+1.
 */

const pool = require('../config/database');
const { linesTotals, creditNoteMath, fyForDate, buildInvoiceNo, parseInvoiceNo } = require('./features/invoiceRules');

// Built in parallel — fall back to a console no-op so invoicing never 500s on audit.
let auditLog = async (a) => console.log('🧾 audit (noop):', a && a.action);
try {
  auditLog = require('./auditLog').auditLog;
} catch (_) { /* console fallback above */ }

const INVOICE_SERIES = 'INVOICE';

function normCurrency(code) {
  const c = String(code || 'INR').trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(c)) throw new RangeError('currency must be an ISO-4217 code');
  return c;
}

/** Next TENANT/FY/SERIES sequence — atomic under concurrency (caller owns the tx). */
async function allocateSeq(client, tenantId, fy, series) {
  const r = await client.query(
    `INSERT INTO invoice_counters (tenant_id, fy, series, last_seq)
     VALUES ($1,$2,$3,1)
     ON CONFLICT (tenant_id, fy, series)
     DO UPDATE SET last_seq = invoice_counters.last_seq + 1
     RETURNING last_seq`,
    [Number(tenantId), fy, series]
  );
  return Number(r.rows[0].last_seq);
}

async function issueInvoice({
  tenantId, invoiceNo, tenantPrefix = 'INV', studentId = null, corporateClientId = null,
  lines = [], gstPercent = 18, interstate = false, currency = 'INR', gstin = null,
  meta = {}, actorId = null,
}) {
  try {
    const tid = Number(tenantId) || 1;
    if (!studentId && !corporateClientId) throw new RangeError('student_id or corporate_client_id is required');
    if (!Array.isArray(lines) || !lines.length) throw new RangeError('lines must be a non-empty array');
    const totals = linesTotals({ lines, gstPercent, interstate });
    const cur = normCurrency(currency);
    const mergedMeta = { ...(meta || {}), gst_percent: Number(gstPercent) || 0, interstate: !!interstate };
    const { fy } = fyForDate(new Date());

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // An explicitly supplied invoice_no is the caller's number: honour it
      // without consuming a GST sequence (public API preserved).
      const seq = invoiceNo ? null : await allocateSeq(client, tid, fy, INVOICE_SERIES);
      const no = invoiceNo || buildInvoiceNo({ tenantPrefix, fy, seq });
      const r = await client.query(
        `INSERT INTO invoices (tenant_id, invoice_no, student_id, corporate_client_id, lines,
           subtotal_minor, tax_minor, total_minor, currency, gstin, status, meta)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,'issued',$11::jsonb) RETURNING *`,
        [tid, no, studentId, corporateClientId, JSON.stringify(lines),
          totals.subtotalMinor, totals.taxMinor, totals.totalMinor, cur, gstin, JSON.stringify(mergedMeta)]
      );
      await client.query('COMMIT');
      await auditLog({ tenantId: tid, actorId, action: 'invoice.issue', entity: 'invoice', entityId: r.rows[0].id, meta: { invoice_no: no, totalMinor: totals.totalMinor } });
      console.log(`🧾 Invoice issued: ${no} (${cur} ${totals.totalMinor} minor)`);
      return r.rows[0];
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) { /* best effort */ }
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('❌ issueInvoice failed:', err.message);
    throw err;
  }
}

async function issueCreditNote({ tenantId, invoiceId, amountMinor, reason = null, actorId = null }) {
  try {
    const tid = Number(tenantId) || 1;
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // Lock the original invoice so two concurrent credits cannot both spend
      // the same outstanding balance, and read the FY from its number.
      const origRes = await client.query(
        'SELECT * FROM invoices WHERE id = $1 AND tenant_id = $2 FOR UPDATE',
        [invoiceId, tid]
      );
      const orig = origRes.rows[0];
      if (!orig) { const e = new Error('Invoice not found'); e.status = 404; throw e; }
      if (orig.status === 'cancelled') throw new RangeError('A cancelled invoice cannot be credited');
      if (orig.status === 'credit_note') throw new RangeError('A credit note cannot be credited');
      const cr = await client.query(
        `SELECT COALESCE(SUM(total_minor),0)::bigint AS credited,
                COALESCE(SUM(tax_minor),0)::bigint   AS credited_tax
           FROM invoices
          WHERE tenant_id = $1 AND status = 'credit_note' AND meta->>'credit_for' = $2`,
        [tid, String(orig.id)]
      );
      const math = creditNoteMath({
        invoiceTotalMinor: orig.total_minor, creditedMinor: cr.rows[0].credited, refundMinor: amountMinor,
      });
      if (math.creditMinor <= 0) throw new RangeError('Nothing left to credit on this invoice');

      // Reverse GST proportionally on the credit note so tax returns match refunds.
      const origTotal = Math.max(0, Number(orig.total_minor) || 0);
      const origTax = Math.max(0, Number(orig.tax_minor) || 0);
      const remainingTax = Math.max(0, origTax - Math.max(0, Number(cr.rows[0].credited_tax) || 0));
      const creditTaxMinor = (origTotal > 0 && remainingTax > 0)
        ? Math.min(remainingTax, math.creditMinor, Math.round((math.creditMinor * origTax) / origTotal))
        : 0;
      const creditSubtotalMinor = math.creditMinor - creditTaxMinor;

      const parsed = parseInvoiceNo(orig.invoice_no);
      const fy = (parsed && parsed.fy) || fyForDate(new Date()).fy;
      const seq = await allocateSeq(client, tid, fy, `CN:${orig.id}`);
      const no = `${orig.invoice_no}-CN${seq}`;
      const r = await client.query(
        `INSERT INTO invoices (tenant_id, invoice_no, student_id, corporate_client_id, lines,
           subtotal_minor, tax_minor, total_minor, currency, gstin, status, meta)
         VALUES ($1,$2,$3,$4,'[]'::jsonb,$5,$6,$7,$8,$9,'credit_note',$10::jsonb) RETURNING *`,
        [tid, no, orig.student_id, orig.corporate_client_id, creditSubtotalMinor, creditTaxMinor, math.creditMinor,
          orig.currency, orig.gstin, JSON.stringify({ credit_for: String(orig.id), reason })]
      );
      await client.query('COMMIT');
      await auditLog({ tenantId: tid, actorId, action: 'invoice.credit_note', entity: 'invoice', entityId: r.rows[0].id, meta: { credit_for: orig.id, creditMinor: math.creditMinor, reason } });
      console.log(`🧾 Credit note ${no} for invoice ${orig.id} (${math.creditMinor} minor)`);
      return r.rows[0];
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) { /* best effort */ }
      throw err;
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('❌ issueCreditNote failed:', err.message);
    throw err;
  }
}

async function getInvoice({ tenantId, id }) {
  const r = await pool.query('SELECT * FROM invoices WHERE id = $1 AND tenant_id = $2', [id, Number(tenantId) || 1]);
  return r.rows[0] || null;
}

module.exports = { issueInvoice, issueCreditNote, getInvoice };
