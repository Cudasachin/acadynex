'use strict';
/* examRules.js — PURE exam scoring/timer/proctor maths. Zero requires, no DB, no clock. */

function num(v, fb) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fb;
}
function normStr(s) {
  return String(s === undefined || s === null ? '' : s).trim().toLowerCase().replace(/\s+/g, ' ');
}

/* Numeric within tolerance. Returns 1 (full), 0 (wrong), null (unparseable/unanswered). */
function scoreNumeric(answer, expected, tolerance) {
  if (answer === undefined || answer === null || String(answer).trim() === '') return null;
  const a = Number(String(answer).trim().replace(/,/g, ''));
  const e = Number(expected);
  const t = Math.max(0, num(tolerance, 0));
  if (!Number.isFinite(a) || !Number.isFinite(e)) return null;
  return Math.abs(a - e) <= t ? 1 : 0;
}

/* Fill-in-blank: true if normalized answer matches any accepted key. */
function scoreFIB(answer, accepted) {
  const a = normStr(answer);
  if (!a) return false;
  const keys = Array.isArray(accepted) ? accepted : [accepted];
  return keys.some((k) => normStr(k) !== '' && normStr(k) === a);
}

/* Matching pairs: {left: right} vs key. Partial credit fraction 0..1. */
function scoreMatching(pairs, key) {
  const k = key && typeof key === 'object' ? key : {};
  const total = Object.keys(k).length;
  if (!total) return { correct: 0, total: 0, fraction: 0 };
  const p = pairs && typeof pairs === 'object' ? pairs : {};
  let correct = 0;
  for (const left of Object.keys(k)) {
    if (normStr(p[left]) !== '' && normStr(p[left]) === normStr(k[left])) correct += 1;
  }
  return { correct, total, fraction: Math.round((correct / total) * 1000) / 1000 };
}

/* Rubric total: criteria [{id|max}] + awarded {id: n} or [{id, marks}]. Clamped per criterion. */
function rubricTotal(criteria, awarded) {
  const list = Array.isArray(criteria) ? criteria : [];
  const map = {};
  if (Array.isArray(awarded)) {
    for (const r of awarded) { if (r && r.id !== undefined) map[String(r.id)] = num(r.marks, 0); }
  } else if (awarded && typeof awarded === 'object') {
    for (const [id, v] of Object.entries(awarded)) map[String(id)] = num(v, 0);
  }
  let total = 0;
  let max = 0;
  for (const c of list) {
    const cap = Math.max(0, num(c && (c.max !== undefined ? c.max : c.max_marks), 0));
    max += cap;
    total += Math.min(cap, Math.max(0, num(map[String(c && c.id)], 0)));
  }
  return { total: Math.round(total * 100) / 100, max: Math.round(max * 100) / 100 };
}

/* Section pass/fail against cutoff. */
function sectionVerdict(scored, cutoff) {
  const s = num(scored, 0);
  const c = num(cutoff, 0);
  const passed = s >= c;
  return passed ? 'pass' : 'fail';
}

/* Server-authoritative timer: remainingMs minus server elapsed since lastPing. */
function serverTimer(remainingMs, serverNowMs, lastPingMs) {
  const rem = Math.max(0, num(remainingMs, 0));
  const elapsed = Math.max(0, num(serverNowMs, 0) - num(lastPingMs, num(serverNowMs, 0)));
  const left = Math.max(0, rem - elapsed);
  return { remainingMs: Math.floor(left), expired: left <= 0 };
}

/* Autosave merge: newest updatedAt wins per question id. Inputs: {qid: {answer, updatedAt}}. */
function autosaveMerge(base, incoming) {
  const b = base && typeof base === 'object' ? base : {};
  const n = incoming && typeof incoming === 'object' ? incoming : {};
  const out = {};
  for (const qid of new Set([...Object.keys(b), ...Object.keys(n)])) {
    const old = b[qid];
    const cur = n[qid];
    if (cur === undefined) { out[qid] = old; continue; }
    if (old === undefined) { out[qid] = cur; continue; }
    const ot = num(old && old.updatedAt, 0);
    const ct = num(cur && cur.updatedAt, 0);
    out[qid] = ct >= ot ? cur : old;
  }
  return out;
}

/* Proctor flag score: tab-switch 6/cap10, fullscreen_exit 5/cap6, webcam flags 8/cap5. */
const FLAG_WEIGHTS = {
  tab_switch: { points: 6, cap: 10 }, tab_hidden: { points: 6, cap: 10 },
  fullscreen_exit: { points: 5, cap: 6 },
  webcam_missing: { points: 8, cap: 5 }, webcam_snapshot_flag: { points: 8, cap: 5 },
  webcam_no_face: { points: 8, cap: 5 }, multiple_faces: { points: 8, cap: 5 },
};
function flagScore(events) {
  const list = Array.isArray(events) ? events : [];
  const counts = {};
  for (const e of list) {
    const t = String((e && e.event_type) || (typeof e === 'string' ? e : '') || '');
    if (!t || !FLAG_WEIGHTS[t]) continue;
    counts[t] = (counts[t] || 0) + 1;
  }
  let points = 0;
  const reasons = [];
  for (const [type, w] of Object.entries(FLAG_WEIGHTS)) {
    const c = counts[type] || 0;
    if (!c) continue;
    const counted = Math.min(c, w.cap);
    const earned = counted * w.points;
    points += earned;
    reasons.push({ event_type: type, count: c, counted, points: earned, capped: c > w.cap });
  }
  reasons.sort((a, b) => b.points - a.points);
  const score = Math.max(0, Math.min(100, 100 - points));
  return { score, points, counts, reasons };
}

module.exports = {
  scoreNumeric, scoreFIB, scoreMatching, rubricTotal,
  sectionVerdict, serverTimer, autosaveMerge, flagScore, FLAG_WEIGHTS,
};
