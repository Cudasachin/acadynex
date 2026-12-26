/**
 * fileUrl.js — signed, short-lived URLs for protected files.
 *
 * WHAT CHANGED AND WHY IT MATTERS
 * ---------------------------------------------------------------------------
 * This file used to append the user's 7-day JWT to every /uploads and
 * /class-recordings URL (`?token=…`), because `<img>`, `<video>` and
 * `<a download>` cannot send an Authorization header. That one line put a
 * full-account credential into nginx access logs, browser history, Referer
 * headers and every WhatsApp support deep link the UI opens. It is replaced by a
 * per-path HMAC signature minted by `GET /api/files/sign`: minutes-long, scoped
 * to exactly one file, and carrying no API capability at all.
 *
 * THE ONE COMPROMISE, STATED EXPLICITLY
 * ---------------------------------------------------------------------------
 * A signature costs one round-trip, so a brand-new path has no URL on the very
 * first synchronous call. `fileUrl()` therefore returns `''` on a cold miss,
 * starts the request in the background, and notifies subscribers when the URL
 * lands. Nothing is ever fetched without a signature. Render-time callers must
 * therefore either subscribe or warm the cache first:
 *
 *   <img src={fileUrl(m.media_url)} />                 // cold paint shows nothing
 *   const url = useFileUrl(m.media_url)                // re-renders on arrival
 *   await preloadFileUrls(items.map(i => i.file_url))  // warm a whole list
 *   window.open(await signedFileUrl(path))             // click handlers
 *
 * `fileUrl()` keeps its old name, arity and synchronous return type, so no
 * existing call site has to change to stop the token leak.
 *
 * LIST SAFETY
 * ---------------------------------------------------------------------------
 * Cold misses are micro-batched: paths requested inside one frame are flushed as
 * a single `/api/files/sign?path=a,b,c` call, chunked at the server's
 * max-paths-per-request, and in-flight paths are deduped. A 300-message chat
 * window therefore issues ~6 requests instead of 300, and after that nothing at
 * all per re-render because results are cached until ~60s before expiry.
 */

import { useCallback, useEffect, useState } from 'react';

const API_BASE = () => (import.meta.env.VITE_API_URL || '/api').replace(/\/+$/, '');
const ORIGIN_BASE = () => API_BASE().replace(/\/api$/, '');

/** Paths that require a signature. Mirrors STORAGE_ROOTS in backend signedUrl.js. */
const SIGNED_ROOTS = ['/uploads/', '/class-recordings/'];
/** Re-sign this long before the signature actually dies. */
const REFRESH_MARGIN_MS = 60_000;
/** How long a cold list of misses waits before being sent as one batch. */
const BATCH_WINDOW_MS = 40;
/** Keep each batch under the server's MAX_BATCH_PATHS. */
const BATCH_MAX_PATHS = 50;
/** Bound the cache so a long-lived chat session cannot grow it without limit. */
const CACHE_MAX_ENTRIES = 400;
/** A failed path is not retried for this long (stops a render loop hammering). */
const FAILURE_COOLDOWN_MS = 30_000;

/** path -> { url, expiresAt, exp } */
const cache = new Map();
/** path -> Promise<string> — one signing request per path, shared by all callers */
const inflight = new Map();
/** path -> resolve function for the promise above */
const resolvers = new Map();
/** path -> timestamp of the last failure */
const failures = new Map();
/** paths waiting for the next batch flush */
let pendingQueue = new Set();
let flushTimer = null;
/** circuit breaker: consecutive failed batches */
let consecutiveFailures = 0;

const listeners = new Set();

function needsSignature(path) {
  return typeof path === 'string' && SIGNED_ROOTS.some((root) => path.startsWith(root));
}

function notify() {
  for (const listener of [...listeners]) {
    try {
      listener();
    } catch {
      /* one bad subscriber must not stop the others */
    }
  }
}

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Cached absolute URL without triggering any work. '' when unknown/expired. */
export function peekFileUrl(path) {
  if (!path) return '';
  const entry = cache.get(path);
  return entry && Date.now() < entry.exp * 1000 ? entry.url : '';
}

function remember(path, url, expiresAt) {
  const exp = expiresAt ? Math.floor(new Date(expiresAt).getTime() / 1000) : Math.floor(Date.now() / 1000) + 300;
  cache.set(path, { url, expiresAt, exp });
  prune();
}

