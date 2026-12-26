import { io } from 'socket.io-client';
import { socketOrigin } from './socketOrigin';
import { useAuthStore } from '../stores/authStore';

let sharedSocket = null;
let sharedToken = null;
let refCount = 0;
let releaseTimer = null;

function notifyUserRoom(sock) {
  if (!sock || !sock.connected) return;
  sock.emit('join-user-room');
  sock.emit('register-user');
}

function getOrCreateSocket() {
  const token = typeof window !== 'undefined' ? localStorage.getItem('token') : null;
  if (!token) return null;

  if (releaseTimer) {
    clearTimeout(releaseTimer);
    releaseTimer = null;
  }

  if (sharedSocket && sharedToken === token) {
    return sharedSocket;
  }

  if (sharedSocket) {
    try { sharedSocket.disconnect(); } catch { /* ignore */ }
    sharedSocket = null;
    sharedToken = null;
  }

  sharedToken = token;
  sharedSocket = io(socketOrigin(), {
    transports: ['websocket', 'polling'],
    auth: { token },
  });

  sharedSocket.on('connect', () => {
    notifyUserRoom(sharedSocket);
  });

  sharedSocket.on('session-invalidated', () => {
    try {
      localStorage.removeItem('token');
      localStorage.removeItem('user');
      useAuthStore.getState().logout();
      if (typeof window !== 'undefined' && window.location.pathname !== '/login') {
        window.location.href = '/login';
      }
    } catch { /* ignore */ }
  });

  return sharedSocket;
}

/**
 * Acquire a shared Socket.IO connection for the current JWT token.
 * Call `release()` in your effect cleanup; this keeps the connection alive
 * across fast route transitions while tearing it down when idle or on logout.
 */
export function acquireSharedSocket() {
  const socket = getOrCreateSocket();
  if (!socket) {
    return { socket: null, release: () => {} };
  }
  refCount += 1;
  if (socket.connected) {
    notifyUserRoom(socket);
  }
  let released = false;
  return {
    socket,
    release: () => {
      if (released) return;
      released = true;
      refCount = Math.max(0, refCount - 1);
      if (refCount === 0 && sharedSocket) {
        const target = sharedSocket;
        releaseTimer = setTimeout(() => {
          releaseTimer = null;
          if (refCount === 0 && sharedSocket === target) {
            try { target.disconnect(); } catch { /* ignore */ }
            sharedSocket = null;
            sharedToken = null;
          }
        }, 2000);
      }
    },
  };
}

export function disconnectSharedSocket() {
  if (releaseTimer) {
    clearTimeout(releaseTimer);
    releaseTimer = null;
  }
  refCount = 0;
  sharedToken = null;
  if (sharedSocket) {
    try { sharedSocket.disconnect(); } catch { /* ignore */ }
    sharedSocket = null;
  }
}
