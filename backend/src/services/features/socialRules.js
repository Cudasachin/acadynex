/**
 * socialRules.js — EXPERIENCE / SOCIAL pure rules (NO database access).
 *
 * Streak updates, leaderboard ranking, badge award evaluation, membership
 * tier gating, reaction toggling, and the points table. Deterministic and
 * unit-testable without a DB connection (see backend/tests/social.test.cjs).
 * Routes import these via socialService; tests require ONLY this file.
 *
 * Dates are UTC calendar days ('YYYY-MM-DD').
 */

'use strict';

const FLAGS = {
  GAMIFY: 'learn.gamify',
  COMMUNITY: 'learn.community',
  MEMBERSHIPS: 'learn.memberships',
};

// ── points table ─────────────────────────────────────────────────────────────

/** Fixed award per action; unknown actions earn 0 (never throw). */
const POINTS = {
  doubt_asked: 5,
  doubt_resolved: 20,
  answer_verified: 10,
  reaction_received: 1,
  streak_day: 2,
  enrollment_welcome: 10,
  course_completed: 50,
};

function pointsFor(action) {
  const v = POINTS[String(action || '')];
  return Number.isInteger(v) ? v : 0;
}

// ── streaks ──────────────────────────────────────────────────────────────────

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function shiftDay(dayStr, deltaDays) {
  const d = new Date(`${dayStr}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) return null;
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

/**
 * Next streak state for `todayStr` (UTC day, injected so tests are exact).
 * Same day → unchanged; consecutive day → +1; gap or first ever → 1.
 * A bad `todayStr` leaves the previous state untouched.
 */
function updateStreak(prev, todayStr) {
  const count = Number.isInteger(prev?.count) && prev.count > 0 ? prev.count : 0;
  const last = typeof prev?.last_at === 'string' && DAY_RE.test(prev.last_at) ? prev.last_at : null;
  if (typeof todayStr !== 'string' || !DAY_RE.test(todayStr) || shiftDay(todayStr, 0) === null) {
    return { count, last_at: last };
  }
  if (last === todayStr) return { count, last_at: last };
  if (last !== null && shiftDay(todayStr, -1) === last) {
    return { count: count + 1, last_at: todayStr };
  }
  return { count: 1, last_at: todayStr };
}

// ── leaderboard ──────────────────────────────────────────────────────────────

/**
 * Competition rank ("1,2,2,4"): 1 + rows strictly above the user's total.
 * `totals`: [{ user_id, total }]. Null when the user has no row.
 */
function leaderboardRank(totals, userId) {
  const rows = Array.isArray(totals) ? totals : [];
  const mine = rows.find((r) => String(r?.user_id) === String(userId));
  if (!mine || !Number.isFinite(Number(mine.total))) return null;
  const total = Number(mine.total);
  let above = 0;
  for (const r of rows) {
    if (Number.isFinite(Number(r?.total)) && Number(r.total) > total) above += 1;
  }
  return above + 1;
}

// ── badges ───────────────────────────────────────────────────────────────────

const BADGE_OPS = ['>=', '>', '<=', '<', '=='];

/**
 * Does `stats` satisfy `rule`? rule: { metric, op, value, kind? }.
 * metrics: 'points_total' | 'streak' (needs kind) | any numeric stats key.
 * stats: { points_total, streaks: { kind: count }, ... }. Unknown → false.
 */
function evaluateBadgeAward(rule, stats) {
  if (!rule || typeof rule !== 'object' || !BADGE_OPS.includes(rule.op)) return false;
  const want = Number(rule.value);
  if (!Number.isFinite(want)) return false;
  const s = stats && typeof stats === 'object' ? stats : {};
  let have;
  if (rule.metric === 'points_total') {
    have = Number(s.points_total);
  } else if (rule.metric === 'streak') {
    if (!rule.kind) return false;
    have = Number(s.streaks?.[rule.kind]);
  } else if (typeof rule.metric === 'string' && rule.metric) {
    have = Number(s[rule.metric]);
  } else {
    return false;
  }
  if (!Number.isFinite(have)) return false;
  switch (rule.op) {
    case '>=': return have >= want;
    case '>': return have > want;
    case '<=': return have <= want;
    case '<': return have < want;
    case '==': return have === want;
    default: return false;
  }
}

// ── membership tier gate ─────────────────────────────────────────────────────

/** Higher rank wins. Non-integer input (incl. no membership) → false. */
function tierGateCheck(memberRank, requiredRank) {
  if (!Number.isInteger(memberRank) || !Number.isInteger(requiredRank)) return false;
  return memberRank >= requiredRank;
}

// ── reactions ────────────────────────────────────────────────────────────────

/** Trimmed emoji/shortcode (1..16 chars) or null. Pure validation only. */
function normalizeReaction(emoji) {
  const e = String(emoji || '').trim();
  if (!e || e.length > 16) return null;
  return e;
}

/**
 * Toggle `userId` in `reactions[emoji]`; drops emptied keys. Never mutates.
 * reactions shape: { "👍": [userIds...] }. Bad emoji → unchanged copy.
 */
function toggleReaction(reactions, userId, emoji) {
  const e = normalizeReaction(emoji);
  const uid = Number(userId);
  const src = reactions && typeof reactions === 'object' ? reactions : {};
  const out = {};
  for (const [k, v] of Object.entries(src)) {
    const ids = (Array.isArray(v) ? v : []).map(Number).filter(Number.isInteger);
    if (ids.length) out[k] = ids;
  }
  if (e === null || !Number.isInteger(uid)) return out;
  const ids = out[e] || [];
  out[e] = ids.includes(uid) ? ids.filter((i) => i !== uid) : [...ids, uid];
  if (!out[e].length) delete out[e];
  return out;
}

module.exports = {
  FLAGS,
  POINTS,
  pointsFor,
  updateStreak,
  leaderboardRank,
  evaluateBadgeAward,
  tierGateCheck,
  normalizeReaction,
  toggleReaction,
};
