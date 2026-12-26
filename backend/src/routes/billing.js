'use strict';

/**
 * billing.js — BILLING CORE routes (multicurrency quotes + original-currency
 * refund preview). Money is integer minor units + ISO-4217 code; no floats,
 * no hardcoded FX — rates come from fxService, math from billingRules.
 *
 *   GET  /currencies — tenant allowlist with live rates (INR fallback)
 *   POST /quote      — server-side calc + 15-min rate lock
 *   POST /refund     — refund breakdown in the payment's ORIGINAL currency
 *                      (preview + audit; gateway execution stays in
 *                      POST /payments/refund — see handler note)
 */

const express = require('express');
const router = express.Router();

const { numericIdParam } = require('../utils/params');

router.param('id', numericIdParam('id'));

const { auth, authorize, requirePermission } = require('../middleware/auth');
const { tenantIdOf } = require('../middleware/scope');
const pool = require('../config/database');
const { isEnabled } = require('../services/featureFlags');
const { auditLog } = require('../services/auditLog');
const { getRateToInr, getAllowedCurrencies, lockRate, resolveLock } = require('../services/fxService');
const {
  normalizeCurrency,
  isIso4217,
  toMinor,
  fromMinor,
  convertMinor,
  quoteTotals,
} = require('../services/features/billingRules');

// ── GET /currencies ──────────────────────────────────────────────────────────

router.get('/currencies', auth, async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    // Flag off (or unset row → on): multicurrency collapses to INR-only.
    const multi = await isEnabled(tid, 'billing.multicurrency');
    const allowed = multi ? await getAllowedCurrencies(tid) : ['INR'];
    const currencies = [];
    for (const code of allowed) {
      try {
        const r = await getRateToInr(code);
        currencies.push({ code, rate_to_inr: r.rateToInr, cached: !!r.cached, stale: !!r.stale });
      } catch {
        // INR fallback: an uncached currency never 500s the list.
        if (code !== 'INR') console.warn(`⚠️ No FX rate for ${code}, omitted from list`);
      }
    }
    if (!currencies.length) currencies.push({ code: 'INR', rate_to_inr: 1, cached: false });
    return res.json({ currencies, multicurrency: multi });
  } catch (err) {
    console.error('❌ GET /billing/currencies failed:', err.message);
    return res.status(500).json({ error: 'Could not load currencies' });
  }
});

// ── POST /quote ──────────────────────────────────────────────────────────────
// Body: { base_amount_minor (INR minor, required), currency?, gst_percent?,
//         lock_id? } — the server converts + taxes; the client never does.

router.post('/quote', auth, async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const baseMinor = Math.round(Number(req.body.base_amount_minor));
    if (!Number.isSafeInteger(baseMinor) || baseMinor < 0) {
      return res.status(400).json({ error: 'base_amount_minor must be a non-negative integer (INR minor units)' });
    }
    const currency = normalizeCurrency(req.body.currency) || 'INR';
    if (!isIso4217(currency)) return res.status(400).json({ error: 'currency must be an ISO-4217 code' });
    const gstPercent = req.body.gst_percent === undefined ? 18 : Number(req.body.gst_percent);
    if (!Number.isFinite(gstPercent) || gstPercent < 0 || gstPercent > 100) {
      return res.status(400).json({ error: 'gst_percent must be between 0 and 100' });
    }

    // Non-INR needs the flag AND the tenant allowlist.
    if (currency !== 'INR') {
      if (!(await isEnabled(tid, 'billing.multicurrency'))) {
        return res.status(403).json({ error: 'Multicurrency billing is not enabled for your institute', code: 'FLAG_DISABLED' });
      }
      if (!(await getAllowedCurrencies(tid)).includes(currency)) {
        return res.status(400).json({ error: `Currency ${currency} is not enabled for your institute` });
      }
    }

    // Rate: a live lock wins; a stale/foreign lock_id is rejected, never trusted.
    let rateToInr = 1;
    let lock = null;
    let fallbackToInr = false;
    if (req.body.lock_id) {
      lock = resolveLock(String(req.body.lock_id));
      if (!lock || lock.currency !== currency) {
        return res.status(400).json({ error: 'Rate lock expired or does not match this currency — request a fresh quote' });
      }
      rateToInr = lock.rateToInr;
    } else if (currency !== 'INR') {
      try {
        rateToInr = (await getRateToInr(currency)).rateToInr;
      } catch {
        // INR fallback: provider + cache both empty → quote in INR, say so.
        console.warn(`⚠️ FX unavailable for ${currency}, quoting in INR`);
        fallbackToInr = true;
      }
    }

    const target = fallbackToInr ? 'INR' : currency;
    const effectiveRate = fallbackToInr ? 1 : rateToInr;
    const convertedMinor = convertMinor(baseMinor, 'INR', target, 1, effectiveRate);
    const totals = quoteTotals({ baseMinor: convertedMinor, currency: target, gstPercent });
    const freshLock = lock ? null : lockRate(target, effectiveRate);

    await auditLog({
      tenantId: tid, actorId: req.user.id, action: 'billing.quote',
      entity: 'quote', meta: { baseMinor, currency: target, totalMinor: totals.totalMinor, rateToInr: effectiveRate, fallbackToInr },
    });

    return res.json({
      ...totals,
      base_amount_minor: baseMinor,
      base_currency: 'INR',
      rate_to_inr: effectiveRate,
      lock_id: freshLock ? freshLock.lockId : req.body.lock_id,
      lock_expires_at: freshLock ? freshLock.expiresAt : undefined,
      fallback_to_inr: fallbackToInr,
      display_total: `${target} ${fromMinor(totals.totalMinor, target)}`,
    });
  } catch (err) {
    console.error('❌ POST /billing/quote failed:', err.message);
    return res.status(500).json({ error: 'Could not build quote' });
  }
});

