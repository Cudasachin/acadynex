/**
 * settlementTransparency.js — the 0 % commission proof screen.
 *
 * THE SALES PROBLEM THIS FILE ANSWERS
 * Classplus and its reseller chain take 3-10 % of course revenue as
 * "platform commission" on top of the payment gateway's own MDR. Acadynex
 * charges ₹15,000/month flat and 0 % commission — but a claim with no number
 * next to it is a slogan. This screen shows, per tenant and per date range, the
 * gateway's fee, GST on that fee, the effective MDR, what actually landed, and
 * one computed line: what the same money would have cost through a 5 %
 * commission aggregator. It is the page that gets projected in a trial.
 *
 * ARITHMETIC RULES (auditable because they are stated, not implied)
 *   1. INTEGER PAISE ONLY. Every rupee enters through utils/money.js#toPaise()
 *      and every rupee leaves through paiseToFixed(). No float accumulator
 *      anywhere, so the sum of 4,000 lines equals the total to the paisa.
 *   2. HALF-UP ROUNDING AT EACH STEP. A fee is charged per transaction, so it
 *      rounds per transaction — not on the aggregate. Rounding once at the end
 *      is how a settlement report disagrees with the gateway by ₹2 and someone
 *      spends an evening reconciling.
 *   3. GST IS CHARGED ON THE FEE, NOT ON THE FEE AMOUNT'S GROSS. Payment-gateway
 *      fees attract 18 % GST (reverse-charge for Indian gateways). The GST base
 *      is the rounded fee, never the unrounded product.
 *   4. A REFUND DOES NOT REVERSE THE FEE unless the tenant's gateway is
 *      configured to refund it (`feeRefundedOnRefund`, default FALSE — that is
 *      Razorpay's documented behaviour for most instruments). This is the number
 *      every institute under-reports to itself, and the reason effective MDR is
 *      published on BOTH bases: on money captured and on money retained.
 *   5. THE AGGREGATOR COMPARISON IS CHARGED ON GROSS COLLECTED, because that is
 *      how commission models are written — on course revenue, not on the
 *      gateway fee — and 18 % GST is added on the commission for the same reason
 *      as rule 3. The line is labelled as an estimate with its rate stated.
 *
 * SOURCE OF TRUTH
 * Where a gateway settlement row exists (payment_settlements — migration 016,
 * imported from the Razorpay settlement report), its fee is used as-is and is
 * flagged `gateway_reported`. Where it does not, the fee is computed from the
 * tenant's rate card and the response says so, per line and in aggregate,
 * because a mixed report presented as one number would be a lie.
 */

'use strict';

const pool = require('../../config/database');
const { toPaise, paiseToFixed, fromPaise } = require('../../utils/money');
const { getTenantSetting } = require('../../middleware/scope');

// Rate card defaults. 2 % is the mid-market Indian blended gateway rate for a
// card+UPI mix; it is a *default*, overridable per tenant in system_settings,
// and every line records which value produced it.
const DEFAULTS = Object.freeze({
  gateway: 'razorpay',
  fee_basis_points: 200,          // 2.00 %
  gst_percent: 18,                // GST on the gateway fee
  aggregator_commission_percent: 5,
  aggregator_gst_percent: 18,
  fee_refunded_on_refund: false,
});

const int = (value, fallback = 0) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.trunc(n);
};

/** Half-up on positives, half-down on negatives (symmetric away from zero). */
function roundPaise(value) {
  const n = Number(value) || 0;
  return n < 0 ? -Math.floor(-n + 0.5) : Math.floor(n + 0.5);
}

/** basis points -> paise. 10 000 bp = 100 %, so the divisor is exact. */
function pctToPaise(grossPaise, basisPoints) {
  const gross = int(grossPaise, 0);
  const bp = int(basisPoints, 0);
  if (!gross || !bp) return 0;
  return roundPaise((gross * bp) / 10000);
}

