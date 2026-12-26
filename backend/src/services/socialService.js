/**
 * socialService.js — EXPERIENCE / SOCIAL data layer (gamification +
 * community threads + memberships + live doubt sessions).
 *
 * Routes stay thin; all SQL lives here. Tenant scoping via scope.js
 * tenantIdOf; chat rows scope through their batch row. UTC everywhere.
 *
 * ── batch_students HOOKS (doc; wire from the enrollment writer, not here) ──
 * batch_students INSERT (status active)  → awardPoints(tid, student, POINTS.enrollment_welcome, 'enrollment_welcome')
 * batch_students → completed             → awardPoints(tid, student, POINTS.course_completed, 'course_completed')
 *                                          + recordStreak(tid, student, 'completion', todayUTC)
 * Hooks live here as vocabulary only: the enrollment writer owns its
 * transaction, so it calls these fns (best-effort, never blocking enroll).
 *
 * Doubt sessions persist auto_record for the recordings worker; when the
 * recordings service exposes a hook it is called best-effort (handoff below).
 */

'use strict';

const pool = require('../config/database');
const { tenantIdOf } = require('../middleware/scope');
const rules = require('./features/socialRules');

// Optional: audit + notifications, best-effort, never throw.
let _audit = null;
try { _audit = require('./auditLog').auditLog; } catch (_) { _audit = null; }
let _enqueue = null;
try { _enqueue = require('./notificationQueue').enqueueNotification; } catch (_) { _enqueue = null; }
// Optional: upload registry verification for attachments.
let _lookupFile = null;
try { _lookupFile = require('../utils/upload').lookupFile; } catch (_) { _lookupFile = null; }
// Optional: recordings worker handoff for auto_record sessions.
let _recordings = null;
try { _recordings = require('./recordingSyncService'); } catch (_) { _recordings = null; }

function coded(status, message) {
  return Object.assign(new Error(message), { status });
}

function logAudit(fields) {
  if (!_audit) return;
  Promise.resolve(_audit(fields)).catch((e) => console.warn('⚠️ [social] audit failed:', e.message));
}

function notify(fields) {
  if (!_enqueue) return;
  Promise.resolve(_enqueue(fields)).catch((e) => console.warn('⚠️ [social] notify failed:', e.message));
}

function todayUTC() {
  return new Date().toISOString().slice(0, 10);
}

// ── points ───────────────────────────────────────────────────────────────────

