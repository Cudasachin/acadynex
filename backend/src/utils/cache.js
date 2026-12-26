/**
 * Lightweight in-process cache for the LMS backend.
 *
 * Uses a plain Map with per-entry TTL. No external dependencies.
 * Designed to cache slow-changing read endpoints (courses, batches,
 * languages, settings) so repeated requests are served from RAM
 * instead of hitting PostgreSQL every time.
 *
 * Usage:
 *   const cache = require('../utils/cache');
 *
 *   // Read
 *   const hit = cache.get('courses:all');
 *   if (hit) return res.json(hit);
 *
 *   // Write
 *   cache.set('courses:all', data, 60); // 60-second TTL
 *
 *   // Read-through (preferred — eliminates boilerplate)
 *   const data = await cache.getOrSet('courses:all', () => fetchFromDB(), 60);
 *
 *   // Invalidate on mutation
 *   cache.invalidate('courses');        // deletes all keys starting with 'courses'
 */

const store = new Map();

// The store only ever shrank on expiry, so a long-lived process accumulated keys
// without bound. Cap it and evict least-recently-used: Map preserves insertion
// order, and get() re-inserts, so the front of the iteration is the coldest.
const MAX_ENTRIES = 5000;

function evictOverflow() {
  if (store.size <= MAX_ENTRIES) return;
  let excess = store.size - MAX_ENTRIES;
  for (const key of store.keys()) {
    store.delete(key);
    if (--excess <= 0) break;
  }
}

/**
 * Tenant-namespaced access. Cache keys are a SECOND read path: making a query
 * tenant-safe accomplishes nothing if it still hits a shared key like
 * `batches:all`, which would serve one institute's rows to another.
 */
const tenantKey = (tenantId, key) => `t${Number(tenantId) || 1}:${key}`;
const getFor = (tenantId, key) => get(tenantKey(tenantId, key));
const setFor = (tenantId, key, value, ttlSeconds = 60) => set(tenantKey(tenantId, key), value, ttlSeconds);
const invalidateTenant = (tenantId, prefix) => invalidate(tenantKey(tenantId, prefix));

/**
 * Get a cached value. Returns null on miss or expiry.
 * @param {string} key
 * @returns {any|null}
 */
function get(key) {
  const entry = store.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    store.delete(key);
    return null;
  }
  // Re-insert so recency order matches iteration order for eviction.
  store.delete(key);
  store.set(key, entry);
  return entry.value;
}

/**
 * Store a value with a TTL.
 * @param {string} key
 * @param {any} value
 * @param {number} ttlSeconds  Default: 60
 */
function set(key, value, ttlSeconds = 60) {
  store.set(key, {
    value,
    expiresAt: Date.now() + ttlSeconds * 1000,
  });
  evictOverflow();
}

/**
 * Read-through helper. Returns cached value if present, otherwise calls
 * fetchFn(), caches the result, and returns it.
 *
 * @param {string}   key
 * @param {Function} fetchFn   Async function that returns the value to cache
 * @param {number}   ttlSeconds
 * @returns {Promise<any>}
 */
async function getOrSet(key, fetchFn, ttlSeconds = 60) {
  const hit = get(key);
  if (hit !== null) return hit;
  const value = await fetchFn();
  set(key, value, ttlSeconds);
  return value;
}

/**
 * Delete all keys that start with the given prefix.
 * Call this after any write/update/delete mutation.
 * @param {string} prefix
 */
function invalidate(prefix) {
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) {
      store.delete(key);
    }
  }
}

/**
 * Delete a single exact key.
 * @param {string} key
 */
function del(key) {
  store.delete(key);
}

/**
 * Return cache stats — useful for health checks / debugging.
 */
function stats() {
  const now = Date.now();
  let active = 0;
  let expired = 0;
  for (const entry of store.values()) {
    if (now > entry.expiresAt) expired++;
    else active++;
  }
  return { total: store.size, active, expired };
}

// Sweep expired entries every 5 minutes so the Map doesn't grow unbounded.
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of store.entries()) {
    if (now > entry.expiresAt) store.delete(key);
  }
}, 5 * 60 * 1000);

module.exports = {
  get, set, getOrSet, invalidate, del, stats,
  tenantKey, getFor, setFor, invalidateTenant,
};