/** Percent that may be fractional (e.g. 18, 12.5) applied in exact integer steps. */
function percentPaise(basePaise, percent) {
  const base = int(basePaise, 0);
  const pctNum = Number(percent);
  if (!base || !Number.isFinite(pctNum) || pctNum === 0) return 0;
  // x1000 so a fractional percent stays integer: 12.5 % -> 12500 milli-percent.
  return roundPaise((base * Math.round(pctNum * 1000)) / 100000);
}

/** paise -> basis points, rounded to whole bp (0.01 % is the display grain). */
function paiseToBps(partPaise, wholePaise) {
  const whole = int(wholePaise, 0);
  if (!whole) return 0;
  return roundPaise((int(partPaise, 0) * 10000) / whole);
}

const inr = (paise) => `₹${paiseToFixed(paise)}`;

/**
 * One transaction line, fully derived. `feePaise` is honoured when the gateway
 * reported it; otherwise it is computed from `feeBasisPoints`.
 */
function computeLine(raw = {}) {
  const rateCard = { ...DEFAULTS, ...(raw.rateCard || {}) };
  const grossPaise = Math.max(0, int(raw.grossPaise, 0));
  const refundPaise = Math.max(0, Math.min(grossPaise, int(raw.refundPaise, 0)));
  const feeRefundedOnRefund = raw.feeRefundedOnRefund !== undefined
    ? Boolean(raw.feeRefundedOnRefund)
    : Boolean(rateCard.fee_refunded_on_refund);

  // The fee the gateway charged (or would charge) on the captured amount.
  const chargedFee = raw.feePaise !== undefined && raw.feePaise !== null
    ? Math.max(0, int(raw.feePaise, 0))
    : pctToPaise(grossPaise, rateCard.fee_basis_points);
  const feeSource = raw.feePaise !== undefined && raw.feePaise !== null ? 'gateway_reported' : 'rate_card';

  // GST on the fee, on the rounded fee — never on the raw product.
  const feeGst = raw.feeGstPaise !== undefined && raw.feeGstPaise !== null
    ? Math.max(0, int(raw.feeGstPaise, 0))
    : percentPaise(chargedFee, rateCard.gst_percent);

  // What the gateway gives back when a refund is issued.
  let feeReversal = 0;
  let feeReversalGst = 0;
  if (refundPaise > 0 && feeRefundedOnRefund) {
    // Pro-rata on the refunded share of the capture, rounded once.
    const share = (refundPaise * 1000000) / grossPaise; // micro-basis of the gross
    feeReversal = roundPaise((chargedFee * share) / 1000000);
    feeReversalGst = percentPaise(feeReversal, rateCard.gst_percent);
  }

  const netFee = Math.max(0, chargedFee - feeReversal);
  const netFeeGst = Math.max(0, feeGst - feeReversalGst);
  const totalDeduction = netFee + netFeeGst;
  const netSettled = grossPaise - totalDeduction - refundPaise;
  const retained = grossPaise - refundPaise;

  return {
    reference: raw.reference || null,
    payment_id: raw.paymentId !== undefined && raw.paymentId !== null ? int(raw.paymentId, null) : null,
    student_name: raw.studentName || null,
    batch_name: raw.batchName || null,
    gateway: raw.gateway || rateCard.gateway,
    settled_on: raw.settledOn || null,
    source: raw.source || feeSource,

    gross_paise: grossPaise,
    refund_paise: refundPaise,
    retained_paise: retained,
    fee_paise: netFee,
    fee_charged_paise: chargedFee,
    fee_gst_paise: netFeeGst,
    fee_reversed_paise: feeReversal,
    total_deduction_paise: totalDeduction,
    net_settled_paise: netSettled,

    // Two bases, both published: MDR is only meaningful once you say what it is
    // a percentage OF. After a refund with no fee reversal, the paisa the
    // gateway kept on money that went back is exactly the number an institute
    // wants to see.
    effective_mdr_bps_on_captured: paiseToBps(totalDeduction, grossPaise),
    effective_mdr_bps_on_retained: paiseToBps(totalDeduction, retained),
    // bps -> percent is a divide by 100. This used to route through
    // paiseToFixed(), which divides by 100 for PAISE, so every screen printed
    // "236 %" for a 2.36 % MDR.
    effective_mdr_percent_on_captured: Number((paiseToBps(totalDeduction, grossPaise) / 100).toFixed(2)),
    effective_mdr_percent_on_retained: Number((paiseToBps(totalDeduction, retained) / 100).toFixed(2)),

    fee_basis_points_applied: int(rateCard.fee_basis_points, 0),
    gst_percent_applied: Number(rateCard.gst_percent),
    // The arithmetic in words, so the screen can be audited without opening the
    // code. This is what makes the number defensible in front of an accountant.
    formula: {
      fee: `${inr(grossPaise)} × ${Number(paiseToFixed(int(rateCard.fee_basis_points, 0) * 100))}% = ${inr(chargedFee)}`,
      fee_gst: `${inr(chargedFee)} × ${rateCard.gst_percent}% GST = ${inr(feeGst)}`,
      refund: refundPaise > 0
        ? `${inr(refundPaise)} refunded${feeReversal ? `, ${inr(feeReversal)} fee reversed` : ' — gateway fee NOT reversed'}`
        : null,
      net: `${inr(grossPaise)} − ${inr(totalDeduction)} − ${inr(refundPaise)} = ${inr(netSettled)}`,
    },
  };
}

