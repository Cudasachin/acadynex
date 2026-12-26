'use strict';

/**
 * commsRules.js — PURE comms helpers (no DB, no network, no requires).
 * Covered by backend/tests/comms-automation.test.cjs (plain node, no DB).
 */

/** Render {{merge.fields}} from variables; unknown keys stay literal. */
function renderMergeFields(content, variables = {}) {
  if (!content) return '';
  return String(content).replace(/\{\{\s*([\w.]+)\s*\}\}/g, (m, key) => {
    const val = key.split('.').reduce(
      (o, k) => (o && Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined),
      variables
    );
    return val === undefined || val === null ? m : String(val);
  });
}

/**
 * Quiet-hours check. Hours are 0-23 UTC; overnight windows wrap
 * (e.g. 22→7 means 22:00–06:59). Default 21:00–08:00 UTC.
 */
function isQuietHours(date = new Date(), startHour = 21, endHour = 8) {
  const h = new Date(date).getUTCHours();
  const s = Number(startHour);
  const e = Number(endHour);
  if (s === e) return false;
  return s < e ? (h >= s && h < e) : (h >= s || h < e);
}

/**
 * Deterministic A/B pick: same seedKey always resolves to the same variant.
 * variants: [{ name, weight? }] — weights default to 1.
 */
function pickVariant(variants = [], seedKey = '') {
  const list = (variants || []).filter(Boolean);
  if (list.length === 0) return null;
  if (list.length === 1) return list[0].name !== undefined ? list[0].name : list[0];
  let hash = 5381;
  const s = String(seedKey);
  for (let i = 0; i < s.length; i++) hash = ((hash << 5) + hash + s.charCodeAt(i)) >>> 0;
  const total = list.reduce((n, v) => n + (Number(v.weight) > 0 ? Number(v.weight) : 1), 0);
  let roll = (hash % 1000) / 1000 * total;
  for (const v of list) {
    roll -= Number(v.weight) > 0 ? Number(v.weight) : 1;
    if (roll < 0) return v.name !== undefined ? v.name : v;
  }
  const last = list[list.length - 1];
  return last.name !== undefined ? last.name : last;
}

module.exports = { renderMergeFields, isQuietHours, pickVariant };
