import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import PageShell from '../components/PageShell';
import { useSearchParams, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import Card from '../components/Card';
import Button from '../components/Button';
import Badge from '../components/Badge';
import Modal from '../components/Modal';
import StatBand from '../components/StatBand';
import Segmented from '../components/Segmented';
import EmptyState from '../components/EmptyState';
import { SkeletonListPage, SkeletonLine } from '../components/Skeleton';
import { Check, X, ShieldAlert, Maximize2 } from 'lucide-react';
import DynamicWatermark from '../components/DynamicWatermark';
import { SearchIcon, GraduationIcon } from '../components/Icon';
import api from '../services/api';
import { storageGet } from '../utils/storageKeys';
import MathText from '../components/MathText';

const pad2 = (value) => String(value).padStart(2, '0');
const now = () => Date.now();

const DEFAULT_MAX_STRIKES = 3;
const VIOLATION_LABELS = {
  tab_hidden: 'Switched browser tab or minimized window',
  window_blur: 'Left the exam window or switched apps',
  fullscreen_exit: 'Exited full-screen exam mode',
  copy: 'Attempted to copy exam content',
  paste: 'Attempted to paste content',
  shortcut: 'Blocked keyboard shortcut used',
};

/**
 * Play a crisp alert chime via Web Audio API (no external audio assets needed).
 * Fails silently when browser autoplay policy blocks audio before a gesture.
 */
function playViolationAlarm(critical = false) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const tones = critical ? [960, 720, 960, 560] : [880, 620];
    tones.forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = critical ? 'sawtooth' : 'triangle';
      osc.frequency.value = freq;
      const start = ctx.currentTime + i * (critical ? 0.16 : 0.18);
      const dur = critical ? 0.14 : 0.16;
      gain.gain.setValueAtTime(0.001, start);
      gain.gain.exponentialRampToValueAtTime(critical ? 0.22 : 0.16, start + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.001, start + dur);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + dur + 0.02);
    });
    setTimeout(() => { ctx.close().catch(() => {}); }, 1200);
  } catch { /* ignore audio errors */ }
}

/** Question-palette colours, keyed by the state of each question. */
const PALETTE = {
  answered: 'bg-ok text-on-ok border-transparent',
  // `current` is carried by an inset ring rather than a 2px border: a thicker
  // border changes the box size, so the question number shifted two pixels the
  // moment you moved on, which reads as the whole grid twitching.
  current: 'bg-card text-ink border-acc ring-2 ring-inset ring-acc shadow-e-card',
  review: 'bg-lilac text-on-lilac border-transparent',
  untouched: 'bg-inset text-ink-3 border-hair',
};

function Timer({ seconds, deadlineAt, onExpire }) {
  const computeLeft = useCallback(() => {
    if (deadlineAt) {
      return Math.max(0, Math.floor((new Date(deadlineAt).getTime() - Date.now()) / 1000));
    }
    return Math.max(0, Number(seconds) || 0);
  }, [deadlineAt, seconds]);

  const [remaining, setRemaining] = useState(computeLeft);
  const onExpireRef = useRef(onExpire);

  useEffect(() => {
    onExpireRef.current = onExpire;
  }, [onExpire]);

  useEffect(() => {
    const startRemaining = computeLeft();
    setRemaining(startRemaining);
    const fallbackEndMs = Date.now() + startRemaining * 1000;
    const id = setInterval(() => {
      if (deadlineAt) {
        setRemaining(Math.max(0, Math.floor((new Date(deadlineAt).getTime() - Date.now()) / 1000)));
      } else {
        setRemaining(Math.max(0, Math.floor((fallbackEndMs - Date.now()) / 1000)));
      }
    }, 1000);
    return () => clearInterval(id);
  }, [deadlineAt, computeLeft]);

  useEffect(() => {
    if (remaining === 0) onExpireRef.current?.();
  }, [remaining]);

  const hours = Math.floor(remaining / 3600);
  const minutes = Math.floor((remaining % 3600) / 60);
  const urgent = remaining < 120;

  return (
    <span
      role="timer"
      className={`inline-flex h-10 min-w-[88px] items-center justify-center gap-1.5 rounded-ctrl border px-2.5 font-mono text-base sm:text-lg tabular-nums ${
        urgent
          ? 'border-bad-hair bg-bad-tint text-bad-ink font-bold'
          : 'border-hair bg-inset text-ink'
      }`}
    >
      <svg
        className={`w-4 h-4 shrink-0 ${urgent ? 'text-bad' : 'text-ink-4'}`}
        fill="none"
        stroke="currentColor"
        viewBox="0 0 24 24"
        strokeWidth="2"
        aria-hidden="true"
      >
        <path strokeLinecap="round" strokeLinejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
      </svg>
      <span>
        {hours > 0 ? `${pad2(hours)}:` : ''}
        {pad2(minutes)}:{pad2(remaining % 60)}
      </span>
    </span>
  );
}

/**
 * A summary number is useless if the only way to see the rows behind it is to
 * scroll and guess. This is a real button in the same visual language as
 * KpiTile: hover lift, focus ring, press-back, and an aria-label that names
 * both the value and the destination (a filtered list).
 */
function TestStatTile({ label, value, hint, tone = 'text-ink', active = false, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={active}
      aria-label={`${label}: ${value}. ${hint}`}
      className={`group text-left bg-card rounded-card border px-4 py-4 sm:px-5 sm:py-4 shadow-e-card transition-all duration-200 ease-soft hover:-translate-y-0.5 hover:shadow-e-pill focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc active:translate-y-0 active:shadow-e-card cursor-pointer ${
        active ? 'border-acc/50' : 'border-hair'
      }`}
    >
      <span className="block text-micro font-medium uppercase tracking-[0.12em] text-ink-4 font-mono truncate">
        {label}
      </span>
      <span className={`mt-1.5 block text-h2 sm:text-stat font-bold leading-none tabular-nums ${tone}`}>
        {value}
      </span>
      <span className="mt-2 flex items-center gap-1 text-micro text-ink-3">
        <span className="truncate">{hint}</span>
        <svg
          className="w-3 h-3 shrink-0 text-ink-4 transition-colors group-hover:text-acc-ink"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          strokeWidth="2.5"
          aria-hidden="true"
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
        </svg>
      </span>
    </button>
  );
}