/** Sum lines in paise. Field-by-field integer addition, never a float reduce. */
function aggregateLines(lines = []) {
  const totals = {
    transactions: 0,
    gross_paise: 0,
    refund_paise: 0,
    retained_paise: 0,
    fee_paise: 0,
    fee_gst_paise: 0,
    total_deduction_paise: 0,
    net_settled_paise: 0,
    gateway_reported_lines: 0,
    rate_card_lines: 0,
  };
  for (const line of lines) {
    if (!line) continue;
    totals.transactions++;
    for (const key of ['gross', 'refund', 'retained', 'fee', 'fee_gst', 'total_deduction', 'net_settled']) {
      totals[`${key}_paise`] += int(line[`${key}_paise`], 0);
    }
    if (line.source === 'gateway_reported') totals.gateway_reported_lines++;
    else totals.rate_card_lines++;
  }
  totals.effective_mdr_bps_on_captured = paiseToBps(totals.total_deduction_paise, totals.gross_paise);
  totals.effective_mdr_bps_on_retained = paiseToBps(totals.total_deduction_paise, totals.retained_paise);
  totals.effective_mdr_percent_on_captured = Number((totals.effective_mdr_bps_on_captured / 100).toFixed(2));
  totals.effective_mdr_percent_on_retained = Number((totals.effective_mdr_bps_on_retained / 100).toFixed(2));
  totals.gross_inr = fromPaise(totals.gross_paise);
  totals.net_settled_inr = fromPaise(totals.net_settled_paise);
  return totals;
}

/**
 * The comparison line. Commission aggregators charge on course revenue
 * collected, so the base is gross collected — not the net, and not the fee.
 */
function aggregatorComparison(grossPaise, opts = {}) {
  const rateCard = { ...DEFAULTS, ...(opts.rateCard || {}) };
  const gross = Math.max(0, int(grossPaise, 0));
  const commissionPercent = Number(opts.commissionPercent ?? rateCard.aggregator_commission_percent);
  const commissionBps = Math.round((Number.isFinite(commissionPercent) ? commissionPercent : 0) * 100);
  const commission = pctToPaise(gross, commissionBps);
  const commissionGst = percentPaise(commission, opts.gstPercent ?? rateCard.aggregator_gst_percent);
  const aggregatorTotal = commission + commissionGst;
  return {
    commission_percent: Number.isFinite(commissionPercent) ? commissionPercent : 0,
    gst_percent: Number(opts.gstPercent ?? rateCard.aggregator_gst_percent),
    base_paise: gross,
    commission_paise: commission,
    commission_gst_paise: commissionGst,
    total_paise: aggregatorTotal,
    total_inr: fromPaise(aggregatorTotal),
    per_100000_paise: gross > 0 ? roundPaise((aggregatorTotal * 10000000) / gross) : 0,
    line: `A ${(Number.isFinite(commissionPercent) ? commissionPercent : 0)} % commission aggregator would have taken ${inr(aggregatorTotal)} of the ${inr(gross)} collected (commission ${inr(commission)} + ${opts.gstPercent ?? rateCard.aggregator_gst_percent}% GST ${inr(commissionGst)}). Acadynex takes 0 % — the ${inr(commission + commissionGst)} stays with the institute.`,
  };
}