async function awardPoints(tenantId, userId, points, reason) {
  const uid = Number(userId);
  const pts = Number(points);
  if (!Number.isInteger(uid) || uid <= 0) throw coded(400, 'userId must be a valid user id');
  if (!Number.isInteger(pts)) throw coded(400, 'points must be an integer');
  const r = await pool.query(
    `INSERT INTO points_ledger (tenant_id, user_id, points, reason)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [Number(tenantId) || 1, uid, pts, reason ? String(reason).slice(0, 200) : null]
  );
  console.log(`🏆 [social] +${pts} pts → user ${uid} (${reason || 'no reason'})`);
  return r.rows[0];
}

async function getPointsTotal(tenantId, userId) {
  const r = await pool.query(
    'SELECT COALESCE(SUM(points), 0)::int AS total, COUNT(*)::int AS events FROM points_ledger WHERE tenant_id = $1 AND user_id = $2',
    [Number(tenantId) || 1, Number(userId)]
  );
  return r.rows[0];
}

async function getLeaderboard(tenantId, limit = 20) {
  const lim = Math.min(Math.max(Number(limit) || 20, 1), 100);
  const r = await pool.query(
    `SELECT l.user_id, u.name, COALESCE(SUM(l.points), 0)::int AS total
       FROM points_ledger l LEFT JOIN users u ON u.id = l.user_id
      WHERE l.tenant_id = $1 GROUP BY l.user_id, u.name
      ORDER BY total DESC, l.user_id ASC LIMIT $2`,
    [Number(tenantId) || 1, lim]
  );
  return r.rows;
}

// ── badges ───────────────────────────────────────────────────────────────────

async function listBadges(tenantId) {
  const r = await pool.query('SELECT * FROM badges WHERE tenant_id = $1 ORDER BY id ASC', [Number(tenantId) || 1]);
  return r.rows;
}

async function getUserBadges(userId) {
  const r = await pool.query(
    `SELECT b.*, ub.awarded_at FROM user_badges ub
      JOIN badges b ON b.id = ub.badge_id WHERE ub.user_id = $1 ORDER BY ub.awarded_at DESC`,
    [Number(userId)]
  );
  return r.rows;
}

/**
 * Evaluate one badge rule against `stats` and insert user_badges on success.
 * Returns the user_badges row, or null when not earned (idempotent re-check).
 */
async function awardBadgeIfEarned(tenantId, userId, badgeCode, stats) {
  const b = await pool.query(
    'SELECT * FROM badges WHERE tenant_id = $1 AND code = $2 LIMIT 1',
    [Number(tenantId) || 1, String(badgeCode || '').trim()]
  );
  if (!b.rows.length) throw coded(404, 'Badge not found');
  const badge = b.rows[0];
  if (!rules.evaluateBadgeAward(badge.rule, stats)) return null;
  const r = await pool.query(
    `INSERT INTO user_badges (user_id, badge_id) VALUES ($1, $2)
     ON CONFLICT (user_id, badge_id) DO NOTHING RETURNING *`,
    [Number(userId), badge.id]
  );
  if (r.rows.length) {
    logAudit({ tenantId: Number(tenantId) || 1, actorId: Number(userId), action: 'social.badge.award', entity: 'user_badge', entityId: r.rows[0].id, meta: { code: badge.code } });
    console.log(`🎖️ [social] badge ${badge.code} → user ${userId}`);
  }
  return r.rows[0] || null;
}

// ── streaks ──────────────────────────────────────────────────────────────────

async function recordStreak(tenantId, userId, kind, dayStr) {
  const k = String(kind || '').trim().slice(0, 60);
  if (!k) throw coded(400, 'kind is required');
  const today = dayStr || todayUTC();
  const cur = await pool.query('SELECT count, last_at FROM streaks WHERE user_id = $1 AND kind = $2 LIMIT 1', [Number(userId), k]);
  const prev = cur.rows[0]
    ? { count: Number(cur.rows[0].count), last_at: cur.rows[0].last_at ? String(cur.rows[0].last_at).slice(0, 10) : null }
    : { count: 0, last_at: null };
  const next = rules.updateStreak(prev, today);
  const r = await pool.query(
    `INSERT INTO streaks (user_id, tenant_id, kind, count, last_at) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, kind) DO UPDATE SET count = $4, last_at = $5, tenant_id = $2 RETURNING *`,
    [Number(userId), Number(tenantId) || 1, k, next.count, next.last_at]
  );
  if (next.count > prev.count) {
    await awardPoints(tenantId, userId, rules.pointsFor('streak_day'), `streak_day:${k}`).catch((e) => console.warn('⚠️ [social] streak points failed:', e.message));
  }
  console.log(`🔥 [social] streak ${k} user ${userId} → ${next.count}`);
  return r.rows[0];
}

async function getStreaks(userId) {
  const r = await pool.query('SELECT kind, count, last_at FROM streaks WHERE user_id = $1 ORDER BY kind ASC', [Number(userId)]);
  return r.rows;
}

// ── community threads (EXTENDS batch_chat_messages) ──────────────────────────

async function batchTenantId(batchId) {
  const r = await pool.query('SELECT tenant_id FROM batches WHERE id = $1', [Number(batchId)]);
  return r.rows.length ? Number(r.rows[0].tenant_id) || 1 : null;
}

async function listMessages(batchId, { threadId = null, limit = 50 } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 150);
  const params = [Number(batchId)];
  let where = 'm.batch_id = $1 AND COALESCE(m.is_deleted, false) = false';
  if (threadId !== null && threadId !== undefined && threadId !== '') {
    params.push(Number(threadId));
    where += ` AND m.thread_id = $${params.length}`;
  }
  params.push(lim);
  const r = await pool.query(
    `SELECT m.*, u.name AS author_name FROM batch_chat_messages m
      LEFT JOIN users u ON u.id = m.user_id
     WHERE ${where} ORDER BY m.id DESC LIMIT $${params.length}`,
    params
  );
  return r.rows.reverse();
}

/** Root messages (thread_id NULL) with reply counts = thread list. */
async function listThreads(batchId, limit = 30) {
  const lim = Math.min(Math.max(Number(limit) || 30, 1), 100);
  const r = await pool.query(
    `SELECT m.*, u.name AS author_name,
            (SELECT COUNT(*)::int FROM batch_chat_messages c
              WHERE c.thread_id = m.id AND COALESCE(c.is_deleted, false) = false) AS reply_count
       FROM batch_chat_messages m LEFT JOIN users u ON u.id = m.user_id
      WHERE m.batch_id = $1 AND m.thread_id IS NULL AND COALESCE(m.is_deleted, false) = false
      ORDER BY m.id DESC LIMIT $2`,
    [Number(batchId), lim]
  );
  return r.rows;
}

async function getThread(threadId) {
  const root = await pool.query(
    `SELECT m.*, u.name AS author_name FROM batch_chat_messages m
      LEFT JOIN users u ON u.id = m.user_id WHERE m.id = $1 LIMIT 1`,
    [Number(threadId)]
  );
  if (!root.rows.length) return null;
  const replies = await listMessages(root.rows[0].batch_id, { threadId: root.rows[0].id, limit: 150 });
  return { root: root.rows[0], replies };
}

async function postMessage({ tenantId, batchId, userId, message, threadId = null }) {
  const text = String(message || '').trim();
  if (!text) throw coded(400, 'message is required');
  if (text.length > 4000) throw coded(400, 'message is too long (max 4000 chars)');
  let tid = null;
  if (threadId !== null && threadId !== undefined && threadId !== '') {
    const t = await pool.query('SELECT id, batch_id FROM batch_chat_messages WHERE id = $1 LIMIT 1', [Number(threadId)]);
    if (!t.rows.length || Number(t.rows[0].batch_id) !== Number(batchId)) throw coded(400, 'thread_id must be a message in this batch');
    tid = Number(threadId);
  }
  const r = await pool.query(
    `INSERT INTO batch_chat_messages (batch_id, user_id, message, tenant_id, thread_id)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [Number(batchId), Number(userId), text.slice(0, 4000), Number(tenantId) || 1, tid]
  );
  console.log(`💬 [social] chat #${r.rows[0].id} batch ${batchId}${tid ? ` (thread ${tid})` : ''}`);
  return r.rows[0];
}

