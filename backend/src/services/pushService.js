/**
 * pushService.js — WEB-PUSH subscription store + fan-out (flag: mobile.push).
 *
 * fanOut() delivers through the in-app channel AND encrypted VAPID web-push
 * (web-push dep) to every stored subscription, pruning 404/410 endpoints.
 * Without VAPID keys it degrades to in-app only (never 500s).
 *
 * Env (read at call time so tests stay pure):
 *   VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT
 *
 * Pure (NO DB — covered by backend/tests/push.test.cjs):
 *   validateSubscription, buildPushPayload, vapidConfigured, vapidPublicKey
 */

'use strict';

const net = require('net');
const pool = require('../config/database');
const { notify } = require('./notificationService');

const FLAG = 'mobile.push';
const PLATFORMS = ['web', 'android', 'ios'];

let _audit = null;
try { _audit = require('./auditLog').auditLog; } catch (_) { _audit = null; }

function audit(entry) {
  if (!_audit) return Promise.resolve(null);
  return _audit(entry).catch(() => null);
}

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

let webpush = null;
try { webpush = require('web-push'); } catch (_) { webpush = null; }

function vapidSender() {
  if (!webpush || !vapidConfigured()) return null;
  try {
    webpush.setVapidDetails(
      process.env.VAPID_SUBJECT || 'mailto:admin@acadynex.com',
      process.env.VAPID_PUBLIC_KEY,
      process.env.VAPID_PRIVATE_KEY
    );
    return webpush;
  } catch (err) {
    console.warn('⚠️ [push] bad VAPID keys, web-push disabled:', err.message);
    return null;
  }
}

/* ---------------- pure: validation + payload shape (NO DB) ---------------- */

// A push endpoint must be a PUBLIC push-service host. Loopback, private,
// link-local (incl. the cloud metadata IP) and multicast ranges are refused so a
// subscription can never turn fanOut into an SSRF probe of the internal network.
function isBlockedPushHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h === 'localhost.localdomain') return true;
  const version = net.isIP(h);
  if (version === 4) {
    const [a, b] = h.split('.').map(Number);
    if (a === 0 || a === 127) return true;                    // "this host" / loopback
    if (a === 10) return true;                                 // private
    if (a === 172 && b >= 16 && b <= 31) return true;          // private
    if (a === 192 && b === 168) return true;                   // private
    if (a === 169 && b === 254) return true;                   // link-local / metadata
    if (a >= 224) return true;                                 // multicast / reserved
    return false;
  }
  if (version === 6) {
    if (h === '::1' || h === '::') return true;                // loopback / unspecified
    if (h.startsWith('fe80')) return true;                     // link-local
    if (h.startsWith('fc') || h.startsWith('fd')) return true; // unique-local
    const mapped = h.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);   // IPv4-mapped
    if (mapped) return isBlockedPushHost(mapped[1]);
    return false;
  }
  return false;
}

function validateSubscription(sub) {
  if (!sub || typeof sub !== 'object') return { ok: false, error: 'Subscription is required' };
  const { endpoint, keys } = sub;
  let platform = sub.platform === undefined || sub.platform === null ? 'web' : String(sub.platform);

  if (!endpoint || typeof endpoint !== 'string') return { ok: false, error: 'endpoint is required' };
  let url;
  try { url = new URL(endpoint); } catch (_) { return { ok: false, error: 'endpoint must be a valid URL' }; }
  // Web-push endpoints are the browser's public push service (FCM, Mozilla, …),
  // always https. The old http-localhost exception let a subscriber point fanOut
  // at the server's own loopback / internal network (SSRF).
  if (url.protocol !== 'https:') {
    return { ok: false, error: 'endpoint must be https' };
  }
  if (isBlockedPushHost(url.hostname)) {
    return { ok: false, error: 'endpoint must be a public push service URL' };
  }
  if (!keys || typeof keys !== 'object') return { ok: false, error: 'keys.p256dh and keys.auth are required' };
  if (!keys.p256dh || typeof keys.p256dh !== 'string') return { ok: false, error: 'keys.p256dh is required' };
  if (!keys.auth || typeof keys.auth !== 'string') return { ok: false, error: 'keys.auth is required' };
  if (!PLATFORMS.includes(platform)) return { ok: false, error: `platform must be one of ${PLATFORMS.join(', ')}` };

  return {
    ok: true,
    subscription: { endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth }, platform },
  };
}