/**
 * The whole screen payload, computed from lines + totals. Pure: the caller does
 * the reading, this does the arithmetic, which is why the tests can pin it.
 */
function buildTransparency({ lines = [], rateCard = {}, from = null, to = null, tenantId = null }) {
  const card = { ...DEFAULTS, ...(rateCard || {}) };
  const computedLines = lines.map((l) => (l && l.formula ? l : computeLine({ ...l, rateCard: card })));
  const totals = aggregateLines(computedLines);
  const aggregator = aggregatorComparison(totals.gross_paise, { rateCard: card });
  const ourCost = totals.total_deduction_paise;
  const savingsPaise = aggregator.total_paise - ourCost;

  const warnings = [];
  if (totals.rate_card_lines > 0) {
    warnings.push(`${totals.rate_card_lines} of ${totals.transactions} line(s) have no gateway-reported fee; their fee is computed from the configured rate card (${card.fee_basis_points} bp + ${card.gst_percent}% GST). Import the settlement report to replace them with the gateway's own figures.`);
  }
  if (totals.refund_paise > 0 && !card.fee_refunded_on_refund) {
    warnings.push(`Refunds of ${inr(totals.refund_paise)} were issued and the gateway fee on them was kept (${inr(totals.fee_paise + totals.fee_gst_paise)} total). Effective MDR on retained money is therefore ${Number(paiseToFixed(totals.effective_mdr_bps_on_retained * 100))} %, higher than on captured money.`);
  }

  return {
    tenant_id: tenantId,
    period: { from, to },
    rate_card: {
      gateway: card.gateway,
      fee_basis_points: int(card.fee_basis_points, 0),
      fee_percent: Number(paiseToFixed(int(card.fee_basis_points, 0) * 100)),
      gst_percent: Number(card.gst_percent),
      aggregator_commission_percent: Number(card.aggregator_commission_percent),
      fee_refunded_on_refund: Boolean(card.fee_refunded_on_refund),
      platform_commission_percent: 0,
      commission: 'flat ₹15,000/month — 0 % of course revenue',
    },
    totals: {
      ...totals,
      gross_collected: inr(totals.gross_paise),
      gateway_fee: inr(totals.fee_paise),
      gst_on_fee: inr(totals.fee_gst_paise),
      total_deductions: inr(totals.total_deduction_paise),
      net_settled: inr(totals.net_settled_paise),
      refunded: inr(totals.refund_paise),
      effective_mdr_percent: totals.effective_mdr_percent_on_captured,
      effective_mdr_percent_on_retained: totals.effective_mdr_percent_on_retained,
      // Renamed from `edusuite_commission`. The key was unconsumed — no
      // frontend reference and no test asserted it — and it was the last
      // product-named string in a response a director can read, so there was
      // no contract to preserve.
      acadynex_commission: '₹0.00',
    },
    per_transaction: computedLines,
    comparison: {
      aggregator,
      your_actual_cost_paise: ourCost,
      your_actual_cost: inr(ourCost),
      savings_paise: savingsPaise,
      savings: inr(savingsPaise),
      savings_inr: fromPaise(savingsPaise),
      line: aggregator.line,
      headline: savingsPaise > 0
        ? `You kept ${inr(savingsPaise)} more than a 5 % commission aggregator would have allowed.`
        : 'Your gateway cost already exceeds the modelled aggregator commission — check the rate card.',
    },
    warnings,
  };
}

// ── rate card ────────────────────────────────────────────────────────────────

/**
 * The tenant's rate card, read from per-tenant system_settings (011 made
 * settings tenant-scoped) with the shipped defaults underneath.
 */
