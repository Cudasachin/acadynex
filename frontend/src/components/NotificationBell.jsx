import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../services/api';
import { useAuthStore } from '../stores/authStore';
import { BellIcon } from '../components/Icon';
import { SkeletonLine } from './Skeleton';

/**
 * NotificationBell — one bell in the app shell header, for every role.
 *
 * ONE endpoint: `GET /api/comms/notifications?limit=25` returns
 *   { notifications: [{ id, type, title, message, is_read, reference_id,
 *                       reference_type, created_at }], unread_count, next_cursor }
 * `unread_count` is a real COUNT from the DB — not the length of a page — so the
 * badge stays correct past 25 items. There is no per-batch fan-out anywhere in
 * this component (see hooks/useBatchChatUnread.js for what that used to cost).
 *
 * Refresh cadence: on mount, on tab re-focus, and every 60 s while visible. A
 * 60 s poll of one indexed query is what a self-hosted institute can actually
 * afford; the old hook issued one request PER BATCH every 30 s.
 *
 * Keyboard: the trigger is a normal button (Tab reaches it, Enter/Space opens),
 * Escape closes and returns focus, ArrowDown/ArrowUp move within the list, and
 * each row is a real button. Unread is signalled by a dot AND a mono "New"
 * label, never by colour alone (WCAG 1.4.1).
 */

const POLL_MS = 60000;

// Where a notification actually takes the user. Types are the ones written by
// the backend (utils/notifications.js, announcementController, assignmentController,
// doubtController, demoRequestController). Anything unmapped stays clickable but
// only marks itself read — a dead link that dumps you on the marketing page is
// worse than no link.
const ROUTES_BY_TYPE = {
  assignment_submission: '/dashboard/assignments',
  study_material: '/dashboard/study-materials',
  demo_request: '/dashboard/demo-requests',
};
const ROUTES_BY_REFERENCE = {
  assignment: '/dashboard/assignments',
  study_material: '/dashboard/study-materials',
  announcement: '/dashboard',
  demo_request: '/dashboard/demo-requests',
};

function destinationFor(item, role) {
  const isStudent = role === 'student' || role === 'demo_student';
  // The student materials page is student-only; staff have a separate manager.
  // Mapping both to the student path made a teacher's notification mark itself
  // read and then bounce silently off ProtectedRoute.
  if (item.type === 'study_material' || item.reference_type === 'study_material') {
    return isStudent ? '/dashboard/study-materials' : '/dashboard/study-materials/manage';
  }
  if (ROUTES_BY_TYPE[item.type]) return ROUTES_BY_TYPE[item.type];
  if (item.reference_type && ROUTES_BY_REFERENCE[item.reference_type]) return ROUTES_BY_REFERENCE[item.reference_type];
  return null;
}