async function toggleMessageReaction(messageId, userId, emoji) {
  const e = rules.normalizeReaction(emoji);
  if (e === null) throw coded(400, 'emoji must be 1..16 characters');
  const cur = await pool.query('SELECT id, reactions FROM batch_chat_messages WHERE id = $1 LIMIT 1', [Number(messageId)]);
  if (!cur.rows.length) throw coded(404, 'Message not found');
  const next = rules.toggleReaction(cur.rows[0].reactions, userId, e);
  const r = await pool.query('UPDATE batch_chat_messages SET reactions = $1 WHERE id = $2 RETURNING *', [JSON.stringify(next), Number(messageId)]);
  console.log(`👍 [social] reaction ${e} toggled on chat #${messageId} by ${userId}`);
  return r.rows[0];
}

/** Attach already-uploaded files; each stored_name is verified against the upload registry (best-effort). */
async function attachToMessage(messageId, storedNames, user) {
  const names = (Array.isArray(storedNames) ? storedNames : [])
    .map((n) => String(n || '').trim()).filter(Boolean).slice(0, 5);
  if (!names.length) throw coded(400, 'stored_names[] is required (max 5)');
  const cur = await pool.query('SELECT id, attachments FROM batch_chat_messages WHERE id = $1 LIMIT 1', [Number(messageId)]);
  if (!cur.rows.length) throw coded(404, 'Message not found');
  const existing = Array.isArray(cur.rows[0].attachments) ? cur.rows[0].attachments : [];
  const added = [];
  for (const name of names) {
    let verified = false;
    try {
      if (_lookupFile) {
        const row = await _lookupFile(name);
        verified = !!row && (Number(row.tenant_id) || 1) === tenantIdOf(user);
        if (row && !verified) throw coded(403, `File ${name} belongs to another tenant`);
      }
    } catch (err) {
      if (err && err.status) throw err;
      console.warn('⚠️ [social] registry verify failed, storing unverified:', err.message);
    }
    added.push({ name, verified });
  }
  const next = [...existing, ...added].slice(-20);
  const r = await pool.query('UPDATE batch_chat_messages SET attachments = $1 WHERE id = $2 RETURNING *', [JSON.stringify(next), Number(messageId)]);
  console.log(`📎 [social] ${added.length} attachment(s) on chat #${messageId}`);
  return r.rows[0];
}

