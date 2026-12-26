import { useState, useEffect, useCallback, useMemo } from 'react';
import api from '../services/api';

// Tracks unread batch chat messages per batch.
// Only counts messages sent by OTHER participants — never your own messages.
// Uses localStorage to remember last-seen message timestamp per batch.
export function useBatchChatUnread(batchIds = []) {
  const [unreadMap, setUnreadMap] = useState({}); // { batchId: count }

  // A stable identity for the batch list. `batchIds` is usually a fresh array
  // literal on every render, so depending on it directly would rebuild
  // `checkUnread` (and restart the 30s poll) on every single render. Joining to
  // a string gives a comparable value — but the join has to happen *outside* the
  // dependency list, which is what the old `[batchIds.join(',')]` dep did wrong
  // and which lint flags as an unstable dependency expression.
  const batchKey = useMemo(
    () => (Array.isArray(batchIds) ? batchIds : []).map(String).sort().join(','),
    [batchIds]
  );
  const ids = useMemo(
    () => (batchKey ? batchKey.split(',') : []),
    [batchKey]
  );

  /**
   * Pure counter: given the batch ids and the current user, return
   * `{ [batchId]: unreadCount }`. It performs no state writes, so the polling
   * effect below can `await` it without setting state synchronously, and it
   * cannot commit counts for a component that has since unmounted.
   */
  const countUnread = useCallback(async () => {
    if (!ids.length) return {};
    try {
      const res = await api.get(`/batch-chat/unread-counts?batchIds=${encodeURIComponent(ids.join(','))}`);
      const serverCounts = res.data?.unread_counts || {};
      const newMap = {};
      for (const batchId of ids) {
        newMap[batchId] = Number(serverCounts[batchId]) || 0;
      }
      return newMap;
    } catch {
      return {};
    }
  }, [ids]);

  useEffect(() => {
    let cancelled = false;

    const run = () => {
      countUnread()
        .then((next) => { if (!cancelled) setUnreadMap(next); })
        .catch(() => { /* a failed poll must not clear what we already show */ });
    };

    run();
    // Poll every 30s — catches messages received while offline
    const interval = setInterval(run, 30000);
    // Re-check when tab becomes visible (user returns to tab)
    const handleVisibility = () => { if (!document.hidden) run(); };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      cancelled = true;
      clearInterval(interval);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [countUnread]);

  const markSeen = (batchId) => {
    localStorage.setItem(`batch_chat_seen_${batchId}`, Date.now().toString());
    api.post(`/batch-chat/${batchId}/read`).catch(() => {});
    setUnreadMap(prev => ({ ...prev, [batchId]: 0 }));
  };

  return { unreadMap, markSeen };
}
