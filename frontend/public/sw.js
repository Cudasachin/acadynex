/*
 * Acadynex offline shell.
 *
 * Deliberately narrow: private API responses, uploads, recordings and socket
 * traffic are never cached, so two users of one tablet cannot see each other's
 * data from a stale cache. Static, content-hashed assets are cached
 * runtime-first; navigation is network-first with an offline fallback.
 */
// Bumped for the Acadynex identity restore so a client that cached the old
// shell (and its fonts) drops it on activate instead of mixing eras.
const CACHE = 'acadynex-shell-v4';
const PRECACHE = ['/offline.html', '/manifest.webmanifest', '/favicon.svg'];
const STATIC_PATH = /^\/(assets|brand|fonts|images|icons)\//;
const STATIC_EXT = /\.(?:css|js|mjs|woff2?|ttf|otf|svg|png|jpe?g|gif|webp|ico)$/i;
const PRIVATE_PATH = /^\/(api|socket\.io|uploads|class-recordings)\//;

self.addEventListener('install', (event) => {
  // Take over immediately: a waiting worker would leave existing tabs on the
  // previous cache until every page was closed, which can be days for staff.
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.addAll(PRECACHE)).catch(() => {})
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (PRIVATE_PATH.test(url.pathname)) return;

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(() => caches.match('/offline.html'))
    );
    return;
  }

  if (!STATIC_PATH.test(url.pathname) && !STATIC_EXT.test(url.pathname)) return;

  event.respondWith(
    caches.match(request).then((hit) => {
      if (hit) return hit;
      return fetch(request).then((response) => {
        if (response && response.ok) {
          const contentType = (response.headers.get('content-type') || '').toLowerCase();
          if (!contentType.includes('text/html')) {
            const copy = response.clone();
            caches.open(CACHE).then((cache) => cache.put(request, copy)).catch(() => {});
          }
        }
        return response;
      });
    })
  );
});

// ── Web-push display ─────────────────────────────────────────────────────────
// Payload shape (pushService.buildPushPayload): { title, body, url, tag }.
self.addEventListener('push', (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { body: event.data ? event.data.text() : '' };
  }
  const title = data.title || 'Acadynex';
  const options = {
    body: data.body || '',
    tag: data.tag || undefined,
    data: { url: data.url || '/dashboard' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/dashboard';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((windows) => {
      for (const w of windows) {
        if (w.url.includes(url) && 'focus' in w) return w.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow(url);
      return undefined;
    })
  );
});

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    Promise.resolve().then(async () => {
      const reg = self.registration;
      if (!reg?.pushManager) return;
      const appServerKey = event.oldSubscription?.options?.applicationServerKey;
      if (!appServerKey) return;
      try {
        const sub = await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: appServerKey,
        });
        const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
        for (const client of clients) {
          client.postMessage({ type: 'PUSH_SUBSCRIPTION_CHANGED', subscription: sub.toJSON() });
        }
      } catch { /* user can re-enable from Settings */ }
    })
  );
});
