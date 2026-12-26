import { useEffect, useRef, useState } from 'react';
import { io } from 'socket.io-client';
import api from '../services/api';
import { useAuthStore } from '../stores/authStore';
import { socketOrigin } from '../utils/socketOrigin';

/**
 * useClassEvents — class lifecycle channel for the embedded plugNmeet classroom.
 *
 * plugNmeet runs inside an iframe and has no signalling socket of its own, so the
 * LMS is the only thing that knows when a class is over. The backend emits
 * `class-ended` to the default Socket.IO namespace room `class-{id}` from:
 *   - the plugNmeet `session_ended` / `room_finished` webhook, which is what
 *     runs when a teacher ends the room from inside the classroom (the footer's
 *     red button) as well as on expiry
 *   - the 1-minute `class_expiry` cron, for a teacher who never joined, a class
 *     that ran past its end + grace, or a class superseded by a newer one
 *   - an admin deactivating the batch          (reason: batch_deactivated)
 *
 * Without this the iframe stays on screen forever after the class ends, which is
 * the single biggest reason the classroom felt broken.
 *
 * The socket is authenticated: the backend rejects unauthenticated handshakes on
 * the default namespace and authorises `join-class` against the real enrolment /
 * instructor / batch-teacher relationship.
 */

export default function useClassEvents({ classId, onEnded, onAccessDenied }) {
  const token = useAuthStore((s) => s.token);
  const user = useAuthStore((s) => s.user);

  const [connected, setConnected] = useState(false);

  const socketRef = useRef(null);
  // True once a join has been emitted for the CURRENT effect run; a later
  // 'connect' is therefore a RE-connect after a network drop.
  const hasJoinedRef = useRef(false);
  // Keep callbacks in refs so re-renders never tear down the socket.
  const onEndedRef = useRef(onEnded);
  const onAccessDeniedRef = useRef(onAccessDenied);
  useEffect(() => { onEndedRef.current = onEnded; }, [onEnded]);
  useEffect(() => { onAccessDeniedRef.current = onAccessDenied; }, [onAccessDenied]);

  useEffect(() => {
    if (!classId || !token) return undefined;
    hasJoinedRef.current = false;

    // A `class-ended` emitted while we were offline is lost forever — the
    // iframe then stays on screen showing a dead room until some later event
    // happens to arrive (docs/upgrade/04 F14). On every RE-connect, re-read
    // the class status once; if it is no longer live/scheduled, unwind through
    // the same path as a live `class-ended`.
    const refetchClassStatus = async () => {
      try {
        const res = await api.get(`/live-classes/${classId}`);
        const status = res.data?.class?.status;
        if (status && status !== 'live' && status !== 'scheduled') {
          onEndedRef.current?.({
            classId: Number(classId),
            reason: 'status_refetch',
            message: 'The class ended while the connection was down.',
          });
        }
      } catch {
        // Transient failure: the next live event (or the next reconnect) will
        // catch up; never block reconnection on this probe.
      }
    };

    const socket = io(socketOrigin(), {
      auth: { token },
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      timeout: 20000,
    });
    socketRef.current = socket;

    const join = () => {
      const isReconnect = hasJoinedRef.current;
      setConnected(true);
      // user room: credit updates + notifications for this account
      socket.emit('register-user');
      socket.emit('join-user-room');
      // class room: the class-ended signal that tears the iframe down
      socket.emit('join-class', { classId: Number(classId) });
      hasJoinedRef.current = true;
      if (isReconnect) refetchClassStatus();
    };

    const onConnect = () => join();
    const onDisconnect = () => setConnected(false);
    const onConnectError = (err) => {
      setConnected(false);
      // A rejected handshake means the token is no longer valid; surface it
      // rather than silently retrying forever.
      if (/Authentication|Token|Session|Account/i.test(err?.message || '')) {
        onAccessDeniedRef.current?.({ reason: err.message });
      }
    };

    const onClassEnded = (payload) => {
      if (Number(payload?.classId) !== Number(classId)) return;
      onEndedRef.current?.(payload);
    };

    const onAccessDenied = (payload) => {
      if (Number(payload?.classId) !== Number(classId)) return;
      onAccessDeniedRef.current?.({ reason: payload?.reason || 'not-authorised' });
    };

    const onSessionInvalidated = () => {
      onEndedRef.current?.({ reason: 'session_invalidated', message: 'You have been logged in on another device.' });
    };

    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    socket.on('connect_error', onConnectError);
    socket.on('class-ended', onClassEnded);
    socket.on('class-access-denied', onAccessDenied);
    socket.on('session-invalidated', onSessionInvalidated);

    // If the socket was already live (React 18 StrictMode double-effect, or a
    // fast re-render) join immediately instead of waiting for another 'connect'.
    if (socket.connected) join();

    return () => {
      socket.emit('leave-class', { classId: Number(classId) });
      socket.removeAllListeners();
      socket.disconnect();
      socketRef.current = null;
      hasJoinedRef.current = false;
      setConnected(false);
    };
  }, [classId, token]);

  return { connected, userId: user?.id };
}
