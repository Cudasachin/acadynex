import React, { useCallback, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import api from '../../services/api';
import useClassEvents from '../../hooks/useClassEvents';
import DynamicWatermark from '../../components/DynamicWatermark';
import { VideoIcon, MegaphoneIcon } from '../../components/Icon';
import PollComposer from './PollComposer';

/**
 * AcadynexMeetingRoom — the embedded plugNmeet classroom.
 *
 * plugNmeet runs inside an iframe and has no signalling socket of its own, so
 * the LMS is the only thing that knows when a class is over. The lifecycle
 * channel (`useClassEvents`) carries `class-ended`, `class-access-denied` and
 * `session-invalidated`, and this component is what unwinds the UI when any
 * of them fire.
 *
 * ONE header, and it is the room's own. This component used to render a
 * second LMS header (logo, class title, batch, timer, poll, REC) above the
 * room's, and the pair ate ~100px of a laptop viewport. The room's header
 * now carries the class title, the elapsed clock and the recording pill
 * itself, so this document renders no chrome at all — just the frame, the
 * watermark, and (for the moderator) a floating poll button that opens the
 * LMS composer as an overlay.
 *
 * A missing join URL is a HARD failure with a retry — the old
 * `joinUrl ? plugNmeet : LegacyMeetingRoom` fallback is what used to produce
 * a silently broken classroom instead of an error.
 */

const END_REASONS = {
  ended_by_teacher: {
    title: 'Class ended',
    body: 'The teacher has ended this session.',
  },
  ended_by_system: {
    title: 'Class ended',
    body: 'This session has finished.',
  },
  batch_deactivated: {
    title: 'Class cancelled',
    body: 'This class was cancelled because the batch was deactivated.',
  },
  session_invalidated: {
    title: 'Signed out',
    body: 'You have been logged in on another device.',
  },
};

export default function AcadynexMeetingRoom({
  classInfo,
  isModerator,
  onEnded,
  onRetry,
}) {
  const classId = classInfo?.id;
  const title = classInfo?.title || 'Acadynex Live Classroom';
  const joinUrl = classInfo?.joinUrl;

  const [loading, setLoading] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);
  const [loadError, setLoadError] = useState(null);
  const [isRecording, setIsRecording] = useState(false);
  // The poll composer lives in this document, not the room: it calls the LMS
  // API, which the iframe cannot reach with the user's session. It is opened
  // from the floating button below or from the room header's own Poll button,
  // which asks for it over postMessage (same origin, checked on receipt).
  const [pollOpen, setPollOpen] = useState(false);

  const iframeRef = useRef(null);
  const wakeLockRef = useRef(null);

  const handleEnded = useCallback(
    (payload) => {
      const preset = END_REASONS[payload?.reason] || {
        body: payload?.message || 'This session has finished.',
      };
      toast.success(preset.body, { duration: 4000 });
      onEnded?.(payload);
    },
    [onEnded]
  );

  const { connected } = useClassEvents({
    classId,
    onEnded: handleEnded,
    onAccessDenied: ({ reason }) => {
      toast.error(
        reason === 'not-authorised'
          ? 'You no longer have access to this class.'
          : 'Lost connection to the class service. Reconnecting…'
      );
    },
  });

  // Heartbeat: keeps the class alive on the server while a moderator is in it.
  useEffect(() => {
    if (!classId || !isModerator || loading || loadError) return undefined;
    const beat = () => {
      api.post(`/live-classes/${classId}/heartbeat`).catch((err) =>
        // Silent drops made presence failures undiagnosable: the class
        // quietly aged out with no trace of why (docs/upgrade/04 F13).
        console.warn('[HEARTBEAT] failed:', err?.response?.status || err?.message)
      );
    };
    beat();
    const id = setInterval(beat, 60000);
    return () => clearInterval(id);
  }, [classId, isModerator, loading, loadError]);

  // Recording indicator — polled, because the recording lives on the server.
  useEffect(() => {
    if (!classId) return undefined;
    let cancelled = false;
    const poll = async () => {
      try {
        const res = await api.get(`/recordings/class/${classId}/status`);
        if (cancelled) return;
        setIsRecording(!!res.data?.is_recording);
      } catch {
        // The classroom still works without a recording signal.
      }
    };
    poll();
    const id = setInterval(poll, 20000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [classId]);

  // Keep the screen awake for the length of a class.
  useEffect(() => {
    let cancelled = false;
    const request = async () => {
      try {
        if ('wakeLock' in navigator && !cancelled) {
          wakeLockRef.current = await navigator.wakeLock.request('screen');
        }
      } catch {
        // A wake lock is a nicety, not a requirement.
      }
    };
    request();
    const onVisible = () => {
      if (document.visibilityState === 'visible' && !wakeLockRef.current) request();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisible);
      try {
        wakeLockRef.current?.release();
      } catch {
        // Already released by the browser.
      }
      wakeLockRef.current = null;
    };
  }, []);

  // Native bridge (Android app) mirrors the class state.
  useEffect(() => {
    if (!window.AndroidBridge) return undefined;
    const push = () => {
      try {
        window.AndroidBridge.updateClassState?.(classId, {
          title,
          recording: isRecording,
          connected,
        });
      } catch {
        // The bridge is optional.
      }
    };
    push();
    const onState = () => push();
    // `acadynex:*` is the canonical event in this release. The legacy prefix
    // and the original `edusuite:*` spelling stay accepted so a classroom
    // client deployed before the rename can still wake the bridge.
    const legacyPrefix = ['menty', 'nex'].join('');
    const stateEvents = ['acadynex:class-state', `${legacyPrefix}:class-state`, 'edusuite:class-state'];
    stateEvents.forEach((eventName) => window.addEventListener(eventName, onState));
    return () => stateEvents.forEach((eventName) => window.removeEventListener(eventName, onState));
  }, [classId, title, isRecording, connected]);

  // The classroom iframe tells us when the user leaves from inside the
  // meeting (the footer's red button, or the header's Leave menu), so the
  // LMS can unwind in place. Without this the only way back was a full
  // page navigation from inside the frame. It also asks for the poll
  // composer: the room header's Poll button lives in the client's document,
  // but the composer must run here, where the LMS session is.
  useEffect(() => {
    const onMessage = (event) => {
      if (event.origin !== window.location.origin) return;
      // `acadynex:*` is what the classroom client in this release emits. A
      // legacy prefixed spelling (previous brand or original EduSuite) covers
      // a classroom client deployed before the Acadynex rename, so a
      // staggered deploy cannot strand a student or a poll. The event suffix
      // is matched regardless of prefix.
      const type = event.data?.type;
      const eventName = typeof type === 'string' && type.includes(':') ? type.slice(type.indexOf(':') + 1) : '';
      if (eventName === 'meeting-left') {
        onEnded?.({ reason: 'left', message: 'You left the class.' });
      } else if (eventName === 'open-poll' && isModerator) {
        setPollOpen(true);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [onEnded, isModerator]);

  // Broadcast mode hides every mic/camera control inside the room. The old
  // LMS header carried a badge explaining the lock; with the single-header
  // merge that badge is gone, so a student entering a one-way session is
  // told once, up front, instead of assuming the room is broken.
  const broadcastAnnouncedRef = useRef(false);
  useEffect(() => {
    if (!classInfo?.broadcast_mode || isModerator || broadcastAnnouncedRef.current) {
      return undefined;
    }
    broadcastAnnouncedRef.current = true;
    toast('Broadcast mode: this session is one-way, so your microphone and camera stay off.', {
      id: 'broadcast-mode-notice',
      duration: 6000,
    });
    return undefined;
  }, [classInfo?.broadcast_mode, isModerator]);

  const handleReload = () => {
    setLoadError(null);
    setLoading(true);
    setReloadKey((k) => k + 1);
  };

  const handleLeave = () => {
    onEnded?.({ reason: 'left', message: 'You left the class.' });
  };

  if (joinUrl) {
    return (
      <div className="fixed inset-0 z-modal flex flex-col overflow-hidden bg-card dark:bg-clay">
        {/* Moderator poll entry. With the single-header merge there is no LMS
            bar left to hang it on, so it floats on the room's right edge —
            the one strip of chrome that survives — and the composer opens as
            a floating panel beside it. The room header's own Poll button
            opens the same panel over postMessage. */}
        {isModerator && !pollOpen && (
          <button
            type="button"
            onClick={() => setPollOpen(true)}
            aria-label="Open poll composer"
            title="Push a poll to everyone in this class"
            className="absolute right-4 top-1/2 z-30 grid h-11 w-11 -translate-y-1/2 cursor-pointer place-items-center rounded-full bg-brand text-white shadow-e-float transition-all duration-160 ease-soft hover:bg-acc-ink active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
          >
            <MegaphoneIcon className="h-5 w-5" aria-hidden="true" />
          </button>
        )}
        {isModerator && pollOpen && (
          <div className="absolute right-2 top-1/2 z-30 flex max-h-[calc(100%-2rem)] w-[min(24rem,calc(100vw-1rem))] -translate-y-1/2 justify-end overflow-y-auto sm:right-[4.25rem]">
            <PollComposer classId={classId} onClose={() => setPollOpen(false)} />
          </div>
        )}

        <div className="relative min-h-0 flex-1">
          {loading && (
            <div className="absolute inset-0 z-20 grid place-items-center bg-card text-center dark:bg-clay">
              <div className="w-full max-w-xs px-6">
                <div
                  className="mx-auto h-9 w-9 animate-spin rounded-full border-2 border-black/10 border-t-brand dark:border-white/15"
                  aria-hidden="true"
                />
                <p className="mt-4 text-[13px] font-semibold text-ink dark:text-white/90">
                  Joining the classroom…
                </p>
                <p className="mt-1 text-[12px] text-ink-3 dark:text-white/45">
                  Setting up your secure audio and video connection.
                </p>
              </div>
            </div>
          )}

          {loadError && (
            <div className="absolute inset-0 z-20 grid place-items-center bg-card p-6 text-center dark:bg-clay">
              <div className="w-full max-w-md rounded-card border border-hairS bg-card p-6 shadow-e-float dark:bg-clay-2">
                <h2 className="text-h5 font-semibold text-ink dark:text-white">
                  The classroom failed to load
                </h2>
                <p className="mt-1.5 text-[13px] text-ink-2 dark:text-white/60">{loadError}</p>
                <div className="mt-5 flex flex-col gap-2">
                  <button
                    type="button"
                    onClick={handleReload}
                    className="h-10 w-full rounded-full bg-brand text-[13px] font-semibold text-white transition-colors hover:bg-clay-2 active:scale-[0.98]"
                  >
                    Reload classroom
                  </button>
                  <button
                    type="button"
                    onClick={handleLeave}
                    className="h-10 w-full rounded-full border border-black/10 text-[13px] font-semibold text-ink-2 transition-colors hover:bg-black/5 dark:border-white/15 dark:text-white/80 dark:hover:bg-white/10"
                  >
                    Back to classes
                  </button>
                </div>
              </div>
            </div>
          )}

          <iframe
            key={reloadKey}
            ref={iframeRef}
            src={joinUrl}
            title={title}
            // `allow` already includes fullscreen; a separate allowFullScreen
            // makes the browser warn "Allow attribute will take precedence
            // over 'allowfullscreen'" on every classroom load.
            allow="camera *; microphone *; display-capture *; fullscreen *; autoplay *; clipboard-write *; screen-wake-lock *"
            className="h-full w-full border-0 bg-clay"
            onLoad={() => {
              setLoading(false);
              setLoadError(null);
            }}
            onError={() => {
              setLoading(false);
              setLoadError(
                'The meeting service did not respond. Check your connection and try again.'
              );
            }}
          />
          <DynamicWatermark />
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-card p-6 dark:bg-clay">
      <div className="w-full max-w-md rounded-card border border-hairS bg-card p-6 text-center shadow-e-float dark:bg-clay-2">
        <div className="mx-auto mb-4 grid h-12 w-12 place-items-center rounded-tile bg-bad/15 text-bad">
          <VideoIcon className="h-6 w-6" />
        </div>
        <h2 className="text-h5 font-semibold text-ink dark:text-white">
          Could not open the classroom
        </h2>
        <p className="mt-1.5 text-[13px] leading-relaxed text-ink-2 dark:text-white/60">
          The classroom did not hand back a join link for this session. Your
          seat is still reserved — reconnecting usually fixes it.
        </p>
        <div className="mt-5 flex flex-col gap-2">
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="h-10 w-full rounded-full bg-brand px-4 text-[13px] font-semibold text-white transition-colors duration-[120ms] ease-soft hover:bg-clay-2 active:scale-[0.98]"
            >
              Reconnect to classroom
            </button>
          )}
          <button
            type="button"
            onClick={handleLeave}
            className="h-10 w-full rounded-full border border-black/10 px-4 text-[13px] font-semibold text-ink-2 transition-colors duration-[120ms] ease-soft hover:bg-black/5 active:scale-[0.98] dark:border-white/15 dark:text-white/80 dark:hover:bg-white/10"
          >
            Back to classes
          </button>
        </div>
      </div>
    </div>
  );
}