// ── memberships ──────────────────────────────────────────────────────────────

async function listTiers(tenantId) {
  const r = await pool.query('SELECT * FROM membership_tiers WHERE tenant_id = $1 ORDER BY rank ASC, id ASC', [Number(tenantId) || 1]);
  return r.rows;
}

async function getMemberTier(tenantId, userId) {
  const r = await pool.query(
    `SELECT mt.*, t.name AS tier_name, t.rank AS tier_rank, t.perks
       FROM member_tiers mt JOIN membership_tiers t ON t.id = mt.tier_id
      WHERE mt.tenant_id = $1 AND mt.user_id = $2 LIMIT 1`,
    [Number(tenantId) || 1, Number(userId)]
  );
  return r.rows[0] || null;
}

async function setMemberTier(tenantId, userId, tierId) {
  const t = await pool.query('SELECT * FROM membership_tiers WHERE id = $1 AND tenant_id = $2 LIMIT 1', [Number(tierId), Number(tenantId) || 1]);
  if (!t.rows.length) throw coded(404, 'Tier not found');
  const r = await pool.query(
    `INSERT INTO member_tiers (tenant_id, user_id, tier_id) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, user_id) DO UPDATE SET tier_id = $3 RETURNING *`,
    [Number(tenantId) || 1, Number(userId), t.rows[0].id]
  );
  logAudit({ tenantId: Number(tenantId) || 1, actorId: Number(userId), action: 'social.tier.set', entity: 'member_tier', entityId: r.rows[0].id, meta: { tier_id: t.rows[0].id } });
  console.log(`🎫 [social] user ${userId} → tier ${t.rows[0].name}`);
  return { ...r.rows[0], tier_name: t.rows[0].name, tier_rank: t.rows[0].rank, perks: t.rows[0].perks };
}

// ── doubt sessions ───────────────────────────────────────────────────────────

