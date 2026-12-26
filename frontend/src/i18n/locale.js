/**
 * locale.js — locale state, standalone t(), and the shared context.
 *
 * Kept separate from LanguageSwitcher.jsx on purpose: a module that exports
 * both a component and plain functions defeats Fast Refresh (react-refresh
 * lint rule), and splitting it means the switcher UI and the state can evolve
 * independently. Components consume `useLocale()` from here.
 */
import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import api from '../services/api';
import { storageGet, storageSet } from '../utils/storageKeys';

const LOCALE_KEY = 'acadynex_locale';
const FALLBACK_LOCALE = 'en';
export const FALLBACK_LOCALES = [
  { code: 'en', name: 'English' },
  { code: 'es', name: 'Español' },
  { code: 'fr', name: 'Français' },
  { code: 'de', name: 'Deutsch' },
];

const cacheKey = (locale) => `acadynex_i18n_${locale}`;

function storedLocale() {
  try {
    return storageGet(LOCALE_KEY) || FALLBACK_LOCALE;
  } catch {
    return FALLBACK_LOCALE;
  }
}

function readCache(locale) {
  try {
    const raw = storageGet(cacheKey(locale));
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeCache(locale, strings) {
  try {
    storageSet(cacheKey(locale), JSON.stringify(strings || {}));
  } catch {
    // Private mode: the memory copy still serves this session.
  }
}

/** Dotted lookup ("nav.dashboard") against { ns: { key: value } }. */
function lookup(strings, key) {
  if (!strings || typeof key !== 'string' || !key) return undefined;
  if (Object.prototype.hasOwnProperty.call(strings, key) && typeof strings[key] === 'string') {
    return strings[key];
  }
  const parts = key.split('.');
  if (parts.length === 2 && strings[parts[0]] && typeof strings[parts[0]] === 'object') {
    const value = strings[parts[0]][parts[1]];
    return typeof value === 'string' ? value : undefined;
  }
  return undefined;
}

// Module-level copy so t() works outside React (services, utils).
const memory = { locale: storedLocale(), strings: readCache(storedLocale()) };

/** Standalone translate with key fallback. Inside React prefer useLocale().t. */
export function t(key, fallback) {
  return lookup(memory.strings, key) ?? fallback ?? key;
}

export function getLocale() {
  return memory.locale;
}

export function useLocaleState({ enabled = true } = {}) {
  const [locale, setLocaleState] = useState(() => storedLocale());
  const [strings, setStrings] = useState(() => readCache(storedLocale()));
  const [locales, setLocales] = useState(FALLBACK_LOCALES);
  const [loading, setLoading] = useState(() => !readCache(storedLocale()));
  const [error, setError] = useState('');

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    api.get('/i18n/locales')
      .then(({ data }) => {
        if (!cancelled && Array.isArray(data?.locales) && data.locales.length) {
          setLocales(data.locales);
        }
      })
      .catch(() => {
        // The fallback list stays in place.
      });
    return () => { cancelled = true; };
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return undefined;
    if (readCache(locale)) {
      memory.locale = locale;
      memory.strings = readCache(locale);
      return undefined;
    }
    let cancelled = false;
    api.get(`/i18n/${locale}`)
      .then(({ data }) => {
        if (cancelled) return;
        const next = data?.strings || {};
        writeCache(locale, next);
        memory.locale = locale;
        memory.strings = next;
        setStrings(next);
      })
      .catch(() => {
        if (cancelled) return;
        setError('Could not load that language');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [locale, enabled]);

  const setLocale = useCallback((code) => {
    const next = String(code || '').toLowerCase();
    if (!/^[a-z]{2}$/.test(next) || next === memory.locale) return;
    try {
      storageSet(LOCALE_KEY, next);
    } catch {
      // Memory copy below still switches this session.
    }
    const cached = readCache(next);
    memory.locale = next;
    if (cached) {
      memory.strings = cached;
      setStrings(cached);
      setLoading(false);
      setError('');
    } else {
      // Old strings stay on screen until the fetch resolves — better than keys.
      setLoading(true);
      setError('');
    }
    setLocaleState(next);
  }, []);

  const translate = useCallback(
    (key, fallback) => lookup(strings, key) ?? fallback ?? key,
    [strings],
  );

  return { locale, setLocale, t: translate, strings: strings || {}, locales, loading, error };
}

export const LocaleContext = createContext(null);

/**
 * Read the app-wide locale. The provider (mounted in main.jsx) owns the ONE
 * copy of state so a switch re-renders every consumer; the fallback keeps a
 * consumer working if it is rendered outside the provider (standalone pages).
 */
export function useLocale() {
  const ctx = useContext(LocaleContext);
  // Always called (hook order), but inert when the provider already owns the
  // state — no duplicate /i18n fetches per consumer.
  const own = useLocaleState({ enabled: !ctx });
  return ctx || own;
}
