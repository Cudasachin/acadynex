'use strict';

/**
 * fxService.js — live FX rates with a 6h cache, per-order rate lock, INR fallback.
 *
 * Provider: any JSON endpoint returning { rates: { USD: n, ... } } quoted
 * against INR, configured via FX_PROVIDER_URL. Default is the free no-key
 * endpoint below; a keyed provider uses FX_API_KEY (appended as ?apikey= when
 * the URL contains "{KEY}").
 *
 *   FX_PROVIDER_URL — default https://open.er-api.com/v6/latest/INR
 *   FX_API_KEY      — optional, only for keyed providers. NEVER hardcoded.
 *   FX_CACHE_HOURS  — default 6
 *
 * No secrets in code: keys come from env only.
 * NEVER any hardcoded FX rate: on provider failure the service serves the
 * last cached DB row (any age), else throws caller-side to an INR fallback.
 */

const crypto = require('crypto');
const pool = require('../config/database');
const { getTenantSetting } = require('../middleware/scope');
const { normalizeCurrency, isIso4217 } = require('./features/billingRules');

const DEFAULT_PROVIDER = 'https://open.er-api.com/v6/latest/INR';
const CACHE_HOURS = Number(process.env.FX_CACHE_HOURS) || 6;

function providerUrl() {
  let url = process.env.FX_PROVIDER_URL || DEFAULT_PROVIDER;
  if (url.includes('{KEY}')) url = url.replace('{KEY}', encodeURIComponent(process.env.FX_API_KEY || ''));
  return url;
}

async function fetchLiveRates() {
  const url = providerUrl();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error(`FX provider HTTP ${res.status}`);
    const body = await res.json();
    // open.er-api.com shape: { result, base_code: 'INR', rates: { USD: 0.011, ... } }
    // rates are "1 INR buys X foreign" — invert to "1 foreign costs N INR".
    const rates = body.rates || body.data || {};
    const out = {};
    for (const [code, perInr] of Object.entries(rates)) {
      const c = normalizeCurrency(code);
      const v = Number(perInr);
      if (isIso4217(c) && Number.isFinite(v) && v > 0) out[c] = 1 / v;
    }
    if (!Object.keys(out).length) throw new Error('FX provider returned no usable rates');
    return out;
  } finally {
    clearTimeout(timer);
  }
}

async function refreshCache() {
  const rates = await fetchLiveRates();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const [code, rate] of Object.entries(rates)) {
      await client.query(
        `INSERT INTO fx_rates (currency, rate_to_inr, fetched_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (currency) DO UPDATE SET rate_to_inr = $2, fetched_at = NOW()`,
        [code, rate]
      );
    }
    await client.query(
      `INSERT INTO fx_rates (currency, rate_to_inr, fetched_at) VALUES ('INR', 1, NOW())
       ON CONFLICT (currency) DO UPDATE SET rate_to_inr = 1, fetched_at = NOW()`
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
  console.log(`💱 FX cache refreshed (${Object.keys(rates).length} currencies)`);
  return rates;
}

/**
 * Rate "to INR" for a currency: how much INR 1 unit costs. INR → 1.
 * Serves the DB cache when fresh (<6h), refreshes when stale, and on provider
 * failure serves the last cached row of ANY age. Throws only when the currency
 * was never cached — callers then fall back to INR-only behaviour.
 */
async function getRateToInr(currency) {
  const code = normalizeCurrency(currency) || 'INR';
  if (code === 'INR') return { currency: 'INR', rateToInr: 1, fetchedAt: new Date(), cached: false };
  let row = null;
  try {
    const r = await pool.query('SELECT currency, rate_to_inr, fetched_at FROM fx_rates WHERE currency = $1', [code]);
    row = r.rows[0] || null;
  } catch (err) {
    console.warn('⚠️ fxService cache read failed:', err.message);
  }
  const ageHrs = row ? (Date.now() - new Date(row.fetched_at).getTime()) / 36e5 : Infinity;
  if (row && ageHrs < CACHE_HOURS) {
    return { currency: code, rateToInr: Number(row.rate_to_inr), fetchedAt: row.fetched_at, cached: true };
  }
  try {
    const live = await refreshCache();
    if (live[code]) {
      return { currency: code, rateToInr: live[code], fetchedAt: new Date(), cached: false };
    }
  } catch (err) {
    console.warn('⚠️ FX provider failed, serving stale cache:', err.message);
  }
  if (row) {
    console.warn(`⚠️ Serving STALE fx rate for ${code} (age ${ageHrs.toFixed(1)}h)`);
    return { currency: code, rateToInr: Number(row.rate_to_inr), fetchedAt: row.fetched_at, cached: true, stale: true };
  }
  throw new Error(`No FX rate available for ${code}`);
}

