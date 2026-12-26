import axios from 'axios';
import { useAuthStore } from '../stores/authStore';
import { storageGet } from '../utils/storageKeys';

const API_URL = import.meta.env.VITE_API_URL || '/api';

const api = axios.create({
  baseURL: API_URL,
  headers: {
    'Content-Type': 'application/json',
  },
});

// Add token and active branch filter to requests
api.interceptors.request.use(
  (config) => {
    const token = localStorage.getItem('token');
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
    const selectedBranchId = storageGet('acadynex_selected_branch_id');
    if (
      config.method === 'get' &&
      selectedBranchId &&
      selectedBranchId !== 'all' &&
      Number.isFinite(Number(selectedBranchId)) &&
      Number(selectedBranchId) > 0
    ) {
      config.params = { branch_id: selectedBranchId, ...(config.params || {}) };
    }

    // Device identity on every call, not just login. An exam attempt is pinned
    // to the device that opened the paper, and that check is worthless if only
    // POSTs carry the token — a plain GET of the attempt would sail through from
    // any machine. Shape-gated so the legacy browser-random value under
    // `acadynex_device_id` can never be sent as if it were server-issued.
    const deviceToken = storageGet('acadynex_device_token');
    if (deviceToken && deviceToken.startsWith('dtv1_')) {
      config.headers['X-Device-Token'] = deviceToken;
    }

    return config;
  },
  (error) => {
    return Promise.reject(error);
  }
);

// Handle response errors
api.interceptors.response.use(
  (response) => response,
  async (error) => {
    const status = error.response?.status;
    const config = error.config;

    // Automatically retry idempotent GET requests once on 502/503/504
    // (e.g. during a 2-second PM2 backend restart window).
    if (
      config &&
      config.method === 'get' &&
      !config.__retried502 &&
      (status === 502 || status === 503 || status === 504)
    ) {
      config.__retried502 = true;
      await new Promise((resolve) => setTimeout(resolve, 1500));
      return api(config);
    }

    if (status === 401) {
      const code = error.response?.data?.code;
      const errMsg = error.response?.data?.error || '';

      // Only hard-logout on explicit session invalidation or token expiry.
      // Do NOT redirect on transient DB errors that happen to return 401
      // (e.g. pool timeout during session check right after a class ends).
      const isRealAuthFailure =
        code === 'SESSION_INVALIDATED' ||
        code === 'ACCOUNT_SUSPENDED' ||
        code === 'ACCOUNT_DEACTIVATED' ||
        code === 'DEMO_EXPIRED' ||
        code === 'INVALID_TOKEN' ||
        errMsg.includes('Token expired') ||
        errMsg.includes('logged in on another device') ||
        errMsg.includes('No authentication token');

      if (isRealAuthFailure) {
        localStorage.removeItem('token');
        localStorage.removeItem('user');
        // The Zustand store is persisted separately; leaving it populated kept
        // `isAuthenticated` true after a forced logout.
        useAuthStore.getState().logout();
        window.location.href = '/login';
      }
      // For other 401s (e.g. transient DB timeout), just reject — let the
      // caller handle it (show a toast, retry, etc.) without logging the user out.
    }
    return Promise.reject(error);
  }
);

export default api;