function buildPushPayload({ title, message, url = null, tag = null } = {}) {
  const t = typeof title === 'string' ? title.trim() : '';
  const m = typeof message === 'string' ? message.trim() : '';
  if (!t) return { ok: false, error: 'title is required' };
  if (!m) return { ok: false, error: 'message is required' };
  if (t.length > 120) return { ok: false, error: 'title must be ≤ 120 chars' };
  if (m.length > 500) return { ok: false, error: 'message must be ≤ 500 chars' };
  if (url !== null && url !== undefined && (typeof url !== 'string' || !url.startsWith('/'))) {
    return { ok: false, error: 'url must be a same-origin path starting with /' };
  }
  if (tag !== null && tag !== undefined && (typeof tag !== 'string' || tag.length > 64)) {
    return { ok: false, error: 'tag must be a string ≤ 64 chars' };
  }
  return { ok: true, payload: { title: t, body: m, url: url || null, tag: tag || null } };
}

function vapidConfigured() {
  return Boolean(process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY);
}

function vapidPublicKey() {
  return process.env.VAPID_PUBLIC_KEY || null;
}

/* ---------------- DB: subscription store ---------------- */

async function saveSubscription({ tenantId, userId, endpoint, keys, platform }) {
  const v = validateSubscription({ endpoint, keys, platform });
  if (!v.ok) throw httpError(400, v.error);
  try {
    const r = await pool.query(
      `INSERT INTO push_subscriptions (tenant_id, user_id, endpoint, keys, platform)
       VALUES ($1, $2, $3, $4::jsonb, $5)
       ON CONFLICT (user_id, endpoint) DO UPDATE SET keys = $4::jsonb, platform = $5
       RETURNING id, platform, created_at`,
      [Number(tenantId) || 1, Number(userId), v.subscription.endpoint,
        JSON.stringify(v.subscription.keys), v.subscription.platform]
    );
    console.log(`📲 [push] subscription saved for user ${userId} (${v.subscription.platform})`);
    await audit({ tenantId: Number(tenantId) || 1, actorId: Number(userId), action: 'push.subscribe', entity: 'push_subscriptions', entityId: r.rows[0].id, meta: { platform: v.subscription.platform } });
    return { id: r.rows[0].id, platform: r.rows[0].platform, created_at: r.rows[0].created_at };
  } catch (err) {
    if (err.status) throw err;
    console.error('❌ [push] saveSubscription failed:', err.message);
    throw httpError(500, 'Failed to save push subscription');
  }
}

async function removeSubscription({ tenantId, userId, endpoint }) {
  if (!endpoint) throw httpError(400, 'endpoint is required');
  try {
    const r = await pool.query(
      'DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2 AND tenant_id = $3',
      [Number(userId), endpoint, Number(tenantId) || 1]
    );
    console.log(`📲 [push] subscription removed for user ${userId} (${r.rowCount} row(s))`);
    await audit({ tenantId: Number(tenantId) || 1, actorId: Number(userId), action: 'push.unsubscribe', entity: 'push_subscriptions', entityId: null, meta: { removed: r.rowCount } });
    return { removed: r.rowCount };
  } catch (err) {
    if (err.status) throw err;
    console.error('❌ [push] removeSubscription failed:', err.message);
    throw httpError(500, 'Failed to remove push subscription');
  }
}

async function listMine({ tenantId, userId }) {
  try {
    const r = await pool.query(
      'SELECT id, endpoint, platform, created_at FROM push_subscriptions WHERE user_id = $1 AND tenant_id = $2 ORDER BY id',
      [Number(userId), Number(tenantId) || 1]
    );
    return r.rows;
  } catch (err) {
    console.error('❌ [push] listMine failed:', err.message);
    throw httpError(500, 'Failed to load push subscriptions');
  }
}

/* ---------------- fan-out (in-app + encrypted VAPID web-push) ---------------- */