async function readRateCard(tenantId, db = pool) {
  const card = { ...DEFAULTS };
  const reads = [
    ['gateway_provider', 'gateway', (v) => String(v)],
    ['gateway_fee_basis_points', 'fee_basis_points', (v) => int(v, DEFAULTS.fee_basis_points)],
    ['gateway_fee_gst_percent', 'gst_percent', (v) => Number(v)],
    ['aggregator_commission_percent', 'aggregator_commission_percent', (v) => Number(v)],
  ];
  for (const [key, field, cast] of reads) {
    try {
      // getTenantSetting falls back to tenant 1's global row, which is exactly
      // the deployment-default behaviour a rate card needs.
      const value = await getTenantSettingVia(db, tenantId, key);
      if (value !== null && value !== undefined && String(value).trim() !== '') card[field] = cast(value);
    } catch (err) {
      console.warn(`[SETTLEMENT] rate-card key '${key}' unreadable (${err.message}) — using default`);
    }
  }
  card.fee_refunded_on_refund = /^(1|true|yes|on)$/i.test(String(card.fee_refunded_on_refund || ''));
  return card;
}

async function getTenantSettingVia(db, tenantId, key) {
  if (db === pool) return getTenantSetting(tenantId, key, null);
  const res = await db.query(
    `SELECT value FROM system_settings WHERE key = $1 AND (tenant_id = $2 OR tenant_id = 1)
      ORDER BY tenant_id DESC LIMIT 1`,
    [key, int(tenantId, 1) || 1]
  );
  return res.rows.length ? res.rows[0].value : null;
}

// ── the reads ────────────────────────────────────────────────────────────────

/**
 * Recorded gateway settlement rows for the window. These are the authoritative
 * fees: whatever the gateway's own settlement statement said.
 */
async function fetchLedgerRows({ tenantId, from, to, db }) {
  const params = [tenantId];
  let sql = `
    SELECT s.id, s.payment_id, s.transaction_reference, s.gateway, s.currency,
           s.gross_paise, s.fee_paise, s.fee_gst_paise, s.net_paise, s.refunded_paise,
           s.settled_on, s.settlement_id, s.source, s.notes,
           u.name AS student_name, b.name AS batch_name
      FROM payment_settlements s
      LEFT JOIN payments p ON p.id = s.payment_id
      LEFT JOIN users u ON u.id = p.user_id
      LEFT JOIN batches b ON b.id = p.batch_id
     WHERE s.tenant_id = $1`;
  if (from) { params.push(from); sql += ` AND s.settled_on >= $${params.length}::date`; }
  if (to) { params.push(to); sql += ` AND s.settled_on <= $${params.length}::date`; }
  sql += ' ORDER BY s.settled_on DESC, s.id DESC';
  const res = await db.query(sql, params);
  return res.rows;
}

/**
 * Gateway-captured payments for the window. A row is "online" when it carries a
 * transaction id — cash/cheque collections never touch a gateway and must not
 * appear here with an MDR attached.
 */
async function fetchPaymentRows({ tenantId, from, to, db }) {
  const params = [tenantId];
  let sql = `
    SELECT p.id, p.transaction_id, p.amount, p.payment_status, p.payment_method,
           p.payment_type, p.payment_date, p.receipt_number, p.notes,
           u.name AS student_name, b.name AS batch_name
      FROM payments p
      LEFT JOIN users u ON u.id = p.user_id
      LEFT JOIN batches b ON b.id = p.batch_id
     WHERE p.tenant_id = $1
       AND p.transaction_id IS NOT NULL
       AND p.payment_status IN ('completed','partial','refunded')`;
  // payments.payment_date is a naive (UTC-stored) TIMESTAMP, so the director's
  // IST date is converted to the matching instant rather than compared as text.
  if (from) { params.push(from); sql += ` AND p.payment_date >= ($${params.length}::timestamp AT TIME ZONE 'Asia/Kolkata')`; }
  if (to) { params.push(to); sql += ` AND p.payment_date < ($${params.length}::timestamp AT TIME ZONE 'Asia/Kolkata' + interval '1 day')`; }
  sql += ' ORDER BY p.payment_date DESC';
  const res = await db.query(sql, params);
  return res.rows;
}

