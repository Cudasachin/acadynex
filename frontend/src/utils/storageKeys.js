/**
 * storageKeys.js — localStorage keys with pre-rename fallback.
 *
 * Keys were minted as `edusuite_*` (plus `.` / `:` spellings). The canonical
 * spelling is now `acadynex_*`: reads fall back to the legacy `edusuite_*` key
 * and copy the value forward, writes go to the new key and clear the legacy
 * one. That keeps sessions, device locks, theme and UI preferences across the
 * rename with no logout and no re-registration.
 */

function legacyKeysFor(key) {
  if (typeof key !== 'string') return [];
  const chains = [
    ['acadynex_', 'edusuite_'],
    ['acadynex.', 'edusuite.'],
    ['acadynex:', 'edusuite:'],
  ];
  for (const [head, ...rest] of chains) {
    if (key.startsWith(head)) return rest.map((p) => `${p}${key.slice(head.length)}`);
  }
  return [];
}

export function storageGet(key) {
  if (typeof window === 'undefined') return null;
  try {
    const value = window.localStorage.getItem(key);
    if (value !== null) return value;
    for (const legacy of legacyKeysFor(key)) {
      const legacyValue = window.localStorage.getItem(legacy);
      if (legacyValue !== null) {
        window.localStorage.setItem(key, legacyValue);
        window.localStorage.removeItem(legacy);
        return legacyValue;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function storageSet(key, value) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(key, String(value));
    for (const legacy of legacyKeysFor(key)) window.localStorage.removeItem(legacy);
  } catch {
    // Private mode / blocked storage: callers already treat storage as
    // best-effort, so a failed write must never throw the render.
  }
}

export function storageRemove(key) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(key);
    for (const legacy of legacyKeysFor(key)) window.localStorage.removeItem(legacy);
  } catch {
    // ignore — see storageSet
  }
}
