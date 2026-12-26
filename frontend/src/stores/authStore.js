import { create } from 'zustand';
import { persist } from 'zustand/middleware';

import { clearFileUrlCache } from '../utils/fileUrl';
import { disconnectSharedSocket } from '../utils/socketClient';

const STORAGE_HELPER_EMPTY = null;

export const useAuthStore = create(
  persist(
    (set) => ({
      user: null,
      token: null,
      isAuthenticated: false,
      _hasHydrated: false,
      setHydrated: (state) => set({ _hasHydrated: state }),
      login: (user, token) => {
        localStorage.setItem('token', token);
        set({ user, token, isAuthenticated: true });
      },
      logout: () => {
        localStorage.removeItem('token');
        clearFileUrlCache();
        disconnectSharedSocket();
        set({ user: null, token: null, isAuthenticated: false });
      },
      updateUser: (userData) => {
        set((state) => ({
          user: state.user ? { ...state.user, ...userData } : null
        }));
      },
      refreshUser: async () => {
        try {
          const { default: api } = await import('../services/api');
          const res = await api.get('/auth/me');
          if (res.data?.user) {
            set({ user: res.data.user });
          }
        } catch {
            // Token refresh is best-effort: the current session may still be valid.
          }
      }
    }),
    {
      name: 'auth-storage',
      onRehydrateStorage: () => (state) => {
        state.setHydrated(true);
      },
    }
  )
);
