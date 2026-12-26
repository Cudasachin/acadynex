import api from './api';
import { storageGet, storageSet, storageRemove } from '../utils/storageKeys';

// ── Device token store ───────────────────────────────────────────────────────
// The server mints this token; the browser only carries it. It is NOT the old
// `acadynex_device_id` fallback, which was a browser-random string compared
// against `users.locked_device_id` and will never match a server-issued value —
// so it has its own key and is never read from the old one.
// The plaintext is a bearer secret for this browser's device enrolment: it is
// never logged and never rendered.
const DEVICE_TOKEN_KEY = 'acadynex_device_token';
const DEVICE_TOKEN_PREFIX = 'dtv1_';

function hasStorage() {
  return typeof window !== 'undefined' && !!window.localStorage;
}

/** The token for this browser, or null. Shape-checked: nothing else is sent. */
function getDeviceToken() {
  if (!hasStorage()) return null;
  const raw = storageGet(DEVICE_TOKEN_KEY);
  return typeof raw === 'string' && raw.startsWith(DEVICE_TOKEN_PREFIX) ? raw : null;
}

/** Ignores anything that did not come from the server. */
function saveDeviceToken(token) {
  if (!hasStorage()) return false;
  if (typeof token !== 'string' || !token.startsWith(DEVICE_TOKEN_PREFIX)) return false;
  storageSet(DEVICE_TOKEN_KEY, token);
  return true;
}

/** Used by the "not your device" escape hatch on a shared laptop. */
function clearDeviceToken() {
  if (!hasStorage()) return;
  storageRemove(DEVICE_TOKEN_KEY);
}

export const authService = {
  // `device_token` is additive: the legacy device_id/device_name pair still
  // goes out unchanged because the Android WebView bridge depends on it.
  // Pass the token explicitly to send a just-received one; omit it to send
  // whatever this browser already holds (or nothing at all).
  login: async (email, password, device_id, device_name, device_token) => {
    const payload = { email, password, device_id, device_name };
    const carried = device_token === undefined ? getDeviceToken() : device_token;
    if (typeof carried === 'string' && carried.startsWith(DEVICE_TOKEN_PREFIX)) {
      payload.device_token = carried;
    }

    const response = await api.post('/auth/login', payload);
    if (response.data.token) {
      localStorage.setItem('token', response.data.token);
    }
    // A sign-in that enrolled this browser hands the token back on the 200.
    if (response.data.device_token) saveDeviceToken(response.data.device_token);
    return response.data;
  },

  /**
   * POST /auth/device/verify — unauthenticated code redemption.
   * Resolves with the server body; rejects with the axios error on 400/409 so
   * the caller can show the reason inline.
   */
  verifyDevice: async ({ email, challenge_id, code, device_token }) => {
    const response = await api.post('/auth/device/verify', {
      email,
      challenge_id,
      code,
      device_token: device_token || getDeviceToken(),
    });
    return response.data;
  },

  getDeviceToken,
  saveDeviceToken,
  clearDeviceToken,

  logout: async () => {
    try {
      await api.post('/auth/logout').catch(() => {});
    } catch { /* ignore */ }
    localStorage.removeItem('token');
    return { success: true };
  },
  
  getMe: async () => {
    const response = await api.get('/auth/me');
    return response.data;
  },

  // Resolves as soon as the request reached the server, whatever it answered.
  // A password-reset endpoint must not tell the caller whether the address is
  // registered, so there is deliberately nothing here to branch the UI on;
  // only a transport failure (no `err.response`) is worth surfacing.
  requestPasswordReset: async (email) => {
    const response = await api.post('/auth/forgot-password', { email });
    return response.data;
  },

  resetPassword: async (token, password) => {
    const response = await api.post('/auth/reset-password', { token, password });
    return response.data;
  },
  
  updateProfile: async (userData) => {
    const response = await api.put('/auth/profile', userData);
    return response.data;
  },
};