// ── Currency allowlist per tenant (via system_settings) ─────────────────────

const DEFAULT_ALLOWLIST = ['INR'];

function parseAllowlist(raw) {
  if (!raw) return null;
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (Array.isArray(v)) {
      const list = v.map(normalizeCurrency).filter(isIso4217);
      return list.length ? [...new Set(['INR', ...list])] : null; // INR always allowed
    }
  } catch { /* fall through to CSV */ }
  const list = String(raw).split(',').map(normalizeCurrency).filter(isIso4217);
  return list.length ? [...new Set(['INR', ...list])] : null;
}

async function getAllowedCurrencies(tenantId) {
  const tid = Number(tenantId) || 1;
  try {
    const raw = await getTenantSetting(tid, 'billing.allowed_currencies', null);
    return parseAllowlist(raw) || [...DEFAULT_ALLOWLIST];
  } catch (err) {
    console.warn('⚠️ fxService allowlist read failed:', err.message);
    return [...DEFAULT_ALLOWLIST];
  }
}

async function setAllowedCurrencies(tenantId, currencies) {
  const tid = Number(tenantId) || 1;
  const list = [...new Set((currencies || []).map(normalizeCurrency).filter(isIso4217))];
  if (!list.includes('INR')) list.unshift('INR');
  await pool.query(
    `INSERT INTO system_settings (tenant_id, key, value, description)
     VALUES ($1, 'billing.allowed_currencies', $2, 'ISO-4217 allowlist for billing (JSON array)')
     ON CONFLICT (tenant_id, key) DO UPDATE SET value = $2`,
    [tid, JSON.stringify(list)]
  );
  return list;
}

async function isCurrencyAllowed(tenantId, currency) {
  const code = normalizeCurrency(currency);
  if (code === 'INR') return true;
  return (await getAllowedCurrencies(tenantId)).includes(code);
}

// ── Rate lock per order ─────────────────────────────────────────────────────
// A quote locks its rate for 15 minutes (in-memory; the durable lock is the
// fx_* columns written onto the payments row at charge time — see
// billingService.lockFxOnPayment). Locks are keyed by an opaque id returned
// to the client; the server re-validates the id, never trusts a client rate.

const _locks = new Map(); // id -> { currency, rateToInr, expiresAt }
const LOCK_MS = 15 * 60 * 1000;

function lockRate(currency, rateToInr) {
  // CSPRNG suffix: lock ids are client-visible, so Math.random's predictable
  // output must not let one buyer guess another order's lock.
  const id = `fx_${Date.now().toString(36)}_${crypto.randomBytes(9).toString('hex')}`;
  _locks.set(id, { currency: normalizeCurrency(currency), rateToInr: Number(rateToInr), expiresAt: Date.now() + LOCK_MS });
  // Opportunistic sweep so the map cannot grow forever.
  if (_locks.size > 5000) {
    const now = Date.now();
    for (const [k, v] of _locks) if (v.expiresAt <= now) _locks.delete(k);
  }
  return { lockId: id, expiresAt: new Date(Date.now() + LOCK_MS).toISOString() };
}

function resolveLock(lockId) {
  const l = _locks.get(lockId);
  if (!l) return null;
  if (l.expiresAt <= Date.now()) {
    _locks.delete(lockId);
    return null;
  }
  return l;
}

module.exports = {
  CACHE_HOURS,
  getRateToInr,
  refreshCache,
  getAllowedCurrencies,
  setAllowedCurrencies,
  isCurrencyAllowed,
  lockRate,
  resolveLock,
};