// ── POST /refund ─────────────────────────────────────────────────────────────
// Body: { payment_id (required), amount_minor? (default: full), reason? }
// Returns the refund computed in the payment's ORIGINAL charged currency.
// It does NOT move money: Razorpay execution + ledger writes are owned by
// POST /payments/refund (controller holds the row lock + idempotency). This
// endpoint is the multicurrency preview/audit step in front of it.

router.post('/refund', auth, authorize('admin', 'sub_admin'), requirePermission('payments', 'write'), async (req, res) => {
  try {
    const tid = tenantIdOf(req.user);
    const paymentId = Number(req.body.payment_id);
    if (!Number.isSafeInteger(paymentId) || paymentId < 1) {
      return res.status(400).json({ error: 'payment_id must be a positive integer' });
    }
    const r = await pool.query(
      'SELECT id, payment_status, currency, charged_currency, charged_amount_minor, fx_rate_to_inr, fx_rate, paid_amount, amount FROM payments WHERE id = $1 AND tenant_id = $2',
      [paymentId, tid]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Payment not found' });
    const p = r.rows[0];
    if (p.payment_status !== 'completed' && p.payment_status !== 'partial') {
      return res.status(400).json({ error: `A '${p.payment_status}' payment cannot be refunded` });
    }

    // Original currency first; legacy rows predate the columns → INR + DECIMAL.
    const currency = normalizeCurrency(p.charged_currency || p.currency) || 'INR';
    const originalMinor = p.charged_amount_minor != null
      ? Number(p.charged_amount_minor)
      : toMinor(p.paid_amount || p.amount || 0, 'INR');
    const refundMinor = req.body.amount_minor === undefined ? originalMinor : Math.round(Number(req.body.amount_minor));
    if (!Number.isSafeInteger(refundMinor) || refundMinor <= 0) {
      return res.status(400).json({ error: 'amount_minor must be a positive integer' });
    }
    if (refundMinor > originalMinor) {
      return res.status(400).json({ error: `Refund ${refundMinor} exceeds the original charge of ${originalMinor} minor units` });
    }

    // INR equivalent for the ledger view: stored lock rate preferred, else live.
    let rateToInr = Number(p.fx_rate_to_inr || p.fx_rate) || null;
    if (currency !== 'INR' && !rateToInr) {
      try {
        rateToInr = (await getRateToInr(currency)).rateToInr;
      } catch {
        return res.status(502).json({ error: `No FX rate available for ${currency} — cannot value this refund in INR` });
      }
    }
    const inrMinor = currency === 'INR' ? refundMinor : convertMinor(refundMinor, currency, 'INR', rateToInr, 1);

    await auditLog({
      tenantId: tid, actorId: req.user.id, action: 'billing.refund_preview',
      entity: 'payment', entityId: paymentId,
      meta: { currency, refundMinor, inrMinor, rateToInr: rateToInr || 1, reason: req.body.reason || null },
    });
    console.log(`💸 Refund preview: payment ${paymentId} → ${currency} ${fromMinor(refundMinor, currency)}`);

    return res.json({
      payment_id: paymentId,
      currency,
      refund_amount_minor: refundMinor,
      original_amount_minor: originalMinor,
      inr_equivalent_minor: inrMinor,
      rate_to_inr: rateToInr || 1,
      display_refund: `${currency} ${fromMinor(refundMinor, currency)}`,
      note: 'Preview only — execute via POST /payments/refund',
    });
  } catch (err) {
    console.error('❌ POST /billing/refund failed:', err.message);
    return res.status(500).json({ error: 'Could not preview refund' });
  }
});

module.exports = router;