function relativeTime(iso) {
  const then = new Date(iso).getTime();
  if (!Number.isFinite(then)) return '';
  const mins = Math.round((Date.now() - then) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(iso).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
}

export default function NotificationBell() {
  const isAuthenticated = useAuthStore(s => s.isAuthenticated);
  const role = useAuthStore(s => s.user?.role);
  const [items, setItems] = useState([]);
  const [unread, setUnread] = useState(0);
  const [open, setOpen] = useState(false);
  // True while the first answer is outstanding: an empty list is not "nothing
  // here yet" before anything has been asked. A signed-out shell never asks.
  const [loading, setLoading] = useState(isAuthenticated);
  const [failed, setFailed] = useState(false);
  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const listRef = useRef(null);
  const settledRef = useRef(false);
  const navigate = useNavigate();

  // Pure loader — no state. The polling effect awaits it behind a cancellation
  // guard, so a poll that lands after the component is gone cannot write to a
  // dead tree.
  const fetchNotifications = useCallback(async () => {
    const res = await api.get('/comms/notifications', { params: { limit: 25 } });
    return {
      items: res.data?.notifications || [],
      unread: res.data?.unread_count || 0,
    };
  }, []);

  const applyNotifications = useCallback((data) => {
    settledRef.current = true;
    setItems(data.items);
    setUnread(data.unread);
    setFailed(false);
    setLoading(false);
  }, []);

  const load = useCallback(async () => {
    // Only the first load shows the skeleton; a 60 s poll behind a list the
    // user is reading must not blank it out.
    if (!settledRef.current) setLoading(true);
    try {
      applyNotifications(await fetchNotifications());
    } catch {
      // A failed poll must not wipe what the user can already see, and must not
      // throw an unhandled rejection from the interval.
      settledRef.current = true;
      setFailed(true);
      setLoading(false);
    }
  }, [fetchNotifications, applyNotifications]);

  useEffect(() => {
    if (!isAuthenticated) return undefined;
    let cancelled = false;

    const run = () => {
      if (!settledRef.current && !cancelled) setLoading(true);
      fetchNotifications()
        .then((data) => { if (!cancelled) applyNotifications(data); })
        .catch(() => {
          if (cancelled) return;
          settledRef.current = true;
          setFailed(true);
        })
        .finally(() => { if (!cancelled) setLoading(false); });
    };

    run();
    const interval = setInterval(() => {
      if (!document.hidden) run();
    }, POLL_MS);
    const onVisible = () => { if (!document.hidden) run(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [isAuthenticated, fetchNotifications, applyNotifications]);

  useEffect(() => {
    if (!open) return undefined;
    const onDocDown = (e) => {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const onListKeyDown = (e) => {
    const buttons = Array.from(listRef.current?.querySelectorAll('button[data-row]') || []);
    if (!buttons.length) return;
    const idx = buttons.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      buttons[Math.min(idx + 1, buttons.length - 1)].focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      buttons[Math.max(idx - 1, 0)].focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      buttons[0].focus();
    } else if (e.key === 'End') {
      e.preventDefault();
      buttons[buttons.length - 1].focus();
    }
  };

  const markRead = async (item) => {
    if (!item.is_read) {
      setUnread(n => Math.max(0, n - 1));
      setItems(prev => prev.map(x => (x.id === item.id ? { ...x, is_read: true } : x)));
      api.post(`/comms/notifications/${item.id}/read`).catch(() => {
        // Restore the count if the write failed — a silently wrong badge is worse
        // than one that still shows the unread dot.
        setUnread(n => n + 1);
        setItems(prev => prev.map(x => (x.id === item.id ? { ...x, is_read: false } : x)));
      });
    }
    const to = destinationFor(item, role);
    setOpen(false);
    if (to) navigate(to);
  };

  const markAllRead = async () => {
    setUnread(0);
    setItems(prev => prev.map(x => ({ ...x, is_read: true })));
    try {
      await api.post('/comms/notifications/read-all');
    } catch {
      load();
    }
  };

  const hasMore = useMemo(() => items.length >= 25, [items.length]);

  return (
    <div className="relative shrink-0" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen(v => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={unread > 0 ? `Notifications, ${unread} unread` : 'Notifications'}
        className="relative w-10 h-10 flex items-center justify-center rounded-full bg-card border border-hair shadow-e-pill text-ink-2 hover:text-ink hover:bg-tile transition-colors duration-[120ms] cursor-pointer"
      >
        <BellIcon className="w-[18px] h-[18px]" aria-hidden="true" />
        {unread > 0 && (
          <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-bad text-on-bad text-micro font-bold font-mono flex items-center justify-center border-2 border-blur-band tabular-nums">
            {unread > 99 ? '99+' : unread}
          </span>
        )}
      </button>

      {open && (
        <div
          role="menu"
          aria-label="Notifications"
          className="absolute right-0 top-full mt-2 w-[min(92vw,360px)] rounded-inner bg-card border border-hair shadow-e-float z-popover overflow-hidden"
        >
          <div className="flex items-center justify-between gap-2 px-4 h-12 border-b border-hair">
            <span className="text-label-sm font-semibold text-ink">
              Notifications
              {unread > 0 && <span className="ml-2 text-micro font-mono text-ink-3">{unread} new</span>}
            </span>
            {unread > 0 && (
              <button
                type="button"
                onClick={markAllRead}
                className="text-micro font-semibold text-acc-ink hover:text-acc cursor-pointer"
              >
                Mark all read
              </button>
            )}
          </div>

          <div
            ref={listRef}
            role="group"
            aria-label="Notification list"
            onKeyDown={onListKeyDown}
            className="max-h-[min(60vh,420px)] overflow-y-auto overscroll-contain divide-y divide-hair"
          >
            {loading && items.length === 0 && (
              <div className="divide-y divide-hair">
                {[0, 1, 2].map((row) => (
                  <div key={row} className="flex items-start gap-3 px-4 py-3">
                    <span className="mt-1.5 h-2 w-2 shrink-0 animate-pulse rounded-full bg-tile" aria-hidden="true" />
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <SkeletonLine width="w-3/5" height="h-4" />
                      <SkeletonLine width="w-4/5" height="h-3" />
                      <SkeletonLine width="w-1/4" height="h-3" />
                    </div>
                  </div>
                ))}
                <p className="sr-only" role="status">Loading notifications…</p>
              </div>
            )}

            {!loading && failed && items.length === 0 && (
              <div className="px-4 py-6 text-center">
                <p className="text-xs text-ink-3">Notifications could not be loaded.</p>
                <button
                  type="button"
                  onClick={() => { settledRef.current = false; load(); }}
                  className="mt-2 h-8 cursor-pointer rounded-full px-3 text-fine font-semibold text-acc-ink transition-colors hover:bg-acc-tint focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
                >
                  Retry
                </button>
              </div>
            )}

            {!loading && !failed && items.length === 0 && (
              <p className="px-4 py-8 text-center text-xs text-ink-3">
                Nothing here yet. New announcements, submissions and demo requests appear here.
              </p>
            )}

            {items.map(item => {
              const to = destinationFor(item, role);
              return (
                <button
                  key={item.id}
                  type="button"
                  data-row
                  role="menuitem"
                  onClick={() => markRead(item)}
                  className={`w-full text-left px-4 py-3 flex items-start gap-3 transition-colors duration-[120ms] cursor-pointer ${
                    item.is_read ? 'hover:bg-inset' : 'bg-acc-tint/40 hover:bg-acc-tint'
                  }`}
                >
                  <span
                    className={`mt-1.5 w-2 h-2 rounded-full shrink-0 ${item.is_read ? 'bg-transparent' : 'bg-acc'}`}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <span className={`text-label-sm truncate ${item.is_read ? 'font-medium text-ink-2' : 'font-semibold text-ink'}`}>
                        {item.title}
                      </span>
                      {!item.is_read && (
                        <span className="shrink-0 text-micro font-mono uppercase tracking-wider text-acc-ink bg-acc-tint border border-acc-hair rounded-seg px-1.5 py-0.5">
                          New
                        </span>
                      )}
                    </span>
                    <span className="block text-fine text-ink-3 mt-0.5 line-clamp-2">{item.message}</span>
                    <span className="block text-micro font-mono text-ink-4 mt-1">
                      {relativeTime(item.created_at)}
                      {to ? ' · opens in app' : ''}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>

          {hasMore && (
            <div className="px-4 py-2.5 border-t border-hair bg-inset">
              <button
                type="button"
                onClick={() => { setOpen(false); navigate('/dashboard'); }}
                className="text-micro font-semibold text-acc-ink hover:text-acc cursor-pointer"
              >
                View all on your dashboard
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