export default function StudentTestsPage({ embedded = false } = {}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const view = searchParams.get('view');
  const assessmentId = searchParams.get('assessment');

  const [tests, setTests] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [statusFilter, setStatusFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [paper, setPaper] = useState(null);
  const [answers, setAnswers] = useState({});
  // "Mark for review" used to call saveAnswer(question.id, []), which PERSISTED
  // an empty answer and wiped the option the student had already chosen. It is a
  // client-side bookmark, so it lives here and never touches the answer.
  const [reviewIds, setReviewIds] = useState(() => new Set());
  const [currentIdx, setCurrentIdx] = useState(0);
  const [starting, setStarting] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [strikeCount, setStrikeCount] = useState(0);
  const [warningModal, setWarningModal] = useState(null); // { reason, strikes, maxStrikes, finalWarning }
  const [isFullscreen, setIsFullscreen] = useState(
    () => typeof document !== 'undefined' && Boolean(document.fullscreenElement)
  );

  const startedAtRef = useRef(0);
  const saveQueueRef = useRef(null);
  const strikeCountRef = useRef(0);
  const lastStrikeAtRef = useRef(0);
  const autoTerminatingRef = useRef(false);
  const submitPaperRef = useRef(null);

  const maxStrikes = paper?.assessment?.max_integrity_strikes || DEFAULT_MAX_STRIKES;

  // Anti-cheating proctoring guard: detects tab switch, window blur, fullscreen
  // exit, copy/cut/paste, right-click and DevTools/print shortcuts. Escalates
  // through audible alarm + blocking warning modal -> auto-submission on final strike.
  useEffect(() => {
    if (view !== 'run' || !paper?.attempt?.id || !paper?.assessment?.integrity_enabled) {
      return undefined;
    }
    const attemptId = paper.attempt.id;
    const initialStrikes = Number(paper.attempt.integrity_strikes) || 0;
    strikeCountRef.current = Math.max(strikeCountRef.current, initialStrikes);
    setStrikeCount(strikeCountRef.current);
    setIsFullscreen(Boolean(document.fullscreenElement));

    const postEvent = (event_type, detail = {}) =>
      api.post(`/assessments/attempts/${attemptId}/integrity`, { event_type, detail }).catch(() => null);

    const registerViolation = async (eventType, labelKey = eventType, detail = {}) => {
      if (autoTerminatingRef.current) return;
      const nowMs = Date.now();
      // Collapse simultaneous visibilitychange + blur + fullscreen_exit bursts
      // into a single strike (one tab switch = 1 strike, never 2–3).
      if (nowMs - lastStrikeAtRef.current < 2500) {
        postEvent(eventType, detail);
        return;
      }
      lastStrikeAtRef.current = nowMs;

      const localNext = strikeCountRef.current + 1;
      strikeCountRef.current = localNext;
      setStrikeCount(localNext);

      const isFinal = localNext >= maxStrikes;
      playViolationAlarm(isFinal);

      if (isFinal) {
        autoTerminatingRef.current = true;
        setWarningModal({
          reason: VIOLATION_LABELS[labelKey] || 'Prohibited exam activity detected',
          strikes: localNext,
          maxStrikes,
          terminated: true,
        });
        await postEvent(eventType, { ...detail, strike: localNext, terminated: true });
        toast.error('Maximum warnings reached — exam ended and submitted automatically.', {
          duration: 6000,
          position: 'bottom-center',
        });
        setTimeout(() => {
          submitPaperRef.current?.({ auto: true, reason: 'integrity_violation' });
        }, 700);
        return;
      }

      setWarningModal({
        reason: VIOLATION_LABELS[labelKey] || 'Prohibited exam activity detected',
        strikes: localNext,
        maxStrikes,
        terminated: false,
      });

      const res = await postEvent(eventType, { ...detail, strike: localNext });
      const serverStrikes = Number(res?.data?.strike_count);
      if (Number.isFinite(serverStrikes) && serverStrikes > strikeCountRef.current) {
        strikeCountRef.current = serverStrikes;
        setStrikeCount(serverStrikes);
      }
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        registerViolation('tab_hidden', 'tab_hidden');
      } else {
        postEvent('tab_visible');
      }
    };
    const onBlur = () => {
      // If tab is already hidden, visibilitychange owns this infraction.
      if (document.visibilityState === 'hidden') return;
      registerViolation('window_blur', 'window_blur');
    };
    const onFocus = () => postEvent('window_focus');
    const onFullscreen = () => {
      const fs = Boolean(document.fullscreenElement);
      setIsFullscreen(fs);
      if (fs) {
        postEvent('fullscreen_enter');
      } else if (document.visibilityState !== 'hidden') {
        registerViolation('fullscreen_exit', 'fullscreen_exit');
      }
    };
    const onCopy = (e) => {
      e.preventDefault();
      registerViolation('copy', 'copy');
    };
    const onCut = (e) => {
      e.preventDefault();
      registerViolation('copy', 'copy', { action: 'cut' });
    };
    const onPaste = (e) => {
      e.preventDefault();
      registerViolation('paste', 'paste');
    };
    const onKeyDown = (e) => {
      const key = String(e.key || '').toLowerCase();
      const ctrl = e.ctrlKey || e.metaKey;
      const blockedDev = e.key === 'F12' || (ctrl && e.shiftKey && ['i', 'j', 'c'].includes(key));
      const blockedAction = ctrl && ['u', 's', 'p', 'c', 'v', 'x'].includes(key);
      if (blockedDev || blockedAction) {
        e.preventDefault();
        if (blockedDev) {
          registerViolation('copy', 'shortcut', { key: e.key, devtools: true });
        } else {
          playViolationAlarm(false);
          toast.error('Copy, paste, print, and inspect shortcuts are disabled during the exam.', {
            position: 'bottom-center',
            id: 'exam-shortcut-blocked',
          });
        }
      }
    };
    const onOffline = () => postEvent('offline');
    const onOnline = () => postEvent('online');

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    document.addEventListener('fullscreenchange', onFullscreen);
    document.addEventListener('copy', onCopy);
    document.addEventListener('cut', onCut);
    document.addEventListener('paste', onPaste);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('fullscreenchange', onFullscreen);
      document.removeEventListener('copy', onCopy);
      document.removeEventListener('cut', onCut);
      document.removeEventListener('paste', onPaste);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
    };
  }, [view, paper?.attempt?.id, paper?.attempt?.integrity_strikes, paper?.assessment?.integrity_enabled, maxStrikes]);

  // Answer writes are serialised through one promise chain so the server never
  // receives two writes for the same question out of order.
  const enqueueSave = () => {
    if (!saveQueueRef.current) saveQueueRef.current = Promise.resolve();
    return saveQueueRef.current;
  };

  const loadTests = useCallback(async () => {
    const { data } = await api.get('/assessments/my/tests');
    return data.tests || [];
  }, []);

  const refresh = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setTests(await loadTests());
    } catch (err) {
      setError(err.response?.data?.error || 'Could not load your tests');
    } finally {
      setLoading(false);
    }
  }, [loadTests]);

  useEffect(() => {
    if (view === 'run') return undefined;
    let cancelled = false;
    loadTests()
      .then((list) => {
        if (!cancelled) setTests(list);
      })
      .catch((err) => {
        if (!cancelled) setError(err.response?.data?.error || 'Could not load your tests');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [loadTests, view]);

  useEffect(() => {
    if (view !== 'run' || !assessmentId || paper) return undefined;
    let cancelled = false;
    api
      .post(`/assessments/${assessmentId}/start`, {
        device_id: storageGet('acadynex_device_id') || undefined,
      })
      .then((res) => {
        if (cancelled) return;
        const data = res.data;
        let merged = { ...(data.answers || {}) };
        try {
          const draft = JSON.parse(localStorage.getItem(`acadynex_attempt_${data.attempt?.id}`) || '{}');
          if (draft && typeof draft === 'object') merged = { ...draft, ...merged };
        } catch { /* ignore */ }
        setPaper(data);
        setAnswers(merged);
        setReviewIds(new Set((data.review_ids || []).map(Number)));
        setCurrentIdx(0);
        const initS = Number(data.attempt?.integrity_strikes) || 0;
        strikeCountRef.current = initS;
        setStrikeCount(initS);
        autoTerminatingRef.current = false;
        setWarningModal(null);
        startedAtRef.current = now();
        if (data.resumed) toast('Resuming your attempt where you left off', { position: 'bottom-center', id: 'resume-attempt' });
      })
      .catch((err) => {
        if (cancelled) return;
        toast.error(err.response?.data?.error || 'This attempt could not be resumed');
        setSearchParams({ view: 'list' }, { replace: true });
      });
    return () => {
      cancelled = true;
    };
  }, [view, assessmentId, paper, setSearchParams]);

  const start = async (id) => {
    setStarting(true);
    try {
      const { data } = await api.post(`/assessments/${id}/start`, {
        device_id: storageGet('acadynex_device_id') || undefined,
      });
      let merged = { ...(data.answers || {}) };
      try {
        const draft = JSON.parse(localStorage.getItem(`acadynex_attempt_${data.attempt?.id}`) || '{}');
        if (draft && typeof draft === 'object') merged = { ...draft, ...merged };
      } catch { /* ignore */ }
      setPaper(data);
      setAnswers(merged);
      setReviewIds(new Set((data.review_ids || []).map(Number)));
      setCurrentIdx(0);
      const initS = Number(data.attempt?.integrity_strikes) || 0;
      strikeCountRef.current = initS;
      setStrikeCount(initS);
      autoTerminatingRef.current = false;
      setWarningModal(null);
      startedAtRef.current = now();
      if (data.assessment?.integrity_enabled && document.documentElement?.requestFullscreen) {
        document.documentElement.requestFullscreen().catch(() => {});
      }
      setSearchParams({ view: 'run', assessment: String(id) });
      if (data.resumed) toast('Resuming your attempt where you left off', { position: 'bottom-center', id: 'resume-attempt' });
    } catch (err) {
      toast.error(err.response?.data?.error || 'You cannot start this test right now');
    } finally {
      setStarting(false);
    }
  };

  const saveAnswer = (questionId, selected, nextReview) => {
    const prevSelected = answers[questionId];
    setAnswers((prev) => ({ ...prev, [questionId]: selected }));
    const attemptId = paper?.attempt?.id;
    if (!attemptId) return;
    const elapsed = startedAtRef.current
      ? Math.min(3600, Math.max(0, Math.round((now() - startedAtRef.current) / 1000)))
      : 0;
    startedAtRef.current = now();
    const isMarked = nextReview !== undefined ? nextReview : reviewIds.has(questionId);
    const draftKey = `acadynex_attempt_${attemptId}`;
    try {
      const cached = JSON.parse(localStorage.getItem(draftKey) || '{}');
      cached[questionId] = selected;
      localStorage.setItem(draftKey, JSON.stringify(cached));
    } catch { /* quota */ }

    saveQueueRef.current = enqueueSave()
      .then(() =>
        api.put(`/assessments/attempts/${attemptId}/respond`, {
          question_id: questionId,
          selected_options: selected,
          time_spent_seconds: elapsed,
          marked_for_review: isMarked,
        })
      )
      .then((res) => {
        if (res.data?.expired) toast.error('Time is up — submitting your paper');
      })
      .catch((err) => {
        if (err.response?.status === 409) {
          toast.error(err.response.data?.error || 'This attempt is closed');
        } else {
          // Revert optimistic palette highlight if server did not confirm
          setAnswers((prev) => {
            const copy = { ...prev };
            if (prevSelected === undefined) delete copy[questionId];
            else copy[questionId] = prevSelected;
            return copy;
          });
          toast.error('Answer not saved — check connection and retry');
        }
      });
  };

  const toggleOption = (question, index) => {
    const questionId = question.id;
    const current = answers[questionId] || [];
    const next =
      question.answer_type === 'multiple'
        ? current.includes(index)
          ? current.filter((i) => i !== index)
          : [...current, index]
        : [index];
    saveAnswer(questionId, next);
  };

  const submitPaper = async ({ auto = false, reason = null } = {}) => {
    if (!paper?.attempt?.id || submitting) return;
    setSubmitting(true);
    try {
      await enqueueSave();
      const attemptId = paper.attempt.id;
      const payload = reason === 'integrity_violation'
        ? { auto_reason: 'integrity_violation', violation_count: strikeCountRef.current }
        : {};
      const { data } = await api.post(`/assessments/attempts/${attemptId}/submit`, payload);
      try { localStorage.removeItem(`acadynex_attempt_${attemptId}`); } catch { /* ignore */ }
      if (document.fullscreenElement && document.exitFullscreen) {
        document.exitFullscreen().catch(() => {});
      }
      setConfirmOpen(false);
      setWarningModal(null);
      setSearchParams({ view: 'result', assessment: String(paper.assessment.id) });
      toast[reason === 'integrity_violation' ? 'error' : 'success'](
        reason === 'integrity_violation'
          ? 'Exam auto-submitted due to repeated integrity violations.'
          : auto
            ? 'Time up — your answered questions were submitted'
            : 'Paper submitted',
        { position: 'bottom-center' }
      );
      setResult({ ...data, auto, terminated_for_violation: reason === 'integrity_violation' });
      setPaper(null);
      refresh();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Submission failed — stay on this page and try again');
    } finally {
      setSubmitting(false);
    }
  };
  useEffect(() => {
    submitPaperRef.current = submitPaper;
  });

  const openResult = async (id) => {
    try {
      const { data } = await api.get(`/assessments/${id}/results`);
      setResult(data);
      setSearchParams({ view: 'result', assessment: String(id) });
    } catch (err) {
      toast.error(err.response?.data?.error || 'Results are not published yet');
    }
  };

  // One classification, reused by the filter, the counts and the cards, so a
  // tile, a segment and a row can never disagree about what "open" means.
  const testRows = useMemo(() => {
    const nowDate = new Date();
    const needle = query.trim().toLowerCase();
    return tests
      .filter((t) => {
        if (!needle) return true;
        return `${t.title || ''} ${t.subject || ''}`.toLowerCase().includes(needle);
      })
      .map((t) => {
        const startsAt = new Date(t.starts_at);
        const endsAt = new Date(t.ends_at);
        const isOpen =
          startsAt <= nowDate &&
          nowDate <= endsAt &&
          t.status !== 'closed' &&
          (t.attempts_used || 0) < (t.max_attempts_per_student || 1);
        const usedUp = (t.attempts_used || 0) >= (t.max_attempts_per_student || 1);
        const hasResult = Boolean(t.results_published_at) || t.my_percentage != null;
        const phase = isOpen
          ? 'open'
          : startsAt > nowDate
            ? 'upcoming'
            : (t.attempts_used || 0) > 0
              ? 'completed'
              : 'closed';
        return { ...t, phase, isOpenNow: isOpen, usedUp, hasResult };
      });
  }, [tests, query]);

  const statusCounts = useMemo(
    () => ({
      all: testRows.length,
      open: testRows.filter((t) => t.phase === 'open').length,
      upcoming: testRows.filter((t) => t.phase === 'upcoming').length,
      completed: testRows.filter((t) => t.phase === 'completed').length,
    }),
    [testRows]
  );

  const filteredTests = useMemo(
    () => (statusFilter === 'all' ? testRows : testRows.filter((t) => t.phase === statusFilter)),
    [testRows, statusFilter]
  );

  const stats = useMemo(() => {
    const nowDate = new Date();
    const open = tests.filter(
      (t) =>
        new Date(t.starts_at) <= nowDate &&
        nowDate <= new Date(t.ends_at) &&
        t.status !== 'closed' &&
        (t.attempts_used || 0) < (t.max_attempts_per_student || 1)
    ).length;
    const upcoming = tests.filter((t) => new Date(t.starts_at) > nowDate).length;
    // Same rule as the `completed` phase above: not open for another attempt,
    // the window has started, and at least one attempt exists.
    const attempted = tests.filter((t) => {
      const startsAt = new Date(t.starts_at);
      const isOpen =
        startsAt <= nowDate &&
        nowDate <= new Date(t.ends_at) &&
        t.status !== 'closed' &&
        (t.attempts_used || 0) < (t.max_attempts_per_student || 1);
      return (t.attempts_used || 0) > 0 && startsAt <= nowDate && !isOpen;
    }).length;
    return [
      { key: 'all', label: 'All tests', value: tests.length, hint: 'Show every paper' },
      {
        key: 'open',
        label: 'Open now',
        value: open,
        hint: open > 0 ? 'Show tests you can start' : 'No paper is open right now',
        tone: open > 0 ? 'text-acc' : 'text-ink',
      },
      { key: 'upcoming', label: 'Upcoming', value: upcoming, hint: 'Show tests that open later' },
      {
        key: 'completed',
        label: 'Completed',
        value: attempted,
        hint: attempted > 0 ? 'Show tests you have attempted' : 'Nothing attempted yet',
        tone: attempted > 0 ? 'text-ok' : 'text-ink',
      },
    ];
  }, [tests]);

  const clearFilters = () => {
    setStatusFilter('all');
    setQuery('');
  };

  if (view === 'run') {
    if (!paper) {
      // The shell, not a list. A `SkeletonListPage` here sat where a two-column
      // exam is about to appear, so the header strip, the question card and the
      // palette rail all dropped in at once when the attempt resolved.
      return (
        <div className="min-h-dvh bg-canvas text-ink relative overflow-x-clip">
          <div className="sticky top-0 z-sticky bg-card border-b border-hair px-4 sm:px-6 py-2.5 flex items-center justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-1.5">
              <SkeletonLine width="w-40 sm:w-64" height="h-4" />
              <SkeletonLine width="w-24" height="h-3" />
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <SkeletonLine width="w-16" height="h-7" className="rounded-full" />
              <SkeletonLine width="w-20" height="h-9" className="rounded-full" />
            </div>
          </div>
          <div
            className="max-w-6xl mx-auto p-4 sm:p-6 grid grid-cols-1 lg:grid-cols-[1fr_240px] gap-5"
            aria-hidden="true"
          >
            <div className="rounded-card border border-hair bg-card p-4 sm:p-6 space-y-3">
              <SkeletonLine width="w-32" height="h-3" />
              <SkeletonLine width="w-full" height="h-5" />
              <SkeletonLine width="w-3/4" height="h-4" />
              <div className="space-y-2 pt-3">
                {[0, 1, 2, 3].map((i) => (
                  <SkeletonLine key={i} width="w-full" height="h-11" className="rounded-ctrl" />
                ))}
              </div>
            </div>
            <div className="rounded-card border border-hair bg-card p-4 space-y-3">
              <SkeletonLine width="w-28" height="h-3" />
              <div className="grid grid-cols-5 gap-2">
                {Array.from({ length: 20 }).map((_, i) => (
                  <SkeletonLine key={i} width="w-full" height="h-11" className="rounded-ctrl" />
                ))}
              </div>
            </div>
          </div>
          <p className="sr-only" role="status">
            Opening your test.
          </p>
        </div>
      );
    }

    const question = paper.questions[currentIdx];
    const answeredCount = Object.values(answers).filter((a) => a && a.length > 0).length;

    return (
      <div
        className="min-h-dvh bg-canvas text-ink relative overflow-x-clip select-none"
        onContextMenu={(e) => e.preventDefault()}
        onCopy={(e) => e.preventDefault()}
      >
        <DynamicWatermark variant="subtle" />

        <header className="sticky top-0 z-sticky bg-card border-b border-hair px-3.5 sm:px-6 py-2.5 flex items-center justify-between gap-2 sm:gap-3">
          <div className="min-w-0 flex-1">
            <h1 className="text-label-sm sm:text-base font-bold text-ink truncate">{paper.assessment.title}</h1>
            <p className="text-xs text-ink-3 font-mono tabular-nums mt-0.5">
              {answeredCount} of {paper.questions.length} answered
            </p>
          </div>
          <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
            {paper.assessment.integrity_enabled && (
              <span
                className={`inline-flex items-center gap-1 rounded-full border px-2 sm:px-2.5 py-1 text-micro font-mono font-bold tabular-nums ${
                  strikeCount >= 2
                    ? 'border-bad-hair bg-bad-tint text-bad-ink animate-pulse'
                    : strikeCount === 1
                      ? 'border-warn-hair bg-warn-tint text-warn-ink'
                      : 'border-ok-hair bg-ok-tint text-ok-ink'
                }`}
                title={`Proctoring active — ${strikeCount} of ${maxStrikes} warnings used`}
              >
                <ShieldAlert className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>{strikeCount}/{maxStrikes}</span>
              </span>
            )}
            <Timer seconds={paper.attempt.seconds_left} deadlineAt={paper.attempt.deadline_at} onExpire={() => submitPaper({ auto: true })} />
            <Button variant="primary" size="md" className="px-3 sm:px-4" onClick={() => setConfirmOpen(true)} loading={submitting}>
              {submitting ? 'Submitting…' : 'Submit'}
            </Button>
          </div>
        </header>

        {paper.assessment.integrity_enabled && (
          <div className="max-w-6xl mx-auto px-4 sm:px-6 pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-ctrl border border-warn-hair bg-warn-tint px-3 py-2 text-micro text-warn-ink">
              <span className="flex items-center gap-1.5 font-medium">
                <ShieldAlert className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                Proctored exam active — switching tabs, leaving this window, copying, or exiting full-screen triggers an alarm. Limit: <strong>{maxStrikes} warnings</strong> before automatic submission.
              </span>
              {!isFullscreen && typeof document !== 'undefined' && document.documentElement?.requestFullscreen && (
                <button
                  type="button"
                  onClick={() => document.documentElement.requestFullscreen().catch(() => {})}
                  className="inline-flex shrink-0 items-center gap-1 rounded-full border border-warn-hair bg-card px-2.5 py-1 text-micro font-bold text-warn-ink hover:bg-inset cursor-pointer"
                >
                  <Maximize2 className="w-3 h-3" aria-hidden="true" />
                  Enter full-screen
                </button>
              )}
            </div>
          </div>
        )}

        <div className="max-w-6xl mx-auto p-4 sm:p-6 grid grid-cols-1 lg:grid-cols-[1fr_240px] gap-5">
          <Card className="p-4 sm:p-6">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3 text-xs text-ink-3">
              <span className="font-mono tabular-nums">
                Question {currentIdx + 1} / {paper.questions.length}
              </span>
              <span className="flex flex-wrap items-center gap-2">
                {question?.subject && <Badge variant="neutral">{question.subject}</Badge>}
                {question?.chapter && <Badge variant="neutral">{question.chapter}</Badge>}
                <span className="font-mono tabular-nums">
                  +{question?.marks} / −{question?.negative_marks}
                </span>
              </span>
            </div>

            {(() => {
              const sections = [...new Set((paper.questions || []).map((q) => q.section_name).filter(Boolean))];
              if (sections.length <= 1) return null;
              return (
                <div className="flex flex-wrap gap-1.5 mb-3 pb-2.5 border-b border-hair">
                  {sections.map((sec) => {
                    const active = (question?.section_name || '') === sec;
                    return (
                      <button
                        key={sec}
                        type="button"
                        onClick={() => {
                          const targetIdx = paper.questions.findIndex((q) => q.section_name === sec);
                          if (targetIdx >= 0) {
                            startedAtRef.current = now();
                            setCurrentIdx(targetIdx);
                          }
                        }}
                        className={`px-3 py-1 rounded-full text-xs font-semibold border transition-colors cursor-pointer ${
                          active ? 'bg-acc text-on-acc border-transparent' : 'bg-inset text-ink-2 border-hair hover:bg-card'
                        }`}
                      >
                        {sec}
                      </button>
                    );
                  })}
                </div>
              );
            })()}

            <div className="text-base sm:text-lg text-ink leading-relaxed mb-5 whitespace-pre-wrap break-words">
              <MathText text={question?.question_text} />
            </div>
            {question?.answer_type === 'multiple' && (
              <p className="text-xs text-ink-3 mb-2">More than one option may be correct.</p>
            )}

            <div className="space-y-2.5">
              {(question?.options || []).map((option, displayIdx) => {
                const picked = (answers[question.id] || []).includes(option.index);
                const letter = String.fromCharCode(65 + displayIdx);
                return (
                  <button
                    key={option.index}
                    type="button"
                    onClick={() => toggleOption(question, option.index)}
                    aria-pressed={picked}
                    className={`w-full min-h-13 text-left flex items-start gap-3 p-3.5 rounded-ctrl border transition-colors cursor-pointer active:bg-inset focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc ${
                      picked ? 'border-acc bg-acc-tint text-ink shadow-e-card' : 'border-hair bg-card text-ink hover:bg-inset hover:border-hairS'
                    }`}
                  >
                    <span
                      className={`w-7 h-7 shrink-0 grid place-items-center rounded-full border text-xs font-bold font-mono ${
                        picked ? 'border-acc bg-acc text-on-acc' : 'border-hair text-ink-3'
                      }`}
                    >
                      {letter}
                    </span>
                    <span className="text-sm sm:text-body-lg text-ink break-words min-w-0">
                      <MathText text={option.text} />
                      {option.image && (
                        <img
                          src={option.image}
                          alt={`Option ${letter}`}
                          className="mt-2 max-h-40 rounded-ctrl border border-hair object-contain"
                        />
                      )}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="mt-6 pt-4 border-t border-hair space-y-2.5">
              <Button
                variant={reviewIds.has(question.id) ? 'secondary' : 'ghost'}
                size="md"
                aria-pressed={reviewIds.has(question.id)}
                className={`w-full ${reviewIds.has(question.id) ? 'ring-1 ring-lilac/50' : ''}`}
                onClick={() => {
                  const willMark = !reviewIds.has(question.id);
                  setReviewIds((prev) => {
                    const next = new Set(prev);
                    if (willMark) next.add(question.id);
                    else next.delete(question.id);
                    return next;
                  });
                  if (paper?.attempt?.id) {
                    api.put(`/assessments/attempts/${paper.attempt.id}/respond`, {
                      question_id: question.id,
                      selected_options: answers[question.id] || [],
                      time_spent_seconds: 0,
                      marked_for_review: willMark,
                    }).catch(() => {});
                  }
                }}
              >
                {reviewIds.has(question.id) && (
                  <span className="w-2 h-2 rounded-full bg-lilac shrink-0" aria-hidden="true" />
                )}
                {reviewIds.has(question.id) ? 'Unmark review' : 'Mark for review'}
              </Button>
              <div className="grid grid-cols-2 gap-2">
                <Button
                  variant="secondary"
                  size="md"
                  disabled={currentIdx === 0}
                  onClick={() => {
                    startedAtRef.current = now();
                    setCurrentIdx((i) => Math.max(0, i - 1));
                  }}
                >
                  ← Previous
                </Button>
                {currentIdx >= paper.questions.length - 1 ? (
                  <Button
                    variant="primary"
                    size="md"
                    onClick={() => setConfirmOpen(true)}
                  >
                    Submit paper →
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    size="md"
                    onClick={() => {
                      startedAtRef.current = now();
                      setCurrentIdx((i) => Math.min(paper.questions.length - 1, i + 1));
                    }}
                  >
                    Next →
                  </Button>
                )}
              </div>
            </div>
          </Card>

          <Card className="p-4 h-fit lg:sticky lg:top-24">
            <h2 className="text-fine font-mono uppercase tracking-wider text-ink-3 mb-3">Question palette</h2>
            {/* Capped and scrollable inside the rail. A 100-question paper made
                this grid twenty rows tall, so the legend and the autosave note
                — and on a laptop the last row of cells — fell off the bottom of
                a sticky card that could not scroll. The cap is a spacing token
                rather than a viewport calculation, and 44px cells stay whole. */}
            <div
              className="grid max-h-80 grid-cols-5 gap-2 overflow-y-auto overscroll-contain pr-1 sm:grid-cols-6 lg:max-h-96 lg:grid-cols-5"
              role="group"
              aria-label="Question palette"
            >
              {paper.questions.map((q, i) => {
                const isMarked = reviewIds.has(q.id);
                const state =
                  i === currentIdx ? 'current'
                    : isMarked ? 'review'
                      : (answers[q.id] || []).length > 0 ? 'answered' : 'untouched';
                const stateLabel =
                  state === 'current' ? 'current question'
                    : state === 'review' ? 'marked for review'
                      : state === 'answered' ? 'answered' : 'not answered';
                return (
                  <button
                    key={q.id}
                    type="button"
                    onClick={() => {
                      startedAtRef.current = now();
                      setCurrentIdx(i);
                    }}
                    aria-label={`Question ${i + 1}, ${stateLabel}`}
                    aria-current={i === currentIdx ? 'step' : undefined}
                    className={`relative h-11 shrink-0 rounded-ctrl border text-xs font-semibold font-mono tabular-nums transition-colors cursor-pointer active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc ${PALETTE[state]}`}
                  >
                    {i + 1}
                    {i === currentIdx && isMarked && (
                      <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-lilac border border-card" aria-hidden="true" />
                    )}
                  </button>
                );
              })}
            </div>
            <div className="mt-4 grid grid-cols-2 gap-x-3 gap-y-1.5 text-micro text-ink-3">
              <p>
                <span className="inline-block w-2.5 h-2.5 rounded bg-ok mr-2 align-middle" />
                Answered
              </p>
              <p>
                <span className="inline-block w-2.5 h-2.5 rounded border border-acc bg-card text-ink mr-2 align-middle" />
                Current
              </p>
              <p>
                <span className="inline-block w-2.5 h-2.5 rounded bg-lilac mr-2 align-middle" />
                Marked for review
              </p>
              <p>
                <span className="inline-block w-2.5 h-2.5 rounded bg-inset border border-hair mr-2 align-middle" />
                Not answered
              </p>
            </div>
            <p className="mt-4 text-micro text-ink-4 leading-snug">
              Your answers save automatically. If the page closes, reopen the test to resume with the same time left.
            </p>
          </Card>
        </div>

        <Modal
          open={Boolean(warningModal)}
          onClose={() => {
            if (!warningModal?.terminated) setWarningModal(null);
          }}
          title={
            warningModal?.terminated
              ? 'Exam Ended — Violation Limit Reached'
              : warningModal && warningModal.strikes >= warningModal.maxStrikes - 1
                ? `Final Warning (${warningModal.strikes}/${warningModal.maxStrikes})`
                : `Proctoring Warning (${warningModal?.strikes || 0}/${warningModal?.maxStrikes || maxStrikes})`
          }
          hideClose={Boolean(warningModal?.terminated)}
          dismissable={!warningModal?.terminated}
          size="sm"
        >
          {warningModal && (
            <div className="space-y-4">
              <div className={`flex items-start gap-3 rounded-ctrl border p-3.5 ${
                warningModal.terminated || warningModal.strikes >= warningModal.maxStrikes - 1
                  ? 'border-bad-hair bg-bad-tint text-bad-ink'
                  : 'border-warn-hair bg-warn-tint text-warn-ink'
              }`}>
                <ShieldAlert className="w-6 h-6 shrink-0 mt-0.5" aria-hidden="true" />
                <div className="min-w-0">
                  <p className="text-sm font-bold">{warningModal.reason}</p>
                  <p className="text-xs mt-1 opacity-90">
                    {warningModal.terminated
                      ? 'You reached the maximum allowed integrity warnings. Your attempt is being locked and auto-submitted for faculty review.'
                      : warningModal.strikes >= warningModal.maxStrikes - 1
                        ? 'One more violation will immediately end and auto-submit your exam.'
                        : 'Leaving the exam tab, switching apps, copying, or exiting full-screen is logged and triggers an alarm.'}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-1.5" aria-label={`Strike ${warningModal.strikes} of ${warningModal.maxStrikes}`}>
                {Array.from({ length: warningModal.maxStrikes }).map((_, i) => (
                  <span
                    key={i}
                    className={`h-2 flex-1 rounded-full ${
                      i < warningModal.strikes ? 'bg-bad' : 'bg-tile'
                    }`}
                  />
                ))}
              </div>
              {!warningModal.terminated && (
                <Button
                  variant="primary"
                  size="md"
                  className="w-full"
                  onClick={() => {
                    setWarningModal(null);
                    if (document.documentElement?.requestFullscreen && !document.fullscreenElement) {
                      document.documentElement.requestFullscreen().catch(() => {});
                    }
                  }}
                >
                  I understand — Return to exam
                </Button>
              )}
            </div>
          )}
        </Modal>

        <Modal open={confirmOpen} onClose={() => setConfirmOpen(false)} title="Submit this paper?">
          <div
            className={`rounded-ctrl border px-4 py-3.5 mb-4 ${
              answeredCount < paper.questions.length
                ? 'border-warn-hair bg-warn-tint'
                : 'border-ok-hair bg-ok-tint'
            }`}
          >
            <p className="text-sm text-ink-2">
              You have answered <strong className="text-xl font-mono tabular-nums text-ink">{answeredCount}</strong> of{' '}
              <strong className="font-mono tabular-nums text-ink">{paper.questions.length}</strong> questions.
            </p>
            <div className="mt-2.5 h-2 w-full rounded-full bg-card/70 overflow-hidden border border-hair/50">
              <div
                className="h-full rounded-full bg-acc transition-all duration-300 motion-reduce:transition-none"
                style={{ width: `${paper.questions.length > 0 ? (answeredCount / paper.questions.length) * 100 : 0}%` }}
              />
            </div>
          </div>
          <p className="text-sm text-ink-3 mb-5">
            Unanswered questions score zero. You cannot change answers after submitting.
          </p>
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
            <Button variant="secondary" size="md" className="w-full sm:w-auto" data-autofocus onClick={() => setConfirmOpen(false)}>
              Keep working
            </Button>
            <Button variant="primary" size="md" className="w-full sm:w-auto" onClick={() => submitPaper()} loading={submitting}>
              {submitting ? 'Submitting…' : 'Submit now'}
            </Button>
          </div>
        </Modal>
      </div>
    );
  }

  if (view === 'result' && result) {
    const data = result.result || result;
    const isPublished = data.result_visible !== false;
    const pctNum = Number.isFinite(Number(data.percentage))
      ? Number(data.percentage)
      : (Number(data.max_score) > 0 ? Math.max(0, Math.min(100, (Number(data.score) / Number(data.max_score)) * 100)) : 0);
    const outcome = data.outcome || (pctNum >= Number(data.passing_percent || 33) ? 'pass' : 'fail');
    const scoreStats = isPublished
      ? [
          {
            label: 'Score',
            value: `${Number(data.score).toFixed(2)} / ${Number(data.max_score).toFixed(2)}`,
          },
          {
            label: 'Percentage',
            value: `${pctNum.toFixed(2)}%`,
            tone: outcome === 'pass' ? 'text-ok' : 'text-warn',
          },
          { label: 'Cohort Rank', value: data.rank ?? '—', tone: 'text-acc' },
          {
            label: 'Percentile',
            value: data.percentile != null ? Number(data.percentile).toFixed(2) : '—',
          },
        ]
      : [
          { label: 'Status', value: 'Submitted', tone: 'text-ok' },
          { label: 'Attempted', value: `${Number(data.correct || 0) + Number(data.wrong || 0)}`, tone: 'text-acc' },
          { label: 'Unanswered', value: `${Number(data.unanswered || 0)}` },
          { label: 'Official Scorecard', value: 'Pending Publish' },
        ];

    return (
      <PageShell embedded={embedded}>
        <div className="max-w-7xl mx-auto space-y-6">
          <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
            <div>
              <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">
                SCORECARD &amp; COHORT STANDING
              </p>
              <h1 className="text-page-title font-bold tracking-tight text-ink font-display">
                {result.assessment?.title || 'Your Result'}
              </h1>
              <p className="text-body-sm text-ink-3 mt-1">
                Official graded scorecard and question-level outcome breakdown
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2.5">
              {isPublished ? (
                <Badge variant={outcome === 'pass' ? 'ok' : 'bad'} dot>
                  {outcome === 'pass' ? 'Qualified' : 'Needs improvement'}
                </Badge>
              ) : (
                <Badge variant="info" dot>Awaiting publication</Badge>
              )}
              <Button
                variant="secondary"
                size="md"
                onClick={() => {
                  setResult(null);
                  setSearchParams({ view: 'list' });
                }}
              >
                ← All tests
              </Button>
              <Button variant="ghost" size="md" onClick={() => window.print()}>
                Print
              </Button>
            </div>
          </div>

          {result.terminated_for_violation && (
            <div className="flex items-start gap-3 rounded-card border border-bad-hair bg-bad-tint px-4 py-3.5 text-bad-ink">
              <ShieldAlert className="w-5 h-5 shrink-0 mt-0.5" aria-hidden="true" />
              <div className="min-w-0">
                <p className="text-sm font-bold">Exam auto-submitted due to integrity violations</p>
                <p className="text-xs mt-0.5 opacity-90">
                  The maximum warning threshold was exceeded during this attempt. Your saved answers were submitted and the logged events have been flagged for teacher review.
                </p>
              </div>
            </div>
          )}

          <StatBand className="max-sm:grid-cols-1" stats={scoreStats} items={scoreStats} />

          <Card
            title={result.assessment?.title || 'Scorecard Breakdown'}
            sub="Verified submission ledger"
            controls={
              isPublished ? (
                <Badge variant={outcome === 'pass' ? 'ok' : 'bad'}>
                  {outcome === 'pass' ? 'Qualified' : 'Needs improvement'}
                </Badge>
              ) : (
                <Badge variant="info">Submitted</Badge>
              )
            }
          >
            {!isPublished ? (
              <p className="text-sm text-ink-3">
                Your paper has been saved and submitted. Official marks, rank, and solutions will appear once faculty publishes the results.
              </p>
            ) : result.assessment?.show_solutions && result.responses?.length > 0 ? (
              <div>
                <h3 className="text-fine font-mono uppercase tracking-wider text-ink-3 mb-3">
                  Question by question
                </h3>
                <ul className="divide-y divide-hair">
                  {result.responses.map((response, i) => (
                    <li key={i} className="py-3 first:pt-0 last:pb-0 text-sm space-y-1.5">
                      <div className="flex items-center gap-3">
                        <span
                          className={`inline-flex shrink-0 items-center gap-1.5 font-semibold ${
                            response.is_correct ? 'text-ok-ink' : 'text-bad-ink'
                          }`}
                        >
                          {response.is_correct
                            ? <Check className="h-4 w-4" aria-hidden="true" />
                            : <X className="h-4 w-4" aria-hidden="true" />}
                          <span className="text-fine">{response.is_correct ? 'Correct' : 'Incorrect'}</span>
                        </span>
                        <span className="text-ink-2 font-mono tabular-nums">Q{i + 1}</span>
                        <span className="text-ink-3 ml-auto tabular-nums font-mono">
                          {Number(response.marks_awarded).toFixed(2)}
                        </span>
                      </div>
                      {response.question_text && (
                        <p className="text-xs text-ink-2"><MathText text={response.question_text} /></p>
                      )}
                      {response.explanation_text && (
                        <p className="text-micro text-ink-3 border-l-2 border-acc pl-2">
                          <MathText text={response.explanation_text} />
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="text-sm text-ink-3">
                Your paper has been graded against the official answer key. Item-by-item solutions are hidden by the
                instructor for this assessment.
              </p>
            )}
          </Card>
        </div>
      </PageShell>
    );
  }

  return (
    <PageShell embedded={embedded}>
      <div className="max-w-7xl mx-auto space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">
              EXAMINATIONS &amp; MOCK TESTS
            </p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">My Assessments</h1>
            <p className="text-body-sm text-ink-3 mt-1">
              Attempt open CBT papers, resume in-progress sessions, and review published scorecards
            </p>
          </div>
        </div>

        {loading && <SkeletonListPage rows={5} />}

        {error && (
          <EmptyState
            title="Something went wrong"
            helper={error}
            action={
              <Button variant="secondary" size="md" onClick={refresh}>
                Try again
              </Button>
            }
          />
        )}

        {!loading && !error && (
          <>
            {tests.length > 0 && (
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                {stats.map((stat) => (
                  <TestStatTile
                    key={stat.key}
                    label={stat.label}
                    value={stat.value}
                    hint={stat.hint}
                    tone={stat.tone}
                    active={statusFilter === stat.key}
                    onClick={() => {
                      setStatusFilter(stat.key);
                      setQuery('');
                    }}
                  />
                ))}
              </div>
            )}

            {tests.length > 0 && (
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="max-w-full overflow-x-auto pb-0.5">
                  <Segmented
                    ariaLabel="Filter tests by status"
                    size="sm"
                    value={statusFilter}
                    onChange={setStatusFilter}
                    options={[
                      { value: 'all', label: 'All', count: statusCounts.all },
                      { value: 'open', label: 'Open', count: statusCounts.open },
                      { value: 'upcoming', label: 'Upcoming', count: statusCounts.upcoming },
                      { value: 'completed', label: 'Completed', count: statusCounts.completed },
                    ]}
                  />
                </div>
                <div className="relative w-full sm:w-64">
                  <SearchIcon
                    className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-4"
                    aria-hidden="true"
                  />
                  <label htmlFor="tests-search" className="sr-only">Search tests by title or subject</label>
                  <input
                    id="tests-search"
                    type="search"
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="Search tests"
                    className="h-9 w-full rounded-full border border-hair bg-card pl-9 pr-3 text-sm text-ink placeholder:text-ink-4 focus:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
                  />
                </div>
              </div>
            )}

            <p className="sr-only" role="status" aria-live="polite">
              {filteredTests.length} of {tests.length} tests shown
            </p>

            {tests.length === 0 ? (
              <Card>
                <EmptyState
                  icon={GraduationIcon}
                  title="No tests assigned yet"
                  helper="New papers appear here as soon as your teacher publishes one for your batch, along with the test window, attempts and result."
                  action={
                    <Button variant="primary" size="md" onClick={() => navigate('/dashboard')}>
                      Back to dashboard
                    </Button>
                  }
                />
              </Card>
            ) : filteredTests.length === 0 ? (
              <Card>
                <EmptyState
                  icon={SearchIcon}
                  title={query.trim() ? `No tests match “${query.trim()}”` : 'Nothing in this filter'}
                  helper={
                    query.trim()
                      ? 'Try a shorter search, or clear it to see every paper assigned to your batches.'
                      : 'No test is in this state right now. Switch to All to see every paper and its result.'
                  }
                  action={
                    <Button variant="secondary" size="md" onClick={clearFilters}>
                      Clear filters
                    </Button>
                  }
                />
              </Card>
            ) : (
              <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {filteredTests.map((t) => {
                  const open = t.isOpenNow;
                  const usedUp = t.usedUp;
                  const closed = new Date(t.ends_at) < new Date() || t.status === 'closed';
                  return (
                    <article
                      key={t.id}
                      className="group relative flex flex-col rounded-card border border-hair bg-card p-5 shadow-e-card transition-all duration-200 ease-soft hover:-translate-y-0.5 hover:shadow-e-pill focus-within:-translate-y-0.5 focus-within:shadow-e-pill active:translate-y-0"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <h3 className="min-w-0 font-semibold text-ink leading-snug">
                          {t.hasResult ? (
                            <button
                              type="button"
                              onClick={() => openResult(t.id)}
                              aria-label={`View result for ${t.title}${t.my_percentage != null ? `: ${Number(t.my_percentage).toFixed(1)} percent` : ''}`}
                              className="text-left hover:text-acc-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc after:absolute after:inset-0 after:content-['']"
                            >
                              {t.title}
                              <span aria-hidden="true" className="ml-1 text-ink-4 transition-colors group-hover:text-acc-ink">›</span>
                            </button>
                          ) : (
                            t.title
                          )}
                        </h3>
                        {t.my_percentage != null ? (
                          <Badge variant={t.my_percentage >= t.passing_percent ? 'ok' : 'warn'}>
                            {Number(t.my_percentage).toFixed(1)}%
                          </Badge>
                        ) : (
                          <Badge variant={open && !usedUp ? 'info' : 'neutral'}>
                            {open && !usedUp ? 'Open' : closed ? 'Closed' : usedUp ? 'Done' : 'Upcoming'}
                          </Badge>
                        )}
                      </div>
                      {t.subject && <p className="text-xs text-ink-3 mt-1">{t.subject}</p>}
                      <dl className="text-xs text-ink-3 mt-3 space-y-1.5">
                        <div className="flex justify-between">
                          <dt>Duration</dt>
                          <dd className="text-ink tabular-nums font-mono font-semibold">{t.duration_minutes} min</dd>
                        </div>
                        <div className="flex justify-between">
                          <dt>Attempts</dt>
                          <dd className="text-ink tabular-nums font-mono font-semibold">
                            {t.attempts_used} / {t.max_attempts_per_student} used
                          </dd>
                        </div>
                        <div className="flex justify-between">
                          <dt>Opens</dt>
                          <dd className="text-ink tabular-nums font-mono">
                            {new Date(t.starts_at).toLocaleString('en-IN', {
                              day: '2-digit',
                              month: 'short',
                              hour: '2-digit',
                              minute: '2-digit',
                            })}
                          </dd>
                        </div>
                      </dl>
                      {t.my_rank != null && (
                        <p className="text-xs text-ink-2 mt-2.5 font-mono tabular-nums">
                          Rank <strong>#{t.my_rank}</strong>
                        </p>
                      )}
                      {(open && !usedUp) || t.hasResult ? (
                        <div className="relative z-card-inner mt-4 pt-3 border-t border-hair flex flex-wrap gap-2">
                          {open && !usedUp && (
                            <Button
                              variant="primary"
                              size="md"
                              onClick={() => start(t.id)}
                              disabled={starting}
                              className="focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
                            >
                              {t.attempts_used > 0 ? 'Resume / retake' : 'Start test'}
                            </Button>
                          )}
                          {t.hasResult && (
                            <Button
                              variant="secondary"
                              size="md"
                              onClick={() => openResult(t.id)}
                              className="focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
                            >
                              View result
                            </Button>
                          )}
                        </div>
                      ) : null}
                    </article>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>
    </PageShell>
  );
}
