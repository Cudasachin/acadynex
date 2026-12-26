import { create } from 'zustand';
import { storageGet, storageSet } from '../utils/storageKeys';

const THEME_KEY = 'acadynex_theme';

function getInitialTheme() {
  if (typeof window === 'undefined') return 'light';
  const saved = storageGet(THEME_KEY);
  if (saved === 'dark' || saved === 'light') return saved;
  if (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches) {
    return 'dark';
  }
  return 'light';
}

function applyThemeToDOM(theme) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const isDark =
    theme === 'dark' ||
    (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);

  if (isDark) {
    root.classList.add('dark');
    root.style.colorScheme = 'dark';
  } else {
    root.classList.remove('dark');
    root.style.colorScheme = 'light';
  }
}

// Apply on load immediately
if (typeof window !== 'undefined') {
  const initial = getInitialTheme();
  applyThemeToDOM(initial);

  // Listen to system changes
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', (e) => {
    const current = storageGet(THEME_KEY);
    if (!current || current === 'system') {
      applyThemeToDOM(e.matches ? 'dark' : 'light');
    }
  });
}

export const useThemeStore = create((set, get) => ({
  theme: getInitialTheme(),

  setTheme: (theme) => {
    storageSet(THEME_KEY, theme);
    applyThemeToDOM(theme);
    set({ theme });
  },

  toggleTheme: () => {
    const current = get().theme;
    const next = current === 'dark' ? 'light' : 'dark';
    storageSet(THEME_KEY, next);
    applyThemeToDOM(next);
    set({ theme: next });
  },
}));