/**
 * The screen's data. Ledger rows win; payments with no ledger row are computed
 * from the rate card and flagged. `client` is honoured for tests/transactions.
 */
async function getSettlementTransparency({ tenantId, from, to, client } = {}) {
  const db = client || pool;
  const [card, ledger, payments] = await Promise.all([
    readRateCard(tenantId, db),
    fetchLedgerRows({ tenantId, from, to, db }),
    fetchPaymentRows({ tenantId, from, to, db }),
  ]);

  const lines = [];
  const seen = new Set();

  for (const row of ledger) {
    const gross = int(row.gross_paise, 0);
    const fee = int(row.fee_paise, 0);
    // A ledger row storing only gross+net still yields the fee; GST on the fee
    // is derived at the configured rate and labelled as derived.
    const derivedGst = row.fee_gst_paise !== null && row.fee_gst_paise !== undefined
      ? int(row.fee_gst_paise, 0)
      : percentPaise(fee, card.gst_percent);
    lines.push(computeLine({
      reference: row.transaction_reference || `settlement:${row.id}`,
      paymentId: row.payment_id,
      studentName: row.student_name,
      batchName: row.batch_name,
      gateway: row.gateway,
      settledOn: row.settled_on,
      grossPaise: gross,
      refundPaise: int(row.refunded_paise, 0),
      feePaise: fee,
      feeGstPaise: derivedGst,
      source: row.source === 'rate_card' ? 'rate_card' : 'gateway_reported',
      rateCard: card,
    }));
    if (row.payment_id) seen.add(int(row.payment_id, 0));
    if (row.transaction_reference) seen.add(String(row.transaction_reference));
  }

  for (const p of payments) {
    if (seen.has(int(p.id, 0)) || seen.has(String(p.transaction_id))) continue;
    // A partial refund is its own row with a NEGATIVE amount and
    // payment_type='refund'; it is money going back out, not a charge. A fully
    // refunded row keeps the original (positive) amount with status
    // 'refunded', so the whole of it is the refund.
    const isRefundRow = p.payment_type === 'refund';
    const gross = isRefundRow ? 0 : toPaise(p.amount);
    const refunded = isRefundRow
      ? Math.abs(toPaise(p.amount))
      : (p.payment_status === 'refunded' ? gross : 0);
    lines.push(computeLine({
      reference: p.transaction_id,
      paymentId: p.id,
      studentName: p.student_name,
      batchName: p.batch_name,
      gateway: p.payment_method || card.gateway,
      settledOn: p.payment_date,
      grossPaise: gross,
      refundPaise: refunded,
      rateCard: card,
    }));
  }

  return buildTransparency({ lines, rateCard: card, from: from || null, to: to || null, tenantId: int(tenantId, 1) });
}

/**
 * Import/patch gateway rows. Idempotent on (tenant, gateway, reference) so a
 * re-uploaded settlement CSV cannot double-count a day.
 * Returns paise, never rupees: the caller converts rupee inputs with toPaise().
 */