async function scheduleDoubtSession({ tenantId, batchId, teacherId, topic, startsAt, autoRecord = true }) {
  const starts = startsAt ? new Date(startsAt) : null;
  if (startsAt && Number.isNaN(starts.getTime())) throw coded(400, 'starts_at must be a valid datetime');
  const r = await pool.query(
    `INSERT INTO doubt_sessions (tenant_id, batch_id, teacher_id, topic, starts_at, auto_record)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [
      Number(tenantId) || 1,
      batchId ? Number(batchId) : null,
      teacherId ? Number(teacherId) : null,
      topic ? String(topic).slice(0, 500) : null,
      starts,
      autoRecord !== false,
    ]
  );
  const session = r.rows[0];
  logAudit({ tenantId: session.tenant_id, actorId: teacherId ? Number(teacherId) : null, action: 'social.doubt_session.schedule', entity: 'doubt_session', entityId: session.id, meta: { auto_record: session.auto_record } });
  if (session.auto_record) handoffAutoRecord(session);
  console.log(`❓ [social] doubt session #${session.id} scheduled (auto_record=${session.auto_record})`);
  return session;
}

/** Best-effort handoff: the auto_record flag persists regardless; the recordings worker owns capture. */
function handoffAutoRecord(session) {
  try {
    if (_recordings && typeof _recordings.requestDoubtAutoRecord === 'function') {
      Promise.resolve(_recordings.requestDoubtAutoRecord(session))
        .catch((e) => console.warn('⚠️ [social] auto-record handoff failed:', e.message));
    } else {
      console.log(`🎥 [social] session #${session.id} auto_record=true persisted for recordings worker`);
    }
  } catch (err) {
    console.warn('⚠️ [social] auto-record handoff failed:', err.message);
  }
  notify({
    tenantId: session.tenant_id, channel: 'inapp', to: `batch:${session.batch_id}`,
    template: 'doubt_session_scheduled', variables: { session_id: session.id, topic: session.topic },
  });
}

async function listDoubtSessions(tenantId, { batchId = null } = {}) {
  const params = [Number(tenantId) || 1];
  let where = 'd.tenant_id = $1';
  if (batchId) {
    params.push(Number(batchId));
    where += ` AND d.batch_id = $${params.length}`;
  }
  const r = await pool.query(
    `SELECT d.*, u.name AS teacher_name FROM doubt_sessions d
      LEFT JOIN users u ON u.id = d.teacher_id
     WHERE ${where} ORDER BY d.starts_at DESC NULLS LAST, d.id DESC LIMIT 100`,
    params
  );
  return r.rows;
}

async function getDoubtSession(tenantId, id) {
  const r = await pool.query('SELECT * FROM doubt_sessions WHERE id = $1 AND tenant_id = $2 LIMIT 1', [Number(id), Number(tenantId) || 1]);
  return r.rows[0] || null;
}

function isSafeRecordingUrl(url) {
  if (!url || typeof url !== 'string') return false;
  if (/^\/(uploads|class-recordings)\//.test(url)) return true;
  try {
    const u = new URL(url);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

async function setDoubtRecording(id, recordingUrl, tenantId = null) {
  const url = String(recordingUrl || '').trim();
  if (!url || url.length > 2000) throw coded(400, 'recording_url is required');
  if (!isSafeRecordingUrl(url)) {
    throw coded(400, 'recording_url must be a valid http(s) URL or uploaded recording path');
  }
  const params = [url.slice(0, 2000), Number(id)];
  let where = 'id = $2';
  if (tenantId != null) {
    params.push(Number(tenantId) || 1);
    where += ` AND tenant_id = $${params.length}`;
  }
  const r = await pool.query(`UPDATE doubt_sessions SET recording_url = $1 WHERE ${where} RETURNING *`, params);
  if (!r.rows.length) throw coded(404, 'Session not found');
  console.log(`🎬 [social] recording set on doubt session #${id}`);
  return r.rows[0];
}

module.exports = {
  awardPoints,
  getPointsTotal,
  getLeaderboard,
  listBadges,
  getUserBadges,
  awardBadgeIfEarned,
  recordStreak,
  getStreaks,
  batchTenantId,
  listMessages,
  listThreads,
  getThread,
  postMessage,
  toggleMessageReaction,
  attachToMessage,
  listTiers,
  getMemberTier,
  setMemberTier,
  scheduleDoubtSession,
  listDoubtSessions,
  getDoubtSession,
  setDoubtRecording,
};
