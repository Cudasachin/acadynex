/**
 * paymentChargeService.js — the single source of truth for gateway charges.
 *
 * A student's course fee ("base amount") and the convenience fee charged on
 * top of it are different things:
 *
 *   convenience fee = base × PAYMENT_CHARGE_RATE%   (default 2%)
 *   GST on the fee  = fee  × PAYMENT_GST_PERCENT%   (default 18%)
 *   total payable   = base + fee + GST
 *
 * All arithmetic is done in integer paise so the checkout, the Razorpay order
 * and the payment ledger always agree to the paisa. Rupee values only exist at
 * the API edge.
 *
 * The quote is computed on the server only. Order creation calls this module
 * and stores the breakdown in the gateway order notes; verification re-reads
 * those notes and re-checks the arithmetic before booking the ledger row, so a
 * client can never choose what it pays or how much credit it receives.
 */

'use strict';

const { toPaise, fromPaise } = require('../utils/money');

const DEFAULT_CHARGE_RATE_PERCENT = 2;
const DEFAULT_GST_PERCENT = 18;
const DEFAULT_MIN_AMOUNT = 1;

function readPercentEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.min(100, value);
}

function readMinAmountEnv() {
  const raw = process.env.PAYMENT_MIN_AMOUNT;
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_MIN_AMOUNT;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_MIN_AMOUNT;
  return value;
}

/** Current rate card. Read at call time so a restart is not needed in tests. */
function getChargeConfig() {
  return {
    charge_rate_percent: readPercentEnv('PAYMENT_CHARGE_RATE', DEFAULT_CHARGE_RATE_PERCENT),
    gst_percent: readPercentEnv('PAYMENT_GST_PERCENT', DEFAULT_GST_PERCENT),
  };
}

/** The smallest part payment the institute accepts (never more than what is due). */
function getMinimumAmount(outstandingRupees) {
  const outstandingPaise = Math.max(0, toPaise(outstandingRupees));
  const minPaise = toPaise(readMinAmountEnv());
  return fromPaise(Math.min(minPaise, outstandingPaise));
}

/**
 * Percent of an integer paise amount, rounded half-up to the nearest paisa.
 * The percent is scaled to milli-percent so 12.5% stays exact.
 */
function percentOfPaise(basePaise, percent) {
  const base = Math.round(Number(basePaise) || 0);
  const pct = Number(percent);
  if (!base || !Number.isFinite(pct) || pct <= 0) return 0;
  const milliPercent = Math.round(pct * 1000);
  return Math.round((base * milliPercent) / 100000);
}

/**
 * Compute the full breakdown for a base (course-fee) amount.
 *
 * @param {number|string} baseAmountRupees
 * @param {{charge_rate_percent?: number, gst_percent?: number}} [rates]
 * @returns {object} both rupee fields (API) and paise fields (internal)
 */
function computeChargeQuote(baseAmountRupees, rates = null) {
  const config = rates && rates.charge_rate_percent !== undefined
    ? {
        charge_rate_percent: Number(rates.charge_rate_percent),
        gst_percent: Number(rates.gst_percent),
      }
    : getChargeConfig();

  const basePaise = toPaise(baseAmountRupees);
  if (!Number.isFinite(basePaise) || basePaise < 0) {
    throw new RangeError('Base amount must be a non-negative number.');
  }

  const feePaise = percentOfPaise(basePaise, config.charge_rate_percent);
  const gstPaise = percentOfPaise(feePaise, config.gst_percent);
  const totalPaise = basePaise + feePaise + gstPaise;

  return {
    base_amount: fromPaise(basePaise),
    convenience_fee: fromPaise(feePaise),
    gst_on_fee: fromPaise(gstPaise),
    total_payable: fromPaise(totalPaise),
    currency: 'INR',
    charge_rate_percent: config.charge_rate_percent,
    gst_percent: config.gst_percent,
    base_paise: basePaise,
    convenience_fee_paise: feePaise,
    gst_on_fee_paise: gstPaise,
    total_payable_paise: totalPaise,
  };
}

/** Strip the internal paise fields before sending a quote to a browser. */
function toPublicQuote(quote) {
  return {
    base_amount: quote.base_amount,
    convenience_fee: quote.convenience_fee,
    gst_on_fee: quote.gst_on_fee,
    total_payable: quote.total_payable,
    currency: quote.currency || 'INR',
    charge_rate_percent: quote.charge_rate_percent,
    gst_percent: quote.gst_percent,
  };
}

/** Razorpay notes must be string→string and should stay short. */
function chargeNotes(quote) {
  return {
    base_amount: Number(quote.base_amount).toFixed(2),
    convenience_fee: Number(quote.convenience_fee).toFixed(2),
    gst_on_fee: Number(quote.gst_on_fee).toFixed(2),
    total_amount: Number(quote.total_payable).toFixed(2),
    charge_rate_percent: String(quote.charge_rate_percent),
    gst_percent: String(quote.gst_percent),
  };
}

/** A zero-charge quote for orders created before charges were itemised. */
function legacyQuote(basePaise) {
  const safePaise = Math.max(0, Math.round(Number(basePaise) || 0));
  return {
    base_amount: fromPaise(safePaise),
    convenience_fee: 0,
    gst_on_fee: 0,
    total_payable: fromPaise(safePaise),
    currency: 'INR',
    charge_rate_percent: 0,
    gst_percent: 0,
    base_paise: safePaise,
    convenience_fee_paise: 0,
    gst_on_fee_paise: 0,
    total_payable_paise: safePaise,
    legacy: true,
  };
}

/**
 * Read the charge breakdown the server wrote into a Razorpay order's notes.
 *
 * New orders carry total_amount/base_amount/fee/GST plus the rates that were
 * used. They are re-checked against the rates stored in the SAME notes, so a
 * later env change cannot invalidate an in-flight checkout. Orders created
 * before this change have no breakdown: the whole captured amount is the base
 * and there were no charges.
 *
 * Returns null when the notes are present but internally inconsistent.
 */
function resolveChargeFromNotes(notes, fallbackBasePaise) {
  const rawTotal = notes && notes.total_amount;
  if (rawTotal === undefined || rawTotal === null || String(rawTotal).trim() === '') {
    return legacyQuote(fallbackBasePaise);
  }

  const rate = Number(notes.charge_rate_percent);
  const gstPercent = Number(notes.gst_percent);
  if (!Number.isFinite(rate) || rate < 0 || !Number.isFinite(gstPercent) || gstPercent < 0) {
    return null;
  }

  const basePaise = toPaise(notes.base_amount);
  if (!(basePaise > 0)) return null;

  const quote = computeChargeQuote(fromPaise(basePaise), {
    charge_rate_percent: rate,
    gst_percent: gstPercent,
  });

  const totalPaise = toPaise(rawTotal);
  const feePaise = toPaise(notes.convenience_fee);
  const gstPaise = toPaise(notes.gst_on_fee);

  if (quote.total_payable_paise !== totalPaise) return null;
  if (quote.convenience_fee_paise !== feePaise) return null;
  if (quote.gst_on_fee_paise !== gstPaise) return null;

  return { ...quote, legacy: false };
}

module.exports = {
  DEFAULT_CHARGE_RATE_PERCENT,
  DEFAULT_GST_PERCENT,
  getChargeConfig,
  getMinimumAmount,
  percentOfPaise,
  computeChargeQuote,
  toPublicQuote,
  chargeNotes,
  legacyQuote,
  resolveChargeFromNotes,
};