async function recordSettlementRows({ tenantId, rows = [], client, createdBy = null } = {}) {
  const db = client || pool;
  const card = await readRateCard(tenantId, db);
  const out = { inserted: 0, updated: 0, rejected: [], limit: 500 };
  const slice = rows.slice(0, out.limit);
  if (rows.length > out.limit) out.rejected.push({ index: -1, reason: 'TRUNCATED_OVER_LIMIT' });

  for (const row of slice) {
    const reference = String(row?.transaction_reference || row?.transaction_id || '').trim();
    const grossPaise = row?.gross_paise !== undefined ? int(row.gross_paise, 0) : toPaise(row?.gross_amount);
    if (!reference || grossPaise <= 0) {
      out.rejected.push({ reference: reference || null, reason: 'MISSING_REFERENCE_OR_GROSS' });
      continue;
    }
    const feePaise = row?.fee_paise !== undefined ? int(row.fee_paise, 0) : toPaise(row?.fee_amount);
    const gstPaise = row?.fee_gst_paise !== undefined
      ? int(row.fee_gst_paise, 0)
      : (row?.gst_amount !== undefined ? toPaise(row.gst_amount) : percentPaise(feePaise, card.gst_percent));
    const refundedPaise = row?.refunded_paise !== undefined ? int(row.refunded_paise, 0) : toPaise(row?.refunded_amount);
    const reportedNet = row?.net_paise !== undefined ? int(row.net_paise, 0) : toPaise(row?.net_amount);
    const netPaise = reportedNet > 0
      ? reportedNet
      : grossPaise - feePaise - gstPaise - refundedPaise;

    try {
      const res = await db.query(
        `INSERT INTO payment_settlements
           (tenant_id, payment_id, transaction_reference, gateway, currency,
            gross_paise, fee_paise, fee_gst_paise, net_paise, refunded_paise,
            settled_on, settlement_id, source, notes, created_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
                 COALESCE($11::date, CURRENT_DATE), $12, $13, $14, $15, NOW())
         ON CONFLICT (tenant_id, gateway, transaction_reference) DO UPDATE
            SET gross_paise = EXCLUDED.gross_paise,
                fee_paise = EXCLUDED.fee_paise,
                fee_gst_paise = EXCLUDED.fee_gst_paise,
                net_paise = EXCLUDED.net_paise,
                refunded_paise = EXCLUDED.refunded_paise,
                settled_on = COALESCE(EXCLUDED.settled_on, payment_settlements.settled_on),
                settlement_id = COALESCE(EXCLUDED.settlement_id, payment_settlements.settlement_id),
                payment_id = COALESCE(EXCLUDED.payment_id, payment_settlements.payment_id),
                source = EXCLUDED.source,
                updated_at = NOW()
         RETURNING id, (xmax = 0) AS was_insert`,
        [
          int(tenantId, 1) || 1,
          row.payment_id ? int(row.payment_id, null) : null,
          reference.slice(0, 120),
          String(row.gateway || card.gateway).slice(0, 40),
          String(row.currency || 'INR').slice(0, 3).toUpperCase(),
          grossPaise, feePaise, gstPaise, netPaise, refundedPaise,
          row.settled_on ? String(row.settled_on).slice(0, 10) : null,
          row.settlement_id ? String(row.settlement_id).slice(0, 80) : null,
          row.source === 'rate_card' ? 'rate_card' : 'gateway_reported',
          row.notes ? String(row.notes).slice(0, 500) : null,
          createdBy ? int(createdBy, null) : null,
        ]
      );
      if (res.rows[0]?.was_insert) out.inserted++;
      else out.updated++;
    } catch (err) {
      out.rejected.push({ reference, reason: err.message });
    }
  }
  return out;
}

/** Daily rollup for the chart under the table — one pass over the lines. */
function rollupByDay(lines = []) {
  const byDay = new Map();
  for (const line of lines) {
    const dayKey = line.settled_on ? String(line.settled_on).slice(0, 10) : 'undated';
    if (!byDay.has(dayKey)) {
      byDay.set(dayKey, { day: dayKey, transactions: 0, gross_paise: 0, fee_paise: 0, fee_gst_paise: 0, net_settled_paise: 0, refund_paise: 0 });
    }
    const bucket = byDay.get(dayKey);
    bucket.transactions++;
    for (const key of ['gross', 'fee', 'fee_gst', 'net_settled', 'refund']) bucket[`${key}_paise`] += int(line[`${key}_paise`], 0);
  }
  return [...byDay.values()]
    .sort((a, b) => (a.day < b.day ? 1 : -1))
    .map((b) => ({ ...b, effective_mdr_percent: Number(paiseToFixed(paiseToBps(b.fee_paise + b.fee_gst_paise, b.gross_paise) * 100)) }));
}

module.exports = {
  DEFAULTS,
  // pure, database-free — this is what the test suite pins
  roundPaise,
  pctToPaise,
  percentPaise,
  paiseToBps,
  computeLine,
  aggregateLines,
  aggregatorComparison,
  buildTransparency,
  rollupByDay,
  // reads/writes
  getSettlementTransparency,
  readRateCard,
  recordSettlementRows,
  fetchLedgerRows,
  fetchPaymentRows,
};
