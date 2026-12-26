/**
 * usePermissionCatalogue — the manager (sub_admin) module list, server first.
 *
 * Fetches `GET /admin/permission-catalogue` once per session and hands back
 * whatever it resolves to. If the request fails for any reason the hook falls
 * back silently to `FALLBACK_CATALOGUE` and simply reports `fromServer: false`
 * — the dialog must never sit on a spinner waiting for a route an older backend
 * image does not have.
 *
 * The result object is stable per catalogue source, so consumers can put it in
 * a `useMemo` dependency list without thrashing.
 */
import { useEffect, useMemo, useState } from 'react';
import api from '../services/api';
import { FALLBACK_CATALOGUE } from './catalogue';

// Cached across mounts: the list changes on deploy, not per dialog open.
let serverCatalogue = null;
let inFlight = null;
let failedOnce = false;

function isUsable(candidate) {
  return Boolean(
    candidate
    && Array.isArray(candidate.groups)
    && candidate.groups.length > 0
    && Array.isArray(candidate.keys)
    && candidate.keys.length > 0,
  );
}

function fetchCatalogue() {
  if (isUsable(serverCatalogue)) return Promise.resolve(serverCatalogue);
  if (inFlight) return inFlight;
  inFlight = api
    .get('/admin/permission-catalogue')
    .then((res) => {
      const data = res && res.data;
      if (!isUsable(data)) throw new Error('Malformed permission catalogue payload');
      serverCatalogue = data;
      failedOnce = false;
      return data;
    })
    .catch((err) => {
      // Release the promise so a later dialog open can retry; a 502 during a
      // backend restart is normal and should not pin us to the fallback.
      inFlight = null;
      failedOnce = true;
      throw err;
    });
  return inFlight;
}

export function usePermissionCatalogue() {
  const [active, setActive] = useState(serverCatalogue);

  useEffect(() => {
    let cancelled = false;
    // Always go through fetchCatalogue(): when the cache is already usable it
    // resolves immediately with the cached value, so the old sync
    // setActive(serverCatalogue) at the top of this effect (a synchronous
    // setState right after render — set-state-in-effect) is replaced by the
    // same assignment in the .then callback below. When it is not usable the
    // fetch path is unchanged.
    fetchCatalogue()
      .then((data) => {
        if (!cancelled) setActive(data);
      })
      .catch(() => {
        // Silent: FALLBACK_CATALOGUE is already on screen. `fromServer` stays
        // false, which is what the dialog says out loud instead of blocking.
        if (!cancelled) setActive(null);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const catalogue = isUsable(active) ? active : FALLBACK_CATALOGUE;

  return useMemo(
    () => ({
      levels: catalogue.levels || FALLBACK_CATALOGUE.levels,
      groups: catalogue.groups,
      keys: catalogue.keys,
      loading: active === null && !failedOnce,
      fromServer: isUsable(active),
      // Present only when the local copy is what the admin is looking at, so a
      // dialog can say "showing the built-in list" without a spinner.
      note: isUsable(active) ? '' : 'Built-in module list — the server catalogue could not be reached.',
    }),
    [catalogue, active],
  );
}

// ── Pure helpers, catalogue-shaped ───────────────────────────────────────────

/** Every module of a catalogue, in group order. */
export function flattenModules(catalogue) {
  const groups = (catalogue && catalogue.groups) || [];
  return groups.reduce((acc, g) => acc.concat(g.modules || []), []);
}

/** The stored `{ [key]: {read, write} }` shape with nothing granted. */
export function emptyPermissions(catalogue) {
  const out = {};
  for (const module of flattenModules(catalogue)) out[module.key] = { read: false, write: false };
  return out;
}

/** What a brand-new manager starts with — mirrors the backend defaults. */
export function defaultPermissions(catalogue) {
  const out = {};
  for (const module of flattenModules(catalogue)) {
    const d = module.defaultLevels || {};
    out[module.key] = { read: Boolean(d.read), write: Boolean(d.write) };
  }
  return out;
}

/**
 * Normalise a stored permissions blob for display in the matrix.
 *
 * Handles every shape the column has ever held:
 *   true            → legacy full access  → read + write
 *   false / null    → denied
 *   {read, write}   → as-is
 *   { all: true }   → the explicit full-access flag, expanded to every module
 *                     in the catalogue. Expansion is behaviour-preserving: the
 *                     flag is only ever consulted as a bypass on named modules,
 *                     and it makes the dialog show what the account really has
 *                     instead of an empty grid that would silently revoke it on
 *                     save.
 *
 * A module the catalogue knows but the account never had gets an explicit
 * none, so a newly added feature defaults to DENIED for existing managers.
 * Keys outside the catalogue are dropped and reported — the backend would
 * reject them on save anyway, so naming them here is louder than a 400.
 */
export function normaliseStoredPermissions(permissions, catalogue) {
  const modules = flattenModules(catalogue);
  const out = {};
  const dropped = [];
  const raw = permissions && typeof permissions === 'object' ? permissions : {};
  const everything = raw.all === true;

  for (const module of modules) {
    const val = raw[module.key];
    if (everything) {
      out[module.key] = { read: true, write: true };
    } else if (val === true) {
      out[module.key] = { read: true, write: true };
    } else if (val === false || val === null || val === undefined) {
      out[module.key] = { read: false, write: false };
    } else if (typeof val === 'object') {
      out[module.key] = { read: Boolean(val.read), write: Boolean(val.write) };
    } else {
      out[module.key] = { read: false, write: false };
    }
  }

  for (const key of Object.keys(raw)) {
    if (key === 'all') continue;
    if (!modules.some((m) => m.key === key)) dropped.push(key);
  }

  return { perms: out, dropped, everything };
}

/**
 * Is this module granted at all? Used for the running count. A `single`
 * toggle module is granted when either level is set, matching the backend's
 * announcements rule where read OR write means access.
 */
export function isGranted(entry, module) {
  const val = entry || {};
  if (module && module.toggle === 'single') return Boolean(val.read || val.write);
  return Boolean(val.read || val.write);
}

export default usePermissionCatalogue;
