import { useState, useEffect, useRef } from 'react';
import api from '../services/api';

/**
 * Polish 6: Pinned Notice Board & Dashboard Announcement Banners
 * High-priority alert banner at the top of Student, Teacher, and Admin Dashboards.
 * Features:
 * - Urgent (Red), Important (Amber), and Info (Sky) color themes with pulsing live indicators.
 * - Multi-notice carousel / stepper if multiple high-priority announcements exist.
 * - Inline collapsible accordion for full message body reading.
 * - Session-based dismiss persistence via sessionStorage.
 * - Read receipt: opening the full notice is what "seen" means, so that is the
 *   moment reported to the composer's "read by N of M".
 */
export default function PinnedAnnouncementBanner({ className = '' }) {
  const [announcements, setAnnouncements] = useState([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(true);
  // Which notices this mount has already acknowledged. A ref, not state: nothing
  // on screen changes when a receipt is sent, and a re-render here would reset
  // the carousel position the reader is looking at.
  const reportedRef = useRef(new Set());

  useEffect(() => {
    let cancelled = false;

    async function fetchPinned() {
      try {
        const res = await api.get('/announcements/dashboard-pinned');
        if (cancelled) return;

        const all = res.data?.pinned || [];
        // Filter out session-dismissed items
        const dismissed = JSON.parse(sessionStorage.getItem('dismissed_pinned_announcements') || '[]');
        const active = all.filter(a => !dismissed.includes(a.id));

        setAnnouncements(active);
      } catch (err) {
        console.error('Failed to load pinned announcements:', err);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    fetchPinned();

    return () => {
      cancelled = true;
    };
  }, []);

  // Declared above the early return below — a hook placed after it is React
  // error #310, and this component bails out whenever there is nothing to show.
  const reportRead = (id) => {
    if (!id || reportedRef.current.has(id)) return;
    reportedRef.current.add(id);
    api.post(`/announcements/${id}/read`).catch(() => {
      // Let the next attempt try again rather than silently losing the receipt.
      reportedRef.current.delete(id);
    });
  };

  if (loading || announcements.length === 0) {
    return null;
  }

  const current = announcements[currentIndex] || announcements[0];
  if (!current) return null;

  const priorityLevel = current.priority_level || (current.priority ? 'urgent' : 'normal');

  const handleToggleExpanded = () => {
    const next = !expanded;
    setExpanded(next);
    if (next) reportRead(current.id);
  };

  const handleDismiss = (id) => {
    try {
      const dismissed = JSON.parse(sessionStorage.getItem('dismissed_pinned_announcements') || '[]');
      if (!dismissed.includes(id)) {
        dismissed.push(id);
        sessionStorage.setItem('dismissed_pinned_announcements', JSON.stringify(dismissed));
      }
    } catch {
      // ignore storage errors
    }

    const updated = announcements.filter(a => a.id !== id);
    setAnnouncements(updated);
    if (currentIndex >= updated.length) {
      setCurrentIndex(Math.max(0, updated.length - 1));
    }
    setExpanded(false);
  };

  const isUrgent = priorityLevel === 'urgent';
  const isImportant = priorityLevel === 'important';

  // Priority reads as one tone per level, taken from the semantic tokens.
  // This used to be thirty lines of raw rose/amber/sky palette with a
  // `dark:` escape on every property, because the status colours had no dark
  // equivalents at all — now they do, so the token alone carries both themes.
  // The gradient band is gone too: §8 allows gradients on the logo, a CTA and
  // a chart fill, not behind a paragraph somebody has to read.
  const theme = isUrgent
    ? {
        border: 'border-bad-hair',
        bg: 'bg-bad-tint',
        badgeBg: 'bg-bad text-on-bad',
        badgeText: 'Urgent Notice',
        pulseBg: 'bg-bad',
        pingBg: 'bg-bad',
        title: 'text-bad-ink',
        body: 'text-ink-2',
        accentBtn: 'bg-bad text-on-bad hover:brightness-95 shadow-e-card',
        outlineBtn: 'border border-bad-hair text-bad-ink hover:bg-bad-tint',
        iconColor: 'text-bad',
      }
    : isImportant
    ? {
        border: 'border-warn-hair',
        bg: 'bg-warn-tint',
        badgeBg: 'bg-warn text-on-warn',
        badgeText: 'Important Notice',
        pulseBg: 'bg-warn',
        pingBg: 'bg-warn',
        title: 'text-warn-ink',
        body: 'text-ink-2',
        accentBtn: 'bg-warn text-on-warn hover:brightness-95 shadow-e-card',
        outlineBtn: 'border border-warn-hair text-warn-ink hover:bg-warn-tint',
        iconColor: 'text-warn',
      }
    : {
        border: 'border-info-hair',
        bg: 'bg-info-tint',
        badgeBg: 'bg-info text-on-info',
        badgeText: 'Notice Board',
        pulseBg: 'bg-info',
        pingBg: 'bg-info',
        title: 'text-info-ink',
        body: 'text-ink-2',
        accentBtn: 'bg-info text-on-info hover:brightness-95 shadow-e-card',
        outlineBtn: 'border border-info-hair text-info-ink hover:bg-info-tint',
        iconColor: 'text-info',
      };

  return (
    <div
      role="alert"
      className={`relative overflow-hidden rounded-card border shadow-e-card transition-all duration-200 ${theme.border} ${theme.bg} ${className}`}
    >
      <div className="p-3.5 sm:p-4.5">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
          {/* Left: Indicator & Content summary */}
          <div className="flex items-start gap-3 min-w-0 flex-1">
            {/* Live Pulsing Dot Icon */}
            <div className="shrink-0 mt-0.5 sm:mt-0 flex items-center justify-center">
              <span className="relative flex h-3 w-3">
                <span className={`animate-ping absolute inline-flex h-full w-full rounded-full opacity-75 ${theme.pulseBg}`} />
                <span className={`relative inline-flex rounded-full h-3 w-3 ${theme.pingBg}`} />
              </span>
            </div>

            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2 mb-1">
                <span className={`text-micro uppercase font-bold tracking-wider px-2 py-0.5 rounded-full ${theme.badgeBg}`}>
                  {theme.badgeText}
                </span>

                {current.batch_name && (
                  <span className="text-micro font-semibold px-2 py-0.5 rounded-full bg-white/70 dark:bg-card/70 border border-hair text-ink font-mono truncate max-w-[200px]">
                    {current.batch_name}
                  </span>
                )}

                {current.course_title && !current.batch_name && (
                  <span className="text-micro font-semibold px-2 py-0.5 rounded-full bg-white/70 dark:bg-card/70 border border-hair text-ink font-mono truncate max-w-[200px]">
                    {current.course_title}
                  </span>
                )}

                {/* No cohort at all means the notice was broadcast institute-wide,
                    and saying so is what makes it read differently from "my batch". */}
                {!current.batch_id && !current.batch_name && !current.course_title && (
                  <span className="text-micro font-semibold px-2 py-0.5 rounded-full bg-white/70 dark:bg-card/70 border border-hair text-ink font-mono truncate max-w-[200px]">
                    All cohorts
                  </span>
                )}

                <span className="text-micro text-ink-3">
                  {new Date(current.created_at).toLocaleDateString('en-IN', {
                    timeZone: 'Asia/Kolkata',
                    day: 'numeric',
                    month: 'short',
                  })}
                  {current.author_name ? ` • by ${current.author_name}` : ''}
                </span>
              </div>

              <h4 className={`text-sm sm:text-base font-bold tracking-tight truncate ${theme.title}`}>
                {current.title}
              </h4>

              {/* Collapsed Snippet */}
              {!expanded && current.content && (
                <p className={`text-xs mt-0.5 line-clamp-1 ${theme.body}`}>
                  {current.content}
                </p>
              )}
            </div>
          </div>

          {/* Right: Actions (Expand, Carousel Stepper, Dismiss) */}
          <div className="flex items-center gap-2 shrink-0 w-full sm:w-auto justify-between sm:justify-end border-t sm:border-t-0 pt-2 sm:pt-0 border-hair/60">
            {/* Carousel Stepper if multiple */}
            {announcements.length > 1 && (
              <div className="flex items-center gap-1 mr-1">
                <button
                  type="button"
                  onClick={() => { setExpanded(false); setCurrentIndex((currentIndex - 1 + announcements.length) % announcements.length); }}
                  className="w-7 h-7 flex items-center justify-center rounded-ctrl bg-white/80 dark:bg-card border border-hair hover:bg-tile text-ink transition-colors text-xs font-bold"
                  title="Previous announcement"
                >
                  ‹
                </button>
                <span className="text-micro font-mono text-ink-3 px-1">
                  {currentIndex + 1}/{announcements.length}
                </span>
                <button
                  type="button"
                  onClick={() => { setExpanded(false); setCurrentIndex((currentIndex + 1) % announcements.length); }}
                  className="w-7 h-7 flex items-center justify-center rounded-ctrl bg-white/80 dark:bg-card border border-hair hover:bg-tile text-ink transition-colors text-xs font-bold"
                  title="Next announcement"
                >
                  ›
                </button>
              </div>
            )}

            {/* Read Details Toggle */}
            {current.content && (
              <button
                type="button"
                onClick={handleToggleExpanded}
                className={`text-xs font-semibold px-2.5 py-1 rounded-ctrl border transition-all ${theme.outlineBtn}`}
              >
                {expanded ? 'Collapse ▲' : 'Read Notice ▼'}
              </button>
            )}

            {/* Dismiss Button */}
            <button
              type="button"
              onClick={() => handleDismiss(current.id)}
              className="p-1 rounded-ctrl hover:bg-inset text-ink-3 hover:text-ink transition-colors"
              title="Dismiss announcement for this session"
              aria-label="Dismiss announcement"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          </div>
        </div>

        {/* Expanded Body Drawer */}
        {expanded && current.content && (
          <div className="mt-3.5 pt-3 border-t border-hair/70 text-xs sm:text-sm leading-relaxed whitespace-pre-wrap font-sans bg-white/60 dark:bg-card/60 p-3.5 rounded-inner border">
            <p className={theme.body}>{current.content}</p>
          </div>
        )}
      </div>
    </div>
  );
}