async function fanOut({ tenantId, userId, title, message, url = null, tag = null, actorId = null }) {
  const v = buildPushPayload({ title, message, url, tag });
  if (!v.ok) throw httpError(400, v.error);
  const tid = Number(tenantId) || 1;
  const uid = Number(userId);
  if (!uid) throw httpError(400, 'user_id is required');

  let subs = [];
  try {
    const r = await pool.query(
      'SELECT id, endpoint, keys FROM push_subscriptions WHERE user_id = $1 AND tenant_id = $2',
      [uid, tid]
    );
    subs = r.rows;
  } catch (err) {
    console.error('❌ [push] fanOut subscriptions failed:', err.message);
  }

  const inApp = await notify({ userId: uid, title: v.payload.title, message: v.payload.body, type: 'info', referenceType: 'push_fanout', tenantId: tid });

  const sender = vapidSender();
  let sent = 0, failed = 0, pruned = 0;
  if (sender) {
    const body = JSON.stringify(v.payload);
    for (const s of subs) {
      try {
        await sender.sendNotification({ endpoint: s.endpoint, keys: s.keys }, body);
        sent += 1;
      } catch (err) {
        failed += 1;
        if (err && (err.statusCode === 404 || err.statusCode === 410)) {
          try {
            await pool.query('DELETE FROM push_subscriptions WHERE id = $1', [s.id]);
            pruned += 1;
          } catch (_) { /* keep going */ }
        } else {
          console.warn(`⚠️ [push] send failed (${err && err.statusCode}):`, err && err.message);
        }
      }
    }
  }

  const inAppOk = Boolean(inApp && (inApp.inApp || inApp.ok));
  console.log(`📲 [push] fanout → user ${uid} (tenant ${tid}): inapp=${inAppOk} webpush sent=${sent} failed=${failed} pruned=${pruned}`);
  await audit({ tenantId: tid, actorId: actorId || uid, action: 'push.fanout', entity: 'push_subscriptions', entityId: null, meta: { user_id: uid, subscriptions: subs.length, sent, pruned } });

  return {
    ok: true,
    payload: v.payload,
    subscriptions: subs.length,
    in_app: inAppOk,
    webpush: sender ? { sent, failed, pruned } : { skipped: 'vapid-unset-or-dep-missing' },
    delivery: sender ? 'inapp+webpush' : 'inapp-only',
  };
}

/**
 * Dispatch web-push notifications directly to stored subscriptions without
 * creating duplicate in-app notification rows (called from utils/notifications.js).
 */
async function sendWebPushOnly({ tenantId = null, userIds = [], title, message, url = null, tag = null }) {
  const sender = vapidSender();
  if (!sender) return { sent: 0, failed: 0, pruned: 0, skipped: 'vapid-unset' };
  const ids = (Array.isArray(userIds) ? userIds : [userIds])
    .map((x) => Number(x))
    .filter((x) => Number.isInteger(x) && x > 0);
  if (ids.length === 0) return { sent: 0, failed: 0, pruned: 0 };

  const v = buildPushPayload({ title, message, url, tag });
  if (!v.ok) return { sent: 0, failed: 0, pruned: 0 };

  const tid = Number(tenantId) || null;
  let subs = [];
  try {
    const r = tid
      ? await pool.query(
          'SELECT id, endpoint, keys FROM push_subscriptions WHERE user_id = ANY($1::int[]) AND tenant_id = $2',
          [ids, tid]
        )
      : await pool.query(
          'SELECT id, endpoint, keys FROM push_subscriptions WHERE user_id = ANY($1::int[])',
          [ids]
        );
    subs = r.rows;
  } catch (err) {
    console.warn('[push] sendWebPushOnly query skipped:', err.message);
    return { sent: 0, failed: 0, pruned: 0 };
  }

  if (subs.length === 0) return { sent: 0, failed: 0, pruned: 0 };

  const body = JSON.stringify(v.payload);
  let sent = 0, failed = 0, pruned = 0;
  const expiredIds = [];
  for (const s of subs) {
    try {
      await sender.sendNotification({ endpoint: s.endpoint, keys: s.keys }, body);
      sent += 1;
    } catch (err) {
      failed += 1;
      if (err && (err.statusCode === 404 || err.statusCode === 410)) {
        expiredIds.push(s.id);
      }
    }
  }
  if (expiredIds.length > 0) {
    pruned = expiredIds.length;
    await pool.query('DELETE FROM push_subscriptions WHERE id = ANY($1::int[])', [expiredIds]).catch(() => {});
  }
  return { sent, failed, pruned };
}

module.exports = {
  FLAG,
  PLATFORMS,
  validateSubscription,
  buildPushPayload,
  vapidConfigured,
  vapidPublicKey,
  saveSubscription,
  removeSubscription,
  listMine,
  fanOut,
  sendWebPushOnly,
};