function prune() {
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (entry.exp * 1000 <= now) cache.delete(key);
  }
  for (const [key, at] of failures) {
    if (now - at > FAILURE_COOLDOWN_MS) failures.delete(key);
  }
  if (cache.size <= CACHE_MAX_ENTRIES) return;
  // Drop the soonest-to-expire entries first: they are the least useful.
  const byExpiry = [...cache.entries()].sort((a, b) => a[1].exp - b[1].exp);
  for (const [key] of byExpiry.slice(0, cache.size - CACHE_MAX_ENTRIES)) cache.delete(key);
}

function queueFlush() {
  if (flushTimer !== null) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushPending();
  }, BATCH_WINDOW_MS);
}

function settle(path) {
  const resolve = resolvers.get(path);
  resolvers.delete(path);
  inflight.delete(path);
  if (resolve) resolve(peekFileUrl(path));
}

async function requestSign(paths) {
  const token = typeof localStorage !== 'undefined' ? localStorage.getItem('token') : null;
  const url = `${API_BASE()}/files/sign?path=${encodeURIComponent(paths.join(','))}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: controller.signal,
      credentials: 'omit',
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => ({}));
      throw Object.assign(new Error(`sign responded ${response.status}`), {
        status: response.status,
        code: detail?.code,
      });
    }
    consecutiveFailures = 0;
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

async function flushPending() {
  const batch = [...pendingQueue];
  pendingQueue = new Set();
  if (batch.length === 0) return;

  for (let i = 0; i < batch.length; i += BATCH_MAX_PATHS) {
    const chunk = batch.slice(i, i + BATCH_MAX_PATHS);
    let data = null;
    let fatalError = null;
    try {
      data = await requestSign(chunk);
    } catch (error) {
      fatalError = error;
      consecutiveFailures++;
      console.error('[fileUrl] signing request failed:', error?.message || error);
    }

    if (data) {
      if (chunk.length === 1) {
        const asked = chunk[0];
        if (data.url) remember(asked, `${ORIGIN_BASE()}${data.url}`, data.expiresAt);
        if (data.path && data.path !== asked && data.url) {
          remember(data.path, `${ORIGIN_BASE()}${data.url}`, data.expiresAt);
        }
        if (data.error) {
          failures.set(asked, Date.now());
          console.warn(`[fileUrl] ${asked} cannot be opened: ${data.error}`);
        }
      } else if (Array.isArray(data.urls)) {
        // The server answers in request order, so index-matching is exact.
        chunk.forEach((asked, index) => {
          const item = data.urls[index] || {};
          if (item.url) {
            remember(asked, `${ORIGIN_BASE()}${item.url}`, item.expiresAt);
            if (item.path && item.path !== asked) {
              remember(item.path, `${ORIGIN_BASE()}${item.url}`, item.expiresAt);
            }
          } else {
            failures.set(asked, Date.now());
            if (item.error) console.warn(`[fileUrl] ${asked}: ${item.error}`);
          }
        });
      }
    } else if (fatalError?.code === 'URL_SIGNING_SECRET_MISSING') {
      // Misconfiguration, not a transient fault: every path in this chunk would
      // fail the same way, so mark them and let the operator see one log line.
      chunk.forEach((asked) => failures.set(asked, Date.now()));
      console.error('[fileUrl] URL_SIGNING_SECRET is not configured on this server — files cannot be opened.');
    } else {
      chunk.forEach((asked) => failures.set(asked, Date.now()));
    }

    chunk.forEach(settle);
  }
  notify();
}

/** Signing is unavailable while the last 3 batches all failed. */
function signingBlocked() {
  return consecutiveFailures >= 3;
}

/** Start (or join) the signing request for one path. Resolves with the URL. */
function ensureSigned(path) {
  const hit = peekFileUrl(path);
  if (hit) return Promise.resolve(hit);
  if (inflight.has(path)) return inflight.get(path);
  if (signingBlocked()) return Promise.resolve('');
  if (Date.now() - (failures.get(path) || 0) < FAILURE_COOLDOWN_MS) return Promise.resolve('');

  const promise = new Promise((resolve) => resolvers.set(path, resolve));
  inflight.set(path, promise);
  pendingQueue.add(path);
  queueFlush();
  return promise;
}

/**
 * Build a URL for a stored file.
 *
 * Absolute URLs (external material links, an S3/CDN redirect) and `blob:`/`data:`
 * values pass through untouched. Everything under /uploads or /class-recordings
 * is served from the signature cache; a cold miss returns '' while the signature
 * is being fetched, and the subscribed hooks re-render when it lands.
 *
 * @param {string} path  file_url / media_url column value, e.g. "/uploads/x.pdf"
 * @returns {string} a ready-to-use URL, or '' while it is being signed
 */
export function fileUrl(path) {
  if (!path) return '';
  if (path.startsWith('http') || path.startsWith('blob:') || path.startsWith('data:')) return path;
  if (!needsSignature(path)) {
    return path.startsWith('/') ? `${ORIGIN_BASE()}${path}` : `${ORIGIN_BASE()}/${path}`;
  }
  const cached = peekFileUrl(path);
  if (cached) return cached;
  ensureSigned(path);
  return '';
}

/** Awaitable form for click handlers (`window.open`, downloads, share links). */
export async function signedFileUrl(path) {
  if (!path) return '';
  if (path.startsWith('http') || path.startsWith('blob:') || path.startsWith('data:')) return path;
  if (!needsSignature(path)) {
    return path.startsWith('/') ? `${ORIGIN_BASE()}${path}` : `${ORIGIN_BASE()}/${path}`;
  }
  return await ensureSigned(path);
}

/** Warm the cache for a list in as few requests as the server allows. */
export async function preloadFileUrls(paths = []) {
  const targets = [...new Set((paths || []).filter((p) => p && needsSignature(p) && !peekFileUrl(p)))];
  if (targets.length === 0) return [];
  const results = await Promise.all(targets.map((p) => ensureSigned(p)));
  notify();
  return results;
}

/** Forget everything (logout, token rotation, tests). */
export function clearFileUrlCache() {
  cache.clear();
  inflight.clear();
  resolvers.clear();
  failures.clear();
  pendingQueue = new Set();
  consecutiveFailures = 0;
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  notify();
}

/**
 * React binding for one file: the signed URL when known, '' while it is being
 * fetched, then a re-render when it lands.
 */
export function useFileUrl(path) {
  // The URL is DERIVED from the signature cache at render time; the state
  // here is only a counter that forces a re-render when the cache changes.
  //
  // Storing the URL in state and writing it from the effect (and resetting it
  // when `path` went empty) is what the React Compiler flags as a cascading
  // render. Deriving it removes the write entirely.
  const [, bump] = useState(0);
  useEffect(() => {
    if (!path) return undefined;
    // Only paths that actually need a signature may enter the signing queue:
    // absolute http(s) URLs (external avatars, material links) pass through
    // untouched at render time, so sending them to /files/sign only produces
    // a 400 per unique URL — and worse, those failures feed the circuit
    // breaker, which then starves REAL file signings on the same page.
    if (!needsSignature(path)) return undefined;
    let alive = true;
    ensureSigned(path).then(() => { if (alive) bump((n) => n + 1); });
    const unsubscribe = subscribe(() => { if (alive) bump((n) => n + 1); });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [path]);
  if (!path) return '';
  return peekFileUrl(path) || fileUrl(path);
}

/**
 * React binding for a list. Pass a stable `key` (batch id, course id) so the
 * effect re-runs when the list identity changes rather than on every render.
 */
export function useFileUrls(paths, key = '') {
  const list = Array.isArray(paths) ? paths : [];
  const joined = list.filter(Boolean).join(',');
  const signature = `${key}|${joined}`;
  // Same as useFileUrl: the URLs are derived from the cache at render time and
  // the state is only a re-render counter.
  const [, bump] = useState(0);

  useEffect(() => {
    if (!joined) return undefined;
    let alive = true;
    const refresh = () => { if (alive) bump((n) => n + 1); };
    preloadFileUrls(list);
    const timer = setTimeout(refresh, 150);
    const unsubscribe = subscribe(refresh);
    return () => {
      alive = false;
      clearTimeout(timer);
      unsubscribe();
    };
    // `signature` is derived from paths + key, which is the only thing that can
    // change the result set; re-running on a fresh array identity would loop.
  }, [signature]); // eslint-disable-line react-hooks/exhaustive-deps

  const urls = list.map((p) => (needsSignature(p) ? (peekFileUrl(p) || fileUrl(p)) : p || ''));
  const at = useCallback((index) => urls[index] || '', [urls]);
  return { urls, at, ready: urls.length > 0 && urls.every(Boolean) };
}

export default fileUrl;
