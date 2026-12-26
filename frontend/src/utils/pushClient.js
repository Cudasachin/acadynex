/**
 * pushClient.js — guarded Web-Push client helpers.
 *
 * Every helper no-ops (never throws) when push is unsupported, unconfigured,
 * or the service worker is missing. API calls are injected (`post`) so this
 * stays decoupled from the frozen services/api.js. Pass
 * `post` as `(path, body) => api.post(path, body)` — paths below are relative
 * to the api baseURL (e.g. '/push/subscribe', NOT '/api/push/subscribe').
 *
 * Follow-up: ship frontend/public/sw.js with a push handler — until then
 * ensureServiceWorker() reports { ok: false, reason: 'no_sw' } and subscribe
 * short-circuits (see docs/mobile-readiness.md).
 */

export function isPushSupported() {
  try {
    return (
      typeof window !== 'undefined' &&
      'serviceWorker' in navigator &&
      'PushManager' in window &&
      'Notification' in window
    );
  } catch {
    return false;
  }
}

export function vapidKeyToUint8Array(base64) {
  try {
    if (!base64 || typeof base64 !== 'string') return null;
    const padding = '='.repeat((4 - (base64.length % 4)) % 4);
    const raw = window.atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
    return Uint8Array.from([...raw].map((c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

export async function ensureServiceWorker(swPath = '/sw.js') {
  try {
    if (!isPushSupported()) return { ok: false, reason: 'unsupported' };
    const existing = await navigator.serviceWorker.getRegistration();
    if (existing) return { ok: true, registration: existing, cached: true };
    const registration = await navigator.serviceWorker.register(swPath);
    return { ok: true, registration, cached: false };
  } catch {
    return { ok: false, reason: 'no_sw' };
  }
}

export async function subscribePush({ vapidPublicKey, post, swPath = '/sw.js', platform = 'web' } = {}) {
  try {
    if (!isPushSupported()) return { ok: false, reason: 'unsupported' };
    if (typeof post !== 'function') return { ok: false, reason: 'no_post' };
    const key = vapidKeyToUint8Array(vapidPublicKey);
    if (!key) return { ok: false, reason: 'no_vapid' };
    const sw = await ensureServiceWorker(swPath);
    if (!sw.ok) return sw;
    if (Notification.permission === 'denied') return { ok: false, reason: 'denied' };
    if (Notification.permission !== 'granted') {
      const perm = await Notification.requestPermission().catch(() => 'denied');
      if (perm !== 'granted') return { ok: false, reason: 'denied' };
    }
    const sub = await sw.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    const json = sub.toJSON();
    await post('/push/subscribe', { endpoint: json.endpoint, keys: json.keys, platform });
    return { ok: true, endpoint: json.endpoint };
  } catch {
    return { ok: false, reason: 'failed' };
  }
}

export async function unsubscribePush({ post } = {}) {
  try {
    if (!isPushSupported()) return { ok: false, reason: 'unsupported' };
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = await (reg ? reg.pushManager.getSubscription() : null);
    if (!sub) return { ok: true, removed: false };
    const endpoint = sub.endpoint;
    await sub.unsubscribe().catch(() => {});
    if (typeof post === 'function') {
      await post('/push/unsubscribe', { endpoint }).catch(() => {});
    }
    return { ok: true, removed: true };
  } catch {
    return { ok: false, reason: 'failed' };
  }
}
