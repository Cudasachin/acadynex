import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import ErrorBoundary from './components/ErrorBoundary.jsx'
import LocaleProvider from './i18n/LocaleProvider'

// @tanstack/react-query was mounted here with a configured client but never
// called (0 useQuery/useMutation sites), so it sat in the entry chunk and
// caused no benefit. Every data fetch in this app goes through services/api.
import { useAuthStore } from './stores/authStore';

if (typeof window !== 'undefined') {
  // Recover once per session if a deploy replaced lazy chunk hashes under an open tab.
  window.addEventListener('vite:preloadError', () => {
    const key = 'acadynex_chunk_reload_at';
    const last = Number(sessionStorage.getItem(key) || 0);
    if (Date.now() - last > 30000) {
      sessionStorage.setItem(key, String(Date.now()));
      window.location.reload();
    }
  });

  // Sync logout / login across open tabs via localStorage storage events.
  window.addEventListener('storage', (e) => {
    if (e.key === 'token' && !e.newValue) {
      useAuthStore.getState().logout();
      if (window.location.pathname !== '/login') {
        window.location.href = '/login';
      }
    } else if (e.key === 'auth-storage' && e.newValue) {
      try {
        const parsed = JSON.parse(e.newValue);
        const state = parsed?.state;
        if (state && !state.isAuthenticated && useAuthStore.getState().isAuthenticated) {
          useAuthStore.getState().logout();
          if (window.location.pathname !== '/login') {
            window.location.href = '/login';
          }
        }
      } catch { /* ignore */ }
    }
  });
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <ErrorBoundary>
      <LocaleProvider>
        <App />
      </LocaleProvider>
    </ErrorBoundary>
  </StrictMode>,
)

// Installable shell + offline fallback. The worker never caches API, upload,
// recording or socket traffic, so it cannot leak one account's data to another
// on a shared device. Disabled in dev to keep HMR predictable.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    // The query string is part of the script URL, so it bypasses a cached copy
    // of the worker at the CDN. Bump it together with CACHE in public/sw.js.
    navigator.serviceWorker.register('/sw.js?v=3').catch(() => {
      // Registration is best-effort; the app must work without it.
    })
  })
}
