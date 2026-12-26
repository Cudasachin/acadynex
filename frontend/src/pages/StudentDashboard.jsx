import { useState, useEffect, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { acquireSharedSocket } from '../utils/socketClient';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import Button from '../components/Button';
import Modal from '../components/Modal';
import EmptyState from '../components/EmptyState';
import { SkeletonCard, SkeletonLine } from '../components/Skeleton';
import SignedRecordingPlayer from '../components/SignedRecordingPlayer';
import StudentIDCardModal from '../components/StudentIDCardModal';
import PinnedAnnouncementBanner from '../components/PinnedAnnouncementBanner';
import Segmented from '../components/Segmented';
import { IdentityCell, MetricCell, MoneyCell, StatusCell, ScheduleCell } from '../components/data/cells';
import { tone } from '../components/data/tones';
import { SparkBar } from '../components/charts/SoftCharts';
import { fmtINR } from '../utils/money';
import { storageGet, storageSet } from '../utils/storageKeys';
import {
  PlayCircleIcon, MegaphoneIcon, PinIcon, DocumentIcon, BookStackIcon, CashIcon,
  ClockIcon, CalendarIcon, ChatIcon, TargetIcon, ChartIcon, CheckCircleIcon, LockIcon,
  CreditCardIcon,
} from '../components/Icon';
import { Radio, AlertCircle, Loader2 } from 'lucide-react';
import api from '../services/api';
import { useAuthStore } from '../stores/authStore';
import { useBatchChatUnread } from '../hooks/useBatchChatUnread';
import { useFileUrl } from '../utils/fileUrl';

function AnnouncementThumb({ src }) {
  const signed = useFileUrl(src || '');
  const href = signed || (/^https?:\/\//i.test(src || '') ? src : '');
  if (!href) return <MegaphoneIcon className="w-5 h-5" />;
  return <img src={href} alt="Thumbnail" className="w-full h-full object-cover" />;
}
import AnimatedNumber from '../components/gamify/AnimatedNumber';
import ProgressRing from '../components/gamify/ProgressRing';
import StreakCard from '../components/gamify/StreakCard';
import Celebrate, { useCelebration } from '../components/gamify/Celebrate';

// XP is derived only from real activity the dashboard can account for:
//   20 XP per completed live class + 30 XP per assessment attempted.
// Completed classes are the sum of `used_units` on non-demo enrolments (one
// credit is consumed per completed session); attempted tests come from
// `/assessments/my/tests` rows whose `attempts_used` is greater than zero.
// No XP is awarded for opening a page, and missing data adds nothing.
const XP_PER_COMPLETED_CLASS = 20;
const XP_PER_ATTEMPTED_TEST = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const IST_DAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function istDayKey(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : IST_DAY.format(date);
}

/** Real class participation in the last 30 days (the window /my-classes returns). */
function computeClassActivity(classes) {
  if (!Array.isArray(classes)) return { activeDays: null, streakDays: null };

  const joinedDays = new Set();
  for (const session of classes) {
    if (!session?.batch_is_demo && session?.my_joined_at) {
      const key = istDayKey(session.my_joined_at);
      if (key) joinedDays.add(key);
    }
  }

  const now = Date.now();
  const activeDays = [];
  for (let offset = 6; offset >= 0; offset -= 1) {
    activeDays.push(joinedDays.has(istDayKey(now - offset * DAY_MS)));
  }

  // A streak may still be alive if today's class has not happened yet, so
  // start from today when it is active and from yesterday otherwise.
  let streakDays = 0;
  let cursor = joinedDays.has(istDayKey(now)) ? 0 : 1;
  while (cursor <= 30 && joinedDays.has(istDayKey(now - cursor * DAY_MS))) {
    streakDays += 1;
    cursor += 1;
  }

  return { activeDays, streakDays };
}

// ── KPI tile ────────────────────────────────────────────────────────────────
// The tonal chip lets the eye sort the four numbers before reading them, and
// `meter` adds a quiet ratio track when the tile has a real denominator.
const KPI_CHIP_TONES = {
  acc: 'bg-acc-tint text-acc',
  ok: 'bg-ok-tint text-ok-ink',
  warn: 'bg-warn-tint text-warn-ink',
};

/** KPI tile: native button, so it is keyboard-focusable without a key handler. */
function KpiTile({
  label,
  value,
  prefix = '',
  suffix = '',
  decimals = 0,
  hint = '',
  onClick,
  icon: Icon,
  iconTone = 'acc',
  meter,
}) {
  const safeValue = Number.isFinite(Number(value)) ? Number(value) : 0;
  const readableValue = `${prefix}${safeValue.toLocaleString('en-IN', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}${suffix}`;
  const hasMeter = meter !== undefined && meter !== null && Number.isFinite(Number(meter));
  const meterPct = hasMeter ? Math.max(0, Math.min(100, Math.round(Number(meter)))) : 0;

  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={`${label}: ${readableValue}. ${hint}`.trim()}
      className="group text-left bg-card rounded-card border border-hair shadow-e-card px-4 py-4 sm:px-5 sm:py-5 transition-all duration-200 ease-soft hover:-translate-y-0.5 hover:shadow-e-pill focus-visible:-translate-y-0.5 focus-visible:shadow-e-pill active:translate-y-0 active:shadow-e-card cursor-pointer"
    >
      <p className="text-micro font-medium uppercase tracking-[0.12em] text-ink-4 font-mono truncate">
        {label}
      </p>
      <div className="mt-2 flex items-end justify-between gap-2">
        <p className="text-h2 sm:text-stat font-bold leading-none text-ink">
          <AnimatedNumber value={safeValue} prefix={prefix} suffix={suffix} decimals={decimals} />
        </p>
        {Icon && (
          <span
            className={`w-7 h-7 shrink-0 rounded-chip grid place-items-center ${KPI_CHIP_TONES[iconTone] || KPI_CHIP_TONES.acc}`}
            aria-hidden="true"
          >
            <Icon className="w-3.5 h-3.5" />
          </span>
        )}
      </div>
      {hasMeter && (
        <span className="mt-2 block h-1 w-full rounded-full bg-tiledeep overflow-hidden" aria-hidden="true">
          <span className="block h-full rounded-full bg-acc" style={{ width: `${meterPct}%` }} />
        </span>
      )}
      <p className="mt-2 flex items-center gap-1 text-micro text-ink-3">
        <span className="truncate">{hint}</span>
        <svg
          className="w-3 h-3 shrink-0 text-ink-4 group-hover:text-acc-ink transition-colors"
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
          strokeWidth="2.5"
          aria-hidden="true"
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
        </svg>
      </p>
    </button>
  );
}

function formatDate(dateStr) {
  if (!dateStr) return '';
  const d = new Date(dateStr);
  return isNaN(d.getTime())
    ? ''
    : d.toLocaleString('en-IN', {
        weekday: 'short',
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Asia/Kolkata',
      });
}

function hoursUntil(dateStr) {
  if (!dateStr) return 0;
  const d = new Date(dateStr);
  return isNaN(d.getTime()) ? 0 : (d.getTime() - Date.now()) / (1000 * 60 * 60);
}

// ── Shared time / derivation helpers ────────────────────────────────────────
// Every number below is computed from a response the page already fetches. No
// helper here opens a request, and none of them invents a value: an unknown
// stays null so the caller renders a dash instead of a fabricated zero.

function instantMs(value) {
  if (!value) return null;
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? null : t;
}

function padTwo(value) {
  return String(Math.max(0, Math.floor(Number(value) || 0))).padStart(2, '0');
}

/** hh:mm:ss (mm:ss under an hour) between now and an instant, plus the sign. */
function countdownFrom(targetMs, nowMs) {
  if (!Number.isFinite(targetMs)) return null;
  const diff = targetMs - nowMs;
  const totalSeconds = Math.floor(Math.abs(diff) / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return {
    diff,
    past: diff < 0,
    hours,
    minutes,
    seconds,
    label: hours > 0 ? `${padTwo(hours)}:${padTwo(minutes)}:${padTwo(seconds)}` : `${padTwo(minutes)}:${padTwo(seconds)}`,
  };
}

/** Compact label beside a session row: "in 2h 05m", or "in 40m" under an hour. */
function countdownLabel(count) {
  if (!count || count.past) return '—';
  if (count.hours > 0) return `in ${count.hours}h ${padTwo(count.minutes)}m`;
  return `in ${Math.max(1, count.minutes)}m`;
}

/** Whole days from now until a deadline; negative once it has passed. */
function daysUntil(value, nowMs) {
  const ms = instantMs(value);
  return ms === null ? null : Math.ceil((ms - nowMs) / DAY_MS);
}

function istTodayLabel() {
  return new Date().toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    day: '2-digit',
    month: 'short',
  });
}

function istClock(value) {
  const ms = instantMs(value);
  if (ms === null) return '—';
  return new Date(ms).toLocaleTimeString('en-IN', {
    timeZone: 'Asia/Kolkata',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

/**
 * Attendance from the window /my-classes already returns: non-demo classes that
 * have run (completed, or scheduled_at + duration in the past) counted against
 * the student's own `my_joined_at`. Cancelled sessions are left out of both
 * sides of the ratio.
 */
function computeAttendance(classes, nowMs) {
  if (!Array.isArray(classes)) return { delivered: null, attended: null, percent: null };
  let delivered = 0;
  let attended = 0;
  for (const session of classes) {
    if (!session || session.batch_is_demo || session.status === 'cancelled') continue;
    const starts = instantMs(session.scheduled_at);
    if (starts === null) continue;
    const minutes = Number(session.duration);
    const safeMinutes = Number.isFinite(minutes) && minutes >= 0 ? minutes : 60;
    const hasRun = session.status === 'completed' || starts + safeMinutes * 60 * 1000 <= nowMs;
    if (!hasRun) continue;
    delivered += 1;
    if (session.my_joined_at) attended += 1;
  }
  if (delivered === 0) return { delivered: 0, attended: 0, percent: null };
  return { delivered, attended, percent: Math.round((attended / delivered) * 100) };
}

/**
 * Marks trend from `/assessments/my/tests` — the rows already fetched for XP.
 * Only published results count (`my_percentage` is null until the teacher
 * releases them), oldest first, the last eight shown.
 */
function computeMarksTrend(tests) {
  if (!Array.isArray(tests)) return null;
  const scored = tests
    .map((t) => ({ id: t.id, title: t.title, at: instantMs(t.starts_at), percent: Number(t.my_percentage) }))
    .filter((t) => Number.isFinite(t.percent) && t.at !== null)
    .sort((a, b) => a.at - b.at);
  if (scored.length === 0) return null;
  const recent = scored.slice(-8);
  const values = recent.map((t) => Math.max(0, Math.min(100, t.percent)));
  const latest = values[values.length - 1];
  const previous = values.length > 1 ? values[values.length - 2] : null;
  return {
    points: recent,
    values,
    latest,
    average: Math.round(values.reduce((sum, v) => sum + v, 0) / values.length),
    delta: previous === null ? null : Math.round(latest - previous),
    scoredCount: scored.length,
  };
}

/**
 * Deadlines from the two sources the page already has: the pending-assignments
 * call and the test list. `severity` drives the left rail, never colour alone.
 */
function collectDueItems(assignments, tests, nowMs) {
  const items = [];

  for (const a of (Array.isArray(assignments) ? assignments : [])) {
    const dueMs = instantMs(a.due_date);
    const days = daysUntil(a.due_date, nowMs);
    const restricted = a.batch_status === 'deactivated';
    items.push({
      key: `assignment-${a.id}`,
      kind: 'assignment',
      title: a.title,
      batchName: a.batch_name,
      deadlineMs: dueMs,
      days,
      status: restricted ? 'restricted' : (dueMs !== null && dueMs < nowMs ? 'overdue' : 'pending'),
      detail: `${a.points || 0} marks`,
      href: '/dashboard/assignments',
    });
  }

  for (const t of (Array.isArray(tests) ? tests : [])) {
    const starts = instantMs(t.starts_at);
    const ends = instantMs(t.ends_at);
    const attemptsUsed = parseFloat(t.attempts_used) || 0;
    const maxAttempts = parseFloat(t.max_attempts_per_student) || 1;
    const score = Number(t.my_percentage);
    const attemptsLeft = Math.max(0, maxAttempts - attemptsUsed);

    let entry = null;
    if (t.status === 'active' && ends !== null && ends > nowMs && attemptsLeft > 0) {
      entry = {
        kind: 'test',
        status: 'open',
        deadlineMs: ends,
        days: daysUntil(t.ends_at, nowMs),
        detail: `${attemptsLeft} ${attemptsLeft === 1 ? 'attempt' : 'attempts'} left · closes ${istClock(t.ends_at)}`,
      };
    } else if (starts !== null && starts > nowMs) {
      entry = {
        kind: 'test',
        status: 'upcoming',
        deadlineMs: starts,
        days: daysUntil(t.starts_at, nowMs),
        detail: `Opens ${istClock(t.starts_at)} · ${t.question_count || 0} questions`,
      };
    } else if (attemptsUsed === 0 && (ends === null || ends <= nowMs) && !Number.isFinite(score)) {
      entry = {
        kind: 'test',
        status: 'missed',
        deadlineMs: ends,
        days: daysUntil(t.ends_at, nowMs),
        detail: 'Not attempted',
      };
    } else {
      entry = {
        kind: 'test',
        status: 'done',
        deadlineMs: starts,
        days: daysUntil(t.starts_at, nowMs),
        detail: Number.isFinite(score) ? `${Math.round(score)}% scored` : 'Awaiting release',
      };
    }

    items.push({
      key: `test-${t.id}`,
      title: t.title,
      batchName: t.batch_name,
      href: '/dashboard/tests',
      score: Number.isFinite(score) ? score : null,
      ...entry,
    });
  }

  const rank = { overdue: 0, restricted: 0, open: 1, pending: 1, missed: 2, upcoming: 3, done: 4 };
  items.sort((a, b) => {
    const bySeverity = (rank[a.status] ?? 5) - (rank[b.status] ?? 5);
    if (bySeverity !== 0) return bySeverity;
    return (a.deadlineMs ?? Number.MAX_SAFE_INTEGER) - (b.deadlineMs ?? Number.MAX_SAFE_INTEGER);
  });
  return items;
}

/**
 * Fee position from the batches the page already holds. Demo batches are left
 * out; `settled` stays null when no course price is recorded, so the ring shows
 * a dash instead of claiming 0% paid on an unpriced batch.
 */
function computeFees(batches) {
  const rows = [];
  let price = 0;
  let paid = 0;
  let pending = 0;

  for (const batch of (Array.isArray(batches) ? batches : [])) {
    if (!batch || batch.is_demo_batch) continue;
    const rowPrice = Math.max(0, parseFloat(batch.total_course_price) || 0);
    const rowPaid = Math.max(0, parseFloat(batch.paid_amount) || 0);
    const rowPending = Math.max(0, parseFloat(batch.pending_amount) || 0);
    price += rowPrice;
    paid += rowPaid;
    pending += rowPending;
    rows.push({
      id: batch.id,
      name: batch.name,
      price: rowPrice,
      paid: rowPaid,
      pending: rowPending,
      status: batch.payment_status,
    });
  }

  return {
    rows,
    price,
    paid,
    pending,
    settled: price > 0 ? Math.max(0, Math.min(100, Math.round((paid / price) * 100))) : null,
  };
}

const DUE_RAIL = {
  overdue: 'border-l-4 border-l-bad',
  restricted: 'border-l-4 border-l-bad',
  open: 'border-l-4 border-l-warn',
  pending: 'border-l-4 border-l-warn',
  missed: 'border-l-4 border-l-bad',
  upcoming: 'border-l-4 border-l-acc',
  done: 'border-l-4 border-l-hair',
};

// Severity is carried by the left rail AND the chip, and each chip pairs a
// tint with its own ink so the text stays legible in dark mode.
const DUE_CHIP = {
  overdue: 'bg-bad-tint text-bad-ink border-bad-hair',
  restricted: 'bg-bad-tint text-bad-ink border-bad-hair',
  missed: 'bg-bad-tint text-bad-ink border-bad-hair',
  open: 'bg-warn-tint text-warn-ink border-warn-hair',
  pending: 'bg-warn-tint text-warn-ink border-warn-hair',
  upcoming: 'bg-info-tint text-info-ink border-info-hair',
  done: 'bg-inset text-ink-3 border-hair',
};

const DUE_LABEL = {
  overdue: 'Overdue',
  restricted: 'Restricted',
  open: 'Open now',
  pending: 'Due',
  missed: 'Missed',
  upcoming: 'Upcoming',
  done: 'Completed',
};

const PAYMENT_TONE = {
  completed: 'ok',
  paid: 'ok',
  partial: 'warn',
  pending: 'warn',
  failed: 'neutral',
  refunded: 'neutral',
};

// ── Priority panel shell ────────────────────────────────────────────────────
// The four things a student reads in order — today, due, doing, owed — each get
// one container. They are told apart by a numbered step chip, a left rail and a
// different surface, so the sorting survives greyscale and dark mode. Tint
// chips are always paired with their own `*-ink` text, never with `text-ink`.
const PANEL_RAIL = {
  acc: 'border-l-4 border-l-acc',
  bad: 'border-l-4 border-l-bad',
  warn: 'border-l-4 border-l-warn',
  ok: 'border-l-4 border-l-ok',
  none: 'border-l-4 border-l-hair',
};

const PANEL_SURFACE = {
  raised: 'bg-card border-hairS shadow-e-pill',
  base: 'bg-card border-hair shadow-e-card',
  slab: 'bg-slab border-hair shadow-none',
};

function Panel({
  step,
  eyebrow,
  title,
  helper,
  rail = 'none',
  surface = 'base',
  icon: Icon,
  right,
  footer,
  children,
  className = '',
}) {
  return (
    <section
      aria-label={title}
      className={`min-w-0 overflow-hidden rounded-card border ${PANEL_SURFACE[surface] || PANEL_SURFACE.base} ${PANEL_RAIL[rail] || PANEL_RAIL.none} ${className}`}
    >
      <header className="flex flex-wrap items-start justify-between gap-3 px-4 pt-4 pb-3 sm:px-5">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          <span
            aria-hidden="true"
            className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full border border-acc-hair bg-acc-tint font-mono text-micro font-semibold text-acc-ink"
          >
            {String(step).padStart(2, '0')}
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-micro font-medium uppercase tracking-[0.12em] text-ink-4 font-mono">{eyebrow}</p>
            <h2 className="text-h4 font-bold text-ink tracking-tight">
              <span className="flex items-center gap-2 min-w-0">
                {Icon && <Icon className="w-4 h-4 shrink-0 text-ink-3" />}
                <span className="truncate">{title}</span>
              </span>
            </h2>
            {helper && <p className="text-body-sm text-ink-3 mt-0.5">{helper}</p>}
          </div>
        </div>
        {right && <div className="flex w-full sm:w-auto min-w-0 max-w-full items-center gap-2">{right}</div>}
      </header>
      <div className="min-w-0 px-4 pb-4 sm:px-5 sm:pb-5">{children}</div>
      {footer != null && <div className="min-w-0 border-t border-hair px-4 py-3 sm:px-5">{footer}</div>}
    </section>
  );
}

/** One tile inside the doing band: ring or sparkline plus its readout. */
// A tile is a dead end unless it can be acted on. When `onClick` is supplied it
// becomes a real button — same hover lift, focus ring and active press the
// KpiTile below uses — so a number the student wants to explore is one click
// away instead of decoration.
function MetricTile({ label, children, value, sub, toneName = 'neutral', onClick }) {
  const metric = tone(toneName);
  const interactive = typeof onClick === 'function';
  const Tag = interactive ? 'button' : 'div';
  return (
    <Tag
      type={interactive ? 'button' : undefined}
      onClick={interactive ? onClick : undefined}
      aria-label={interactive ? `${label}: ${value}. ${sub || ''}`.trim() : undefined}
      className={`rounded-card bg-card border border-hair p-4 min-w-0 text-left ${
        interactive
          ? 'group cursor-pointer transition-all duration-200 ease-soft hover:-translate-y-0.5 hover:border-acc/40 hover:shadow-e-pill focus-visible:-translate-y-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 active:translate-y-0 active:shadow-e-card'
          : ''
      }`}
    >
      <p className="text-micro font-medium uppercase tracking-[0.12em] text-ink-4 font-mono truncate flex items-center gap-1.5">
        <span className="truncate">{label}</span>
        {interactive && (
          <span
            aria-hidden="true"
            className="shrink-0 text-fine leading-none text-ink-4 opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-visible:opacity-100"
          >
            ›
          </span>
        )}
      </p>
      <div className="mt-3 flex items-center gap-3.5 min-w-0">
        {children}
        <div className="min-w-0">
          <p className={`text-h2 font-bold leading-none tabular-nums ${metric.ink}`}>{value}</p>
          {sub && <p className="text-micro text-ink-3 mt-1.5 leading-snug">{sub}</p>}
        </div>
      </div>
    </Tag>
  );
}

// ── Batch card ──────────────────────────────────────────────────────────────
function BatchCard({ batch, unreadMap, markSeen, onOpenRecordings }) {
  const navigate = useNavigate();
  const remainingUnits = Math.max(0, parseFloat(batch.remaining_units) || 0);
  const unitsLeft = Math.floor(remainingUnits);
  const isDeactivated = batch.status === 'deactivated';
  const isCompleted =
    batch.status === 'completed' ||
    (batch.end_date && new Date(batch.end_date) < new Date()) ||
    (parseFloat(batch.total_units) > 0 && parseFloat(batch.used_units) >= parseFloat(batch.total_units));
  const isOnHold =
    !batch.is_demo_batch &&
    !(batch.name != null && batch.name.toLowerCase().includes('demo')) &&
    !isCompleted &&
    (batch.access_status === 'locked' || remainingUnits < 1);
  const totalUnits = parseFloat(batch.total_units) || parseFloat(batch.total_classes) || 0;
  const totalCredits = Math.floor(totalUnits);
  const showProgress = !batch.is_demo_batch && totalUnits > 0 && !isDeactivated;
  const percentLeft = totalUnits > 0 ? Math.min(100, Math.max(0, (remainingUnits / totalUnits) * 100)) : 0;
  // `teachers` arrives on every row of the batches call the page already makes;
  // naming the mentor is the first thing a student looks for on a batch card.
  const leadTeacher = Array.isArray(batch.teachers) && batch.teachers.length > 0
    ? (batch.teachers.find((t) => t && t.name)?.name || null)
    : null;

  return (
    <div className="min-w-0 overflow-hidden flex flex-col sm:flex-row gap-4 sm:gap-5 items-start sm:items-center p-4 sm:p-5 rounded-card bg-card border border-hair shadow-e-card hover:shadow-e-pill transition-all duration-[120ms]">
      <div className="w-12 h-12 sm:w-14 sm:h-14 shrink-0 rounded-inner overflow-hidden bg-tile border border-hair flex items-center justify-center">
        <img src="/batchicon.jpeg" alt="batch" className="w-full h-full object-cover" />
      </div>

      <div className="flex-1 min-w-0 w-full">
        <div className="flex items-center gap-2 flex-wrap mb-1">
          <h4 className="font-semibold text-label-sm sm:text-base text-ink truncate max-w-full tracking-tight">{batch.name}</h4>
          {batch.is_demo_batch && (
            <span className="text-micro font-semibold px-2.5 py-0.5 rounded-full bg-acc-tint text-acc-ink border border-acc-hair shrink-0 font-mono">Demo Batch</span>
          )}
          {isDeactivated && (
            <span className="text-micro font-semibold px-2.5 py-0.5 rounded-full bg-bad-tint text-bad-ink border border-bad-hair shrink-0 font-mono">Restricted</span>
          )}
          {isCompleted && (
            <span className="text-micro font-semibold px-2.5 py-0.5 rounded-full bg-ok-tint text-ok-ink border border-ok/20 shrink-0 font-mono">Completed</span>
          )}
          {isOnHold && !isDeactivated && (
            <span className="text-micro font-semibold px-2.5 py-0.5 rounded-full bg-warn-tint text-warn-ink border border-warn/20 shrink-0 font-mono">On Hold</span>
          )}
        </div>

        <p className="text-xs text-ink-3 mb-2 font-medium">
          {(() => {
            const parts = [];
            if (batch.language) parts.push(`Course: ${batch.language}`);
            if (batch.level) parts.push(`Sub-Course: ${batch.level}`);
            return parts.join(' • ');
          })()}
        </p>

        {leadTeacher && (
          <div className="mb-2 max-w-xs">
            <IdentityCell compact name={leadTeacher} secondary="Lead teacher" seed={leadTeacher} />
          </div>
        )}

        {showProgress && !isOnHold && (
          <div className="space-y-1.5 max-w-xs mb-1">
            <div className="flex justify-between items-center text-micro font-semibold">
              <span className={unitsLeft <= 3 ? 'text-warn font-mono' : 'text-ink-3 font-mono'}>
                {unitsLeft} of {totalCredits} credits left
              </span>
              <span className="text-ink-4 text-micro font-mono tabular-nums">{Math.round(percentLeft)}%</span>
            </div>
            <div className="w-full h-2 bg-tiledeep rounded-full overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-300 ${unitsLeft <= 3 ? 'bg-warn' : 'bg-acc'}`}
                style={{ width: `${percentLeft}%` }}
              />
            </div>
          </div>
        )}

        {isDeactivated ? (
          <p className="text-xs text-bad font-medium mt-1">Account access restricted. Please contact student support.</p>
        ) : isOnHold ? (
          <p className="text-xs text-warn font-medium mt-1">Credits exhausted — renew credits to unlock upcoming classes.</p>
        ) : null}
      </div>

      <div className="flex w-full flex-col flex-wrap gap-2 sm:w-auto sm:flex-row sm:items-center shrink-0">
        {!isOnHold && !isDeactivated && batch.is_active !== false ? (
          <button
            onClick={() => { markSeen(batch.id); navigate(`/dashboard/batches/${batch.id}/chat`); }}
            className="relative flex min-h-10 w-full sm:w-auto items-center justify-center gap-1.5 px-3.5 py-2 bg-card hover:bg-tile text-ink rounded-ctrl text-xs font-semibold transition-colors border border-hair shadow-e-card cursor-pointer active:scale-[0.99]"
            title="Batch Chat"
          >
            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
              <path strokeLinecap="round" strokeLinejoin="round" d="M8.684 10.742h.01m3.999 0h.01M16.5 10.742h.01M9 16.5h.01M12 16.5h.01m3 0h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
            </svg>
            <span>Chat</span>
            {unreadMap[batch.id] > 0 && (
              <span className={`absolute -top-1 -right-1 w-4 h-4 bg-bad text-on-bad text-micro font-bold rounded-full flex items-center justify-center font-mono`}>
                {unreadMap[batch.id] > 9 ? '9+' : unreadMap[batch.id]}
              </span>
            )}
          </button>
        ) : null}

        {!isOnHold && !isDeactivated && batch.is_active !== false ? (
          <button
            onClick={() => onOpenRecordings?.(batch)}
            className="flex min-h-10 w-full sm:w-auto items-center justify-center gap-1.5 px-3.5 py-2 bg-card hover:bg-tile text-ink rounded-ctrl text-xs font-semibold transition-colors border border-hair shadow-e-card cursor-pointer active:scale-[0.99]"
            title="View Class Recordings"
          >
            <PlayCircleIcon className="w-3.5 h-3.5 text-acc-ink" />
            <span>Recordings</span>
          </button>
        ) : null}

        {isDeactivated ? (
          <button
            onClick={() => window.open('https://wa.me/918595623713?text=' + encodeURIComponent(`Hi, I need help with my restricted batch: ${batch.name}`), '_blank')}
            className="flex min-h-10 w-full sm:w-auto items-center justify-center gap-1.5 px-4 py-2 bg-acc hover:bg-acc-ink text-on-acc rounded-ctrl text-xs font-semibold transition-colors shadow-e-pill cursor-pointer active:scale-[0.99]"
          >
            Contact Help
          </button>
        ) : isOnHold ? (
          <button
            onClick={() => window.open('https://wa.me/918595623713?text=' + encodeURIComponent(`Hi, I need help with my batch on hold: ${batch.name}. My credits are exhausted.`), '_blank')}
            className={`flex min-h-10 w-full sm:w-auto items-center justify-center gap-1.5 px-4 py-2 bg-ok hover:bg-ok-ink text-on-ok rounded-ctrl text-xs font-semibold transition-colors shadow-e-pill cursor-pointer active:scale-[0.99]`}
          >
            Unlock Credits
          </button>
        ) : (
          <button
            onClick={() => navigate('/dashboard/classes')}
            className="order-first sm:order-none flex min-h-10 w-full sm:w-auto items-center justify-center gap-1.5 px-4 py-2 bg-acc hover:bg-acc-ink text-on-acc rounded-ctrl text-xs font-semibold transition-colors shadow-e-pill cursor-pointer active:scale-[0.99]"
          >
            <span>View Classes</span>
            <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2.5">
              <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 4.5L21 12m0 0l-7.5 7.5M21 12H3" />
            </svg>
          </button>
        )}
      </div>
    </div>
  );
}

// ── Notifications ───────────────────────────────────────────────────────────
function NotificationsWidget() {
  const navigate = useNavigate();
  const user = useAuthStore((state) => state.user);
  const [notifications, setNotifications] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [loading, setLoading] = useState(true);

  const fetchNotifications = async () => {
    const adminNotifications = ((await api.get('/admin/notifications')).data.notifications || [])
      .filter(n => n.type === 'assignment_feedback' || n.type === 'admin_note' || n.type === 'study_material' || n.type === 'h5p_content');
    const liveNotifications = ((await api.get('/live-classes/notifications')).data.notifications || [])
      .map(n => ({ ...n, is_global: true }));

    const seen = new Set();
    const merged = [];
    for (const n of [...adminNotifications, ...liveNotifications]) {
      if (!seen.has(n.id)) {
        seen.add(n.id);
        merged.push(n);
      }
    }
    return merged.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
  };

  useEffect(() => {
    let cancelled = false;

    const load = () => {
      fetchNotifications()
        .then(list => {
          if (cancelled) return;
          setNotifications(list);
          setUnreadCount(list.filter(n => !n.is_read).length);
        })
        .catch(() => {
          // A failed poll must not clear the notifications already on screen.
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    };

    load();
    const interval = setInterval(load, 60000);
    const { socket, release } = acquireSharedSocket();
    const onNotification = (n) => {
      console.log('Real-time notification received:', n);
      setNotifications(prev => {
        if (prev.some(p => p.id === n.id)) return prev;
        const next = [{ ...n, is_global: true }, ...prev].sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
        setUnreadCount(next.filter(x => !x.is_read).length);
        return next;
      });
      toast.success(`New Notification: ${n.title}`);
    };
    if (socket) {
      socket.on('notification', onNotification);
    }

    return () => {
      cancelled = true;
      clearInterval(interval);
      if (socket) socket.off('notification', onNotification);
      release();
    };
  }, [user?.id]);

  const markAsRead = async (n) => {
    try {
      if (n.is_global) {
        await api.post(`/live-classes/notifications/${n.id}/read`);
      } else {
        await api.put(`/admin/notifications/${n.id}/read`);
      }
      setNotifications(prev => {
        const next = prev.map(x => (x.id === n.id ? { ...x, is_read: true } : x));
        setUnreadCount(next.filter(x => !x.is_read).length);
        return next;
      });
    } catch {
      setNotifications(prev => {
        const next = prev.map(x => (x.id === n.id ? { ...x, is_read: true } : x));
        setUnreadCount(next.filter(x => !x.is_read).length);
        return next;
      });
    }
  };

  const handleClick = (n) => {
    if (!n.is_read) markAsRead(n);
    if (n.is_global) {
      navigate('/dashboard/classes');
      return;
    }
    if (n.type === 'study_material') {
      if (n.reference_id) navigate(`/dashboard/batches/${n.reference_id}/materials`);
      else navigate('/dashboard/classes');
    } else if (n.type === 'h5p_content') {
      navigate('/dashboard/h5p');
    } else if (n.type === 'assignment_feedback') {
      navigate('/dashboard/assignments');
    } else if (n.type === 'admin_note') {
      navigate('/dashboard');
    }
  };

  const getTypeIcon = (type) => {
    if (type === 'study_material') {
      return (
        <span className="w-8 h-8 rounded-full bg-acc-tint text-acc-ink flex items-center justify-center">
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253" />
          </svg>
        </span>
      );
    }
    if (type === 'h5p_content') {
      return (
        <span className="w-8 h-8 rounded-full bg-ok-tint text-ok flex items-center justify-center">
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
            <path strokeLinecap="round" strokeLinejoin="round" d="M11 4a2 2 0 114 0v1a1 1 0 001 1h3a1 1 0 011 1v3a1 1 0 01-1 1h-1a1 1 0 100 4h1a1 1 0 011 1v3a1 1 0 01-1 1h-3a1 1 0 01-1-1v-1a1 1 0 10-4 0v1a1 1 0 01-1 1H7a1 1 0 01-1-1v-3a1 1 0 00-1-1H4a1 1 0 110-4h1a1 1 0 001-1V7a1 1 0 011-1h3a1 1 0 001-1V4z" />
          </svg>
        </span>
      );
    }
    if (type === 'assignment_feedback') {
      return (
        <span className="w-8 h-8 rounded-full bg-warn-tint text-warn flex items-center justify-center">
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
            <path strokeLinecap="round" strokeLinejoin="round" d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
          </svg>
        </span>
      );
    }
    if (type === 'warning') {
      return (
        <span className="w-8 h-8 rounded-full bg-bad-tint text-bad flex items-center justify-center">
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
            <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
          </svg>
        </span>
      );
    }
    return (
      <span className="w-8 h-8 rounded-full bg-inset text-ink-3 flex items-center justify-center">
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
          <path strokeLinecap="round" strokeLinejoin="round" d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
        </svg>
      </span>
    );
  };

  if (loading || notifications.length === 0) return null;

  return (
    <Card className="p-4 sm:p-6 border border-hair border-hairS/60">
      <div className="flex items-center gap-2 mb-3">
        <svg className="w-5 h-5 text-acc-ink" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
          <path strokeLinecap="round" strokeLinejoin="round" d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9" />
        </svg>
        <h3 className="text-h5 font-bold text-ink">Notifications</h3>
        {unreadCount > 0 && (
          <span className={`bg-bad text-on-bad text-micro font-bold rounded-full px-2 py-0.5 min-w-[20px] text-center`}>{unreadCount}</span>
        )}
      </div>
      <div className="space-y-2">
        {notifications.slice(0, 5).map(n => (
          <div
            key={n.id}
            role="button"
            tabIndex={0}
            onClick={() => handleClick(n)}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                handleClick(n);
              }
            }}
            className={`flex items-start gap-2.5 p-3 rounded-inner cursor-pointer transition-all duration-200 ${n.is_read ? 'bg-inset/70 hover:bg-tile border border-hair/50' : 'bg-acc-tint border border-acc-hair hover:bg-acc-tint/80 '}`}
          >
            <span className="text-base shrink-0 mt-0.5">{getTypeIcon(n.type)}</span>
            <div className="flex-1 min-w-0">
              <p className="text-xs font-bold text-ink truncate">{n.title}</p>
              <p className="text-micro text-ink-2 line-clamp-2 mt-0.5">
                {n.message?.split(/(https?:\/\/[^\s]+)/g).map((part, i) =>
                  /^https?:\/\//.test(part) ? (
                    <a
                      key={i}
                      href={part}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-acc-ink underline break-all"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {part}
                    </a>
                  ) : part
                )}
              </p>
              <p className="text-micro text-ink-4 mt-1 font-medium">
                {new Date(n.created_at).toLocaleString('en-IN', {
                  timeZone: 'Asia/Kolkata',
                  day: '2-digit',
                  month: 'short',
                  hour: '2-digit',
                  minute: '2-digit',
                  hour12: true,
                })}
              </p>
            </div>
            {!n.is_read && <span className="w-2 h-2 bg-bad rounded-full shrink-0 mt-1 shadow-e-card" />}
          </div>
        ))}
      </div>
    </Card>
  );
}

// ── Announcements ───────────────────────────────────────────────────────────
function AnnouncementsWidget() {
  const [announcements, setAnnouncements] = useState([]);
  const [loading, setLoading] = useState(true);
  const [readIds, setReadIds] = useState(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem('read_announcements') || '[]'));
    } catch {
      return new Set();
    }
  });

  const fetchAnnouncements = async () => {
    return (await api.get('/announcements/my-announcements')).data.announcements || [];
  };

  useEffect(() => {
    let cancelled = false;
    fetchAnnouncements()
      .then(list => {
        if (!cancelled) setAnnouncements(list);
      })
      .catch(err => {
        if (!cancelled) console.error('Error fetching announcements:', err);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const markAsRead = (id) => {
    setReadIds(prev => {
      const next = new Set(prev);
      next.add(id);
      try {
        localStorage.setItem('read_announcements', JSON.stringify([...next]));
      } catch {
        // Storage can be unavailable (private mode) — the read state is cosmetic.
      }
      return next;
    });
  };

  const markAllRead = () => {
    const ids = announcements.map(a => a.id);
    setReadIds(prev => {
      const next = new Set([...prev, ...ids]);
      try {
        localStorage.setItem('read_announcements', JSON.stringify([...next]));
      } catch {
        // Storage can be unavailable (private mode) — the read state is cosmetic.
      }
      return next;
    });
  };

  const unreadCount = announcements.filter(a => !readIds.has(a.id)).length;

  if (loading) {
    return (
      <Card className="p-6">
        <h3 className="text-h4 font-bold mb-6">Announcements</h3>
        <div className="space-y-3">
          {[1, 2, 3].map(i => (
            <SkeletonLine key={i} height="h-4" width={i === 2 ? 'w-4/5' : 'w-full'} />
          ))}
        </div>
      </Card>
    );
  }

  return (
    <Card className="p-4 sm:p-6">
      <div className="flex items-center justify-between mb-4 sm:mb-6">
        <div className="flex items-center gap-2">
          <h3 className="text-h5 sm:text-lg font-bold">Announcements</h3>
          {unreadCount > 0 && (
            <span className={`bg-bad text-on-bad text-micro font-bold rounded-full px-2 py-0.5 min-w-[20px] text-center`}>{unreadCount}</span>
          )}
        </div>
        {unreadCount > 0 && (
          <button
            onClick={markAllRead}
            className="inline-flex min-h-10 items-center rounded-ctrl px-2 text-xs text-acc-ink font-bold hover:bg-tile hover:underline transition-colors cursor-pointer"
          >
            Mark all read
          </button>
        )}
      </div>
      <div className="space-y-3 sm:space-y-4">
        {announcements.length === 0 ? (
          <EmptyState
            icon={MegaphoneIcon}
            title="No announcements yet"
            helper="Announcements from your cohorts will appear here."
          />
        ) : (
          announcements.slice(0, 15).map(a => {
            const isUnread = !readIds.has(a.id);
            return (
              <div
                key={a.id}
                role="button"
                tabIndex={0}
                onClick={() => isUnread && markAsRead(a.id)}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return;
                  if (isUnread && (e.key === 'Enter' || e.key === ' ')) {
                    e.preventDefault();
                    markAsRead(a.id);
                  }
                }}
                className={`rounded-card p-3 sm:p-4 border cursor-pointer transition-all ${isUnread ? (a.priority ? 'bg-warn-tint border-warn-hair' : a.type === 'admin_note' ? 'bg-acc-tint border-acc-hair' : 'bg-acc-tint/50 border-acc-hair/60') : 'bg-inset border-transparent opacity-75'}`}
              >
                <div className="flex gap-2 sm:gap-3 mb-2">
                  <div className="w-12 h-12 bg-tile rounded-inner flex items-center justify-center shrink-0 border border-hair/50 border-hairS/50 shadow-inner overflow-hidden text-lg text-ink-3">
                    {a.type === 'admin_note' ? (
                      <PinIcon className="w-5 h-5" />
                    ) : a.thumbnail ? (
                      <AnnouncementThumb src={a.thumbnail} />
                    ) : (
                      <MegaphoneIcon className="w-5 h-5" />
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 mb-1 flex-wrap">
                      {a.priority && <p className="text-micro font-black uppercase text-warn-ink">Priority</p>}
                      {a.type === 'admin_note' && <p className="text-micro font-black uppercase text-acc-ink">Admin Note</p>}
                      {isUnread && <span className={`bg-bad text-on-bad text-micro font-bold rounded-full px-1.5 py-0.5`}>NEW</span>}
                    </div>
                    <h4 className="text-fine font-bold mb-1 truncate">{a.title}</h4>
                    <p className="text-micro text-ink-3 line-clamp-2">
                      {a.content?.split(/(https?:\/\/[^\s]+)/g).map((part, i) =>
                        /^https?:\/\//.test(part) ? (
                          <a
                            key={i}
                            href={part}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-acc-ink underline break-all"
                            onClick={(e) => e.stopPropagation()}
                          >
                            {part}
                          </a>
                        ) : part
                      )}
                    </p>
                    <p className="text-micro text-ink-3 mt-1 truncate">
                      {a.batch_name} • {new Date(a.created_at).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short' })}
                    </p>
                  </div>
                  {isUnread && <span className="w-2 h-2 bg-bad rounded-full shrink-0 mt-1 ml-1" />}
                </div>
              </div>
            );
          })
        )}
      </div>
    </Card>
  );
}

// ── 01 · What is happening today ────────────────────────────────────────────
// Same `/live-classes/my-classes` poll the old alert card ran (30s, identical
// filter). `nextUpcoming` is the first scheduled class beyond 24 hours, derived
// by the page from the class list it already holds — so a quiet day still tells
// the student when they are next on the timetable.
function TodayFocus({ nextUpcoming }) {
  const [classes, setClasses] = useState([]);
  const [loading, setLoading] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const navigate = useNavigate();

  const fetchClasses = async () => {
    return (await api.get('/live-classes/my-classes')).data.classes.filter(c => {
      if (c.status === 'live') return true;
      if (c.status !== 'scheduled') return false;
      const hours = hoursUntil(c.scheduled_at);
      return hours > -0.5 && hours < 24;
    });
  };

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetchClasses()
        .then(list => {
          if (!cancelled) setClasses(list);
        })
        .catch(err => {
          if (!cancelled) console.error('Error fetching classes:', err);
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    };
    load();
    const interval = setInterval(load, 30000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, []);

  // The countdown is presentation only: one local timer, no extra request. It
  // is mounted only while there is something to count down to.
  const hasSession = classes.length > 0 || Boolean(nextUpcoming);
  useEffect(() => {
    if (!hasSession) return undefined;
    const tick = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [hasSession]);

  if (loading) {
    return (
      <Panel step={1} eyebrow="Happening today" title="Today" rail="none" surface="raised">
        <div className="space-y-3">
          {[1, 2].map(i => (
            <SkeletonCard key={i} className="!shadow-none !border-hair !p-3" />
          ))}
        </div>
      </Panel>
    );
  }

  const primary = classes[0] || nextUpcoming || null;
  const isBeyondWindow = classes.length === 0 && Boolean(nextUpcoming);
  const startsMs = primary ? instantMs(primary.scheduled_at) : null;
  const isLive = !isBeyondWindow && primary?.status === 'live';
  const isRestricted = primary?.batch_status === 'deactivated';
  const countdown = startsMs === null ? null : countdownFrom(startsMs, nowMs);
  const isStarting = Boolean(countdown) && !countdown.past;
  const isImminent = isStarting && countdown.diff <= 60 * 60 * 1000;
  const heroRail = isRestricted ? 'warn' : (isLive || isImminent ? 'bad' : (primary ? 'acc' : 'none'));
  const approachPercent = isStarting
    ? Math.max(3, Math.min(100, Math.round(100 - (countdown.diff / DAY_MS) * 100)))
    : (isLive ? 100 : 0);
  const heroTitle = isLive
    ? 'A class is live right now'
    : (!primary ? 'No class today' : (isBeyondWindow ? 'Nothing today — next class later this week' : 'Next class in the next 24 hours'));

  return (
    <Panel
      step={1}
      eyebrow="Happening today"
      title={heroTitle}
      helper={primary
        ? `${primary.batch_name}${primary.instructor_name ? ` • with ${primary.instructor_name}` : ''}${primary.course_title ? ` • ${primary.course_title}` : ''}`
        : 'Nothing is scheduled for you in the next 24 hours'}
      rail={heroRail}
      surface="raised"
      icon={PlayCircleIcon}
      className="animate-[fadeIn_.45s_ease-out_both] motion-reduce:animate-none"
      right={(
        <span className="inline-flex items-center gap-1.5 rounded-full border border-hair bg-inset px-2.5 py-1 text-micro font-mono text-ink-3">
          <CalendarIcon className="w-3.5 h-3.5" aria-hidden="true" />
          {istTodayLabel()}
        </span>
      )}
    >
      {!primary ? (
        <EmptyState
          icon={CheckCircleIcon}
          title="Your day is clear"
          helper="No session in the next 24 hours. This is the time to close pending assignments and revise earlier classes."
          action={<Button variant="secondary" size="sm" onClick={() => navigate('/dashboard/assignments')}>Check what is due</Button>}
        />
      ) : (
        <div className="grid gap-4 lg:grid-cols-12">
          {/* What and who */}
          <div className="lg:col-span-7 min-w-0 rounded-card bg-inset border border-hair p-4">
            <div className="flex items-start gap-3">
              <span className={`w-11 h-11 shrink-0 rounded-inner flex items-center justify-center shadow-e-card ${isLive ? 'bg-bad' : isRestricted ? 'bg-tiledeep' : 'bg-acc'}`} aria-hidden="true">
                <svg className="w-5 h-5 text-white" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" />
                </svg>
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-micro font-bold uppercase tracking-[0.12em] text-acc-ink truncate">{primary.batch_name}</span>
                  {isRestricted && (
                    <span className="text-micro font-bold px-1.5 py-0.5 rounded-full bg-bad-tint text-bad-ink border border-bad-hair">RESTRICTED</span>
                  )}
                  {isLive && (
                    <span className="inline-flex items-center gap-1.5 text-micro font-bold px-1.5 py-0.5 rounded-full bg-bad-tint text-bad-ink border border-bad-hair">
                      <span className="relative flex h-1.5 w-1.5">
                        <span className="animate-ping motion-reduce:animate-none absolute inline-flex h-full w-full rounded-full bg-bad opacity-75" />
                        <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-bad" />
                      </span>
                      LIVE NOW
                    </span>
                  )}
                </div>
                <h3 className="text-h5 font-bold text-ink truncate mt-0.5">{primary.title}</h3>
                <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
                  <span className="inline-flex items-center gap-1.5 text-micro text-ink-3">
                    <ClockIcon className="w-3.5 h-3.5 text-ink-4" aria-hidden="true" />
                    {istClock(primary.scheduled_at)}
                    {Number.isFinite(Number(primary.duration)) && primary.duration ? ` • ${primary.duration} min` : ''}
                  </span>
                  <ScheduleCell value={primary.scheduled_at} />
                  {primary.instructor_name && (
                    <IdentityCell compact name={primary.instructor_name} secondary="Teacher" seed={primary.instructor_name} />
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2 mt-4">
                  {isRestricted ? (
                    <button
                      onClick={() => window.open('https://wa.me/918595623713?text=' + encodeURIComponent(`Hi, I need help with restricted class: ${primary.title} in batch ${primary.batch_name}`), '_blank')}
                      className="inline-flex min-h-10 items-center gap-1.5 rounded-ctrl border border-bad-hair bg-card px-3.5 text-micro font-bold uppercase tracking-widest text-bad-ink hover:bg-bad-tint transition-colors cursor-pointer active:scale-[0.99]"
                    >
                      <LockIcon className="w-3.5 h-3.5" aria-hidden="true" />
                      Get it unlocked
                    </button>
                  ) : (
                    <>
                      <button
                        onClick={() => navigate(`/dashboard/classes?id=${primary.id}`)}
                        className={`inline-flex min-h-10 items-center gap-1 rounded-ctrl px-4 text-micro font-bold uppercase tracking-widest transition-colors cursor-pointer active:scale-[0.99] ${
                          isLive
                            ? 'bg-acc hover:bg-acc-ink text-on-acc shadow-e-pill'
                            : 'bg-card border border-hair text-acc-ink hover:bg-inset'
                        }`}
                      >
                        {isLive ? 'Join now →' : 'Open class'}
                      </button>
                      <button
                        onClick={() => navigate(`/dashboard/batches/${primary.batch_id}/chat`)}
                        className="inline-flex min-h-10 items-center gap-1.5 rounded-ctrl border border-hair bg-card px-3 text-micro font-bold uppercase tracking-widest text-ink-2 hover:bg-inset transition-colors cursor-pointer active:scale-[0.99]"
                      >
                        <ChatIcon className="w-3.5 h-3.5" aria-hidden="true" />
                        Ask in chat
                      </button>
                    </>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Countdown */}
          <div className="lg:col-span-5 min-w-0 rounded-card bg-card border border-hair p-4 flex flex-col justify-between gap-3">
            <div className="min-w-0">
              <p className="text-micro font-medium uppercase tracking-[0.12em] text-ink-4 font-mono">
                {isLive ? 'Running now' : (isStarting ? (isImminent ? 'Starting in' : 'Counts down to start') : 'Scheduled time has passed')}
              </p>
              {countdown && (
                <div className="mt-2 flex items-end gap-1.5 min-w-0">
                  {[
                    { unit: 'hrs', value: countdown.hours },
                    { unit: 'min', value: countdown.minutes },
                    { unit: 'sec', value: countdown.seconds },
                  ].map((part) => (
                    <div key={part.unit} className="min-w-0 flex-1 rounded-ctrl border border-hair bg-inset px-1.5 sm:px-2 py-1.5 text-center">
                      <p className={`font-mono text-h3 sm:text-h2 font-bold leading-none tabular-nums ${isLive ? 'text-bad-ink' : 'text-ink'}`}>
                        {padTwo(part.value)}
                      </p>
                      <p className="mt-1 text-micro font-mono uppercase tracking-[0.12em] text-ink-4">{part.unit}</p>
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div>
              <div className="w-full h-2 bg-tiledeep rounded-full overflow-hidden" aria-hidden="true">
                <div
                  className={`h-full rounded-full transition-[width] duration-700 ease-soft motion-reduce:transition-none ${isLive ? 'bg-bad' : 'bg-acc'}`}
                  style={{ width: `${approachPercent}%` }}
                />
              </div>
              <p className="mt-2 text-micro text-ink-3">
                {isLive
                  ? 'Joining still counts towards your attendance for this session.'
                  : (isStarting
                    ? `Doors open a few minutes before ${istClock(primary.scheduled_at)} IST.`
                    : 'Check the recordings tab if you missed it.')}
              </p>
            </div>
          </div>
        </div>
      )}

      {classes.length > 1 && (
        <div className="mt-4">
          <p className="text-micro font-medium uppercase tracking-[0.12em] text-ink-4 font-mono">
            Also in the next 24 hours
          </p>
          <div className="mt-2 grid min-w-0 gap-2 sm:grid-cols-2">
            {classes.slice(1, 3).map(cls => {
              const rowLive = cls.status === 'live';
              const rowRestricted = cls.batch_status === 'deactivated';
              const rowCount = countdownFrom(instantMs(cls.scheduled_at), nowMs);
              return (
                <button
                  key={cls.id}
                  type="button"
                  onClick={() => navigate(`/dashboard/classes?id=${cls.id}`)}
                  className={`group flex w-full min-w-0 overflow-hidden items-center gap-2.5 sm:gap-3 text-left rounded-card border bg-inset/70 hover:bg-tile/80 p-3 transition-colors cursor-pointer active:scale-[0.995] ${rowRestricted ? 'border-hairS/60 opacity-75' : rowLive ? 'border-bad-hair' : 'border-hair/60'}`}
                >
                  <div className="shrink-0">
                    <ScheduleCell value={cls.scheduled_at} />
                  </div>
                  <span className="min-w-0 flex-1 overflow-hidden">
                    <span className="block text-micro font-bold uppercase tracking-[0.12em] text-acc-ink truncate">{cls.batch_name}</span>
                    <span className="block text-label-sm font-semibold text-ink truncate">{cls.title}</span>
                  </span>
                  <span className={`shrink-0 whitespace-nowrap text-micro font-mono tabular-nums ${rowLive ? 'text-bad-ink font-bold' : 'text-ink-4'}`}>
                    {rowRestricted ? 'Locked' : (rowLive ? 'Live' : (rowCount && !rowCount.past ? countdownLabel(rowCount) : '—'))}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </Panel>
  );
}

// ── 02 · What is due ────────────────────────────────────────────────────────
// Assignments keep their own `/assignments/my-assignments?status=pending` call
// exactly as before. The tests arriving as `items` come from the page's
// existing `/assessments/my/tests` fetch, so one list shows every deadline the
// student has to meet without adding a request.
function DueBoard({ tests, testsSettled }) {
  const [assignments, setAssignments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('all');
  const [nowMs] = useState(() => Date.now());
  const navigate = useNavigate();

  const fetchAssignments = async () => {
    return (await api.get('/assignments/my-assignments?status=pending')).data.assignments || [];
  };

  useEffect(() => {
    let cancelled = false;
    fetchAssignments()
      .then(list => {
        if (!cancelled) setAssignments(list);
      })
      .catch(err => {
        if (!cancelled) console.error('Error fetching assignments:', err);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  if (loading) {
    return (
      <Panel step={2} eyebrow="What is due" title="Deadlines" rail="none">
        <div className="space-y-3">
          {[1, 2, 3].map(i => (
            <SkeletonLine key={i} height="h-12" className="rounded-inner" />
          ))}
        </div>
      </Panel>
    );
  }

  const items = collectDueItems(assignments, tests, nowMs);
  const assignmentItems = items.filter((item) => item.kind === 'assignment');
  const testItems = items.filter((item) => item.kind === 'test');
  const openItems = items.filter((item) => item.status !== 'done');
  const overdueCount = items.filter((item) => item.status === 'overdue' || item.status === 'missed').length;
  const visible = filter === 'assignments'
    ? assignmentItems
    : (filter === 'tests' ? testItems : items);
  const dueRail = overdueCount > 0 ? 'bad' : (openItems.length > 0 ? 'warn' : 'ok');

  return (
    <Panel
      step={2}
      eyebrow="What is due"
      title="Deadlines"
      helper={openItems.length === 0
        ? 'Nothing is waiting on you right now'
        : `${openItems.length} open${overdueCount > 0 ? ` • ${overdueCount} past due` : ''}`}
      rail={dueRail}
      icon={ClockIcon}
      className="h-full"
      right={(
        <Segmented
          ariaLabel="Filter deadlines"
          size="sm"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: 'All', count: items.length },
            { value: 'assignments', label: 'Assignments', count: assignmentItems.length },
            { value: 'tests', label: 'Tests', count: testItems.length },
          ]}
        />
      )}
      footer={(
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" onClick={() => navigate('/dashboard/assignments')}>
            All assignments
          </Button>
          <Button variant="secondary" size="sm" onClick={() => navigate('/dashboard/tests')}>
            All tests
          </Button>
          {testsSettled && testItems.length === 0 && (
            <span className="ml-auto text-micro text-ink-4">No test window is open for your batches</span>
          )}
        </div>
      )}
    >
      {visible.length === 0 ? (
        <EmptyState
          icon={CheckCircleIcon}
          title={filter === 'tests' ? 'No tests to show' : (filter === 'assignments' ? 'No assignments pending' : 'All caught up')}
          helper={filter === 'all'
            ? 'New assignment and test deadlines from your batches land here first.'
            : 'Switch the filter to see the other kind of deadline.'}
        />
      ) : (
        <ul className="space-y-2.5">
          {visible.slice(0, 6).map((item) => {
            const chipClass = DUE_CHIP[item.status] || DUE_CHIP.pending;
            const daysLabel = item.days === null
              ? '—'
              : (item.status === 'done'
                ? 'Submitted'
                : (item.days < 0
                  ? `${Math.abs(item.days)}d overdue`
                  : (item.days === 0 ? 'Today' : (item.days === 1 ? 'Tomorrow' : `in ${item.days} days`))));
            const urgency = item.days === null
              ? 0
              : Math.max(0, Math.min(100, 100 - (Math.min(14, Math.max(0, item.days)) / 14) * 100));

            return (
              <li key={item.key}>
                <button
                  type="button"
                  onClick={() => navigate(item.href)}
                  aria-label={`${item.title} in ${item.batchName}: ${daysLabel}`}
                  className={`w-full min-w-0 overflow-hidden text-left rounded-card border border-hair/60 bg-inset/70 hover:bg-tile/80 transition-colors p-3.5 cursor-pointer active:scale-[0.995] ${DUE_RAIL[item.status] || 'border-l-4 border-l-acc'}`}
                >
                  <div className="flex items-start justify-between gap-2.5 sm:gap-3 min-w-0">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap mb-1">
                        <span className={`inline-flex items-center gap-1 text-micro font-bold uppercase tracking-wider px-2 py-0.5 rounded-full border ${chipClass}`}>
                          {item.kind === 'test'
                            ? <TargetIcon className="w-3 h-3" aria-hidden="true" />
                            : <DocumentIcon className="w-3 h-3" aria-hidden="true" />}
                          {DUE_LABEL[item.status] || 'Due'}
                        </span>
                        <span className="text-micro font-bold uppercase tracking-[0.12em] text-acc-ink truncate">{item.batchName}</span>
                      </div>
                      <p className="text-[13.5px] font-bold text-ink line-clamp-2">{item.title}</p>
                      <p className="text-micro text-ink-3 mt-1">{item.detail}</p>
                    </div>
                    <div className="shrink-0 text-right">
                      <p className={`text-micro font-bold tabular-nums ${item.status === 'overdue' || item.status === 'missed' ? 'text-bad-ink' : (item.days !== null && item.days <= 2 ? 'text-warn-ink' : 'text-ink-3')}`}>
                        {daysLabel}
                      </p>
                      {item.kind === 'test' && item.score !== null && (
                        <div className="mt-1.5 w-20">
                          <MetricCell value={item.score} unit="%" bar toneName="lilac" />
                        </div>
                      )}
                    </div>
                  </div>
                  {item.status !== 'done' && (
                    <span className="mt-2.5 block h-1 w-full rounded-full bg-tiledeep overflow-hidden" aria-hidden="true">
                      <span
                        className={`block h-full rounded-full ${item.status === 'overdue' || item.status === 'missed' ? 'bg-bad' : (item.days !== null && item.days <= 2 ? 'bg-warn' : 'bg-acc')}`}
                        style={{ width: `${urgency}%` }}
                      />
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

// ── 03 · How you are doing ──────────────────────────────────────────────────
// XP and the class streak stay on the gamified card the page already used;
// attendance, credit burn and the marks trend become three read-only gauges so
// progress is seen at a glance instead of read as a sentence.
function DoingPanel({
  xp,
  streakDays,
  activeDays,
  name,
  attendance,
  marks,
  creditTotals,
  ringPercent,
  classesCompleted,
  testsTaken,
  activeBatches,
  ready,
}) {
  const navigate = useNavigate();

  if (!ready) {
    return (
      <Panel step={3} eyebrow="How you are doing" title="Progress" rail="none" surface="slab">
        <div className="space-y-3">
          {[1, 2].map(i => (
            <SkeletonCard key={i} className="!shadow-none !border-hair !p-3" />
          ))}
        </div>
      </Panel>
    );
  }

  return (
    <Panel
      step={3}
      eyebrow="How you are doing"
      title="Your progress"
      helper="Attendance, credits and marks, from your own classes and results"
      rail="acc"
      surface="slab"
      icon={ChartIcon}
      className="h-full"
    >
      <div className="space-y-3.5">
        <StreakCard xp={xp} streakDays={streakDays} activeDays={activeDays} name={name} />

        {/* Two columns, not three: this panel lives in the right rail (~500px),
            where a third column leaves each tile about 150px — narrower than a
            68px ring plus its label, so the row pushed past the panel edge.
            Marks trend spans the full width instead, which also gives the
            sparkline room to breathe. */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <MetricTile
            label="Attendance"
            toneName="ok"
            value={attendance.percent === null ? '—' : `${attendance.percent}%`}
            sub={attendance.delivered === null
              ? 'Loading your class history'
              : (attendance.delivered === 0
                ? 'No class has run yet'
                : `${attendance.attended} of ${attendance.delivered} classes joined`)}
            onClick={() => navigate('/dashboard/attendance-qr')}
          >
            <ProgressRing
              value={attendance.percent ?? 0}
              size={68}
              stroke={8}
              tone="ok"
              ariaLabel={attendance.percent === null
                ? 'Attendance not available yet'
                : `Attendance: ${attendance.percent} percent of classes joined`}
            />
          </MetricTile>

          <MetricTile
            label="Credits used"
            toneName="info"
            value={ringPercent === null ? '—' : `${ringPercent}%`}
            sub={creditTotals.total > 0
              ? `${Math.round(creditTotals.used)} of ${Math.round(creditTotals.total)} credits • ${Math.round(creditTotals.remaining)} left`
              : 'No credit plan yet'}
            onClick={() => navigate('/dashboard/classes')}
          >
            <ProgressRing
              value={ringPercent ?? 0}
              size={68}
              stroke={8}
              tone="info"
              ariaLabel={ringPercent === null
                ? 'Credits not allocated yet'
                : `Credits used: ${ringPercent} percent`}
            />
          </MetricTile>

          <div className="rounded-card bg-card border border-hair p-4 min-w-0 sm:col-span-2">
            <p className="text-micro font-medium uppercase tracking-[0.12em] text-ink-4 font-mono truncate">Marks trend</p>
            {marks ? (
              <>
                <div className="mt-2.5 flex items-end gap-3">
                  <p className={`text-h2 font-bold leading-none tabular-nums ${tone('lilac').ink}`}>{marks.latest}%</p>
                  {marks.delta !== null && (
                    <span className={`text-micro font-mono tabular-nums ${marks.delta >= 0 ? 'text-ok-ink' : 'text-bad-ink'}`}>
                      {marks.delta >= 0 ? `▲ ${marks.delta}` : `▼ ${Math.abs(marks.delta)}`} vs last
                    </span>
                  )}
                </div>
                <SparkBar values={marks.values} height={38} tone="acc" className="mt-2.5 w-full justify-between" />
                <p className="text-micro text-ink-3 mt-2 leading-snug">
                  Avg {marks.average}% across {marks.scoredCount} published {marks.scoredCount === 1 ? 'result' : 'results'}
                </p>
                <button
                  type="button"
                  onClick={() => navigate('/dashboard/tests')}
                  className="mt-2 inline-flex items-center gap-1 rounded text-micro font-semibold text-acc hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
                >
                  See all results <span aria-hidden="true">›</span>
                </button>
              </>
            ) : (
              <div className="mt-3">
                <p className="text-h2 font-bold leading-none text-ink-4">—</p>
                <p className="text-micro text-ink-3 mt-2 leading-snug">Marks appear here once your teacher publishes a result.</p>
              </div>
            )}
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <KpiTile
            label="Classes completed"
            value={classesCompleted}
            hint={`${activeBatches} active ${activeBatches === 1 ? 'batch' : 'batches'}`}
            icon={PlayCircleIcon}
            onClick={() => navigate('/dashboard/classes')}
          />
          <KpiTile
            label="Tests attempted"
            value={testsTaken === null ? 0 : testsTaken}
            hint={testsTaken === null ? 'Loading test history' : 'Assessments you have opened'}
            icon={DocumentIcon}
            iconTone="acc"
            onClick={() => navigate('/dashboard/tests')}
          />
        </div>

        {creditTotals.remaining < 1 && creditTotals.total > 0 && (
          <div className="flex items-start gap-2.5 rounded-card border border-hair border-l-4 border-l-warn bg-inset/70 p-3.5">
            <BookStackIcon className="w-4 h-4 shrink-0 mt-0.5 text-warn-ink" />
            <p className="text-fine text-ink-2">
              <span className="font-bold text-ink">Credits are running out.</span> You have {Math.round(creditTotals.remaining)} left
              across your batches — upcoming classes will lock until credits are renewed.
            </p>
          </div>
        )}
      </div>
    </Panel>
  );
}

// ── 04 · What you owe ───────────────────────────────────────────────────────
// Money is the one panel a student should never have to hunt for: the balance,
// how much of the course price is already paid, and which batch is holding the
// due — all from the batches call the page already makes.
function FeePanel({ fees, loading }) {
  const navigate = useNavigate();

  if (loading) {
    return (
      <Panel step={4} eyebrow="What you owe" title="Fee status" rail="none" surface="base">
        <div className="space-y-3">
          <SkeletonLine height="h-12" className="rounded-inner" />
          <SkeletonLine height="h-10" width="w-2/3" className="rounded-inner" />
        </div>
      </Panel>
    );
  }

  const hasBalance = fees.pending > 0;
  const rows = fees.rows.filter((row) => row.price > 0 || row.pending > 0 || row.paid > 0);

  return (
    <Panel
      step={4}
      eyebrow="What you owe"
      title="Fee status"
      helper={rows.length === 0
        ? 'No fee record is attached to your batches yet'
        : `${rows.length} ${rows.length === 1 ? 'batch' : 'batches'} on your fee sheet`}
      rail={hasBalance ? 'warn' : 'ok'}
      surface="base"
      icon={CashIcon}
      right={(
        <Button variant="secondary" size="sm" onClick={() => navigate('/dashboard/my-payments')}>
          Payment history
        </Button>
      )}
    >
      <div className="grid gap-4 lg:grid-cols-12">
        <div className="lg:col-span-4 min-w-0 rounded-card bg-inset border border-hair p-4 flex flex-wrap sm:flex-nowrap items-center gap-4">
          <ProgressRing
            value={fees.settled ?? 0}
            size={84}
            stroke={9}
            tone="warn"
            ariaLabel={fees.settled === null
              ? 'Course price not recorded yet'
              : `Fees paid: ${fees.settled} percent of the course price`}
          />
          <div className="min-w-0">
            <p className="text-micro font-medium uppercase tracking-[0.12em] text-ink-4 font-mono">
              {hasBalance ? 'Outstanding' : 'Balance'}
            </p>
            <p className={`text-h2 sm:text-stat font-bold leading-none tabular-nums mt-1 ${hasBalance ? 'text-warn-ink' : 'text-ok-ink'}`}>
              {fmtINR(fees.pending)}
            </p>
            <p className="text-micro text-ink-3 mt-1.5 leading-snug">
              {fmtINR(fees.paid)} paid {fees.price > 0 ? `of ${fmtINR(fees.price)}` : ''}
            </p>
          </div>
        </div>

        <div className="lg:col-span-8 min-w-0">
          {rows.length === 0 ? (
            <EmptyState
              icon={CheckCircleIcon}
              title="Nothing pending"
              helper="Your batches do not carry a fee balance. Receipts are available in payment history."
            />
          ) : (
            <ul className="space-y-2">
              {rows.map((row) => {
                const paidPct = row.price > 0 ? Math.max(0, Math.min(100, Math.round((row.paid / row.price) * 100))) : 0;
                const rowDue = row.pending > 0;
                return (
                  <li
                    key={row.id}
                    className={`rounded-card border border-hair/60 bg-inset/70 p-3.5 ${rowDue ? 'border-l-4 border-l-warn' : 'border-l-4 border-l-ok'}`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-label-sm font-bold text-ink truncate">{row.name}</p>
                        <div className="mt-1 flex items-center gap-2.5 flex-wrap">
                          <StatusCell
                            label={row.status ? String(row.status) : 'No status set'}
                            toneName={PAYMENT_TONE[row.status] || 'neutral'}
                          />
                          <span className="text-micro text-ink-4 font-mono">{paidPct}% paid</span>
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <p className="text-micro font-medium uppercase tracking-[0.12em] text-ink-4 font-mono">Due</p>
                        <div className="mt-0.5"><MoneyCell value={row.pending} outstanding={rowDue} /></div>
                        <p className="text-micro text-ink-4 mt-0.5">of {fmtINR(row.price)}</p>
                      </div>
                    </div>
                    <div className="mt-2.5 h-1.5 w-full rounded-full bg-tiledeep overflow-hidden" aria-hidden="true">
                      <div className={`h-full rounded-full ${rowDue ? 'bg-warn' : 'bg-ok'}`} style={{ width: `${rowDue ? paidPct : 100}%` }} />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}

          {hasBalance && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Button size="sm" onClick={() => navigate('/dashboard/my-payments')}>Pay now</Button>
              <button
                onClick={() => window.open('https://wa.me/918595623713?text=' + encodeURIComponent('Hi, I need help with my pending fees.'), '_blank')}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-ctrl border border-hair bg-card px-3 text-micro font-bold uppercase tracking-widest text-ink-2 hover:bg-inset transition-colors cursor-pointer active:scale-[0.99]"
              >
                Ask about a plan
              </button>
              <p className="text-micro text-ink-4">Payments open the payment page — nothing is charged from this screen.</p>
            </div>
          )}
        </div>
      </div>
    </Panel>
  );
}

// ── Student dashboard ───────────────────────────────────────────────────────
export default function StudentDashboard() {
  const navigate = useNavigate();
  const user = useAuthStore((state) => state.user);
  const [batches, setBatches] = useState([]);
  const [loadingBatches, setLoadingBatches] = useState(true);
  const [batchesReady, setBatchesReady] = useState(false);
  const [showIdCard, setShowIdCard] = useState(false);
  const [recordingsBatch, setRecordingsBatch] = useState(null);
  const [recordings, setRecordings] = useState([]);
  const [loadingRecordings, setLoadingRecordings] = useState(false);
  const [tests, setTests] = useState(null);
  const [classSessions, setClassSessions] = useState(null);
  const [gamifySettled, setGamifySettled] = useState(false);
  // One timestamp per mount for the deadline/attendance maths, so nothing here
  // reads the clock during render.
  const [pageNowMs] = useState(() => Date.now());
  const socketRef = useRef(null);
  const achievementCheckedRef = useRef(false);
  const celebrate = useCelebration();

  const openRecordings = async (batch) => {
    setRecordingsBatch(batch);
    setLoadingRecordings(true);
    try {
      const res = await api.get(`/recordings/batch/${batch.id}`);
      setRecordings(res.data.recordings || []);
    } catch {
      toast.error('Failed to load recordings');
    } finally {
      setLoadingRecordings(false);
    }
  };

  const batchIds = batches.map(b => b.id);
  const { unreadMap, markSeen } = useBatchChatUnread(batchIds);

  const fetchBatches = async (userId) => {
    return (await api.get(`/batches/student/${userId}/batches`)).data.batches || [];
  };

  useEffect(() => {
    if (!user?.id) return;
    const userId = user.id;
    let cancelled = false;

    const load = () => {
      fetchBatches(userId)
        .then(list => {
          if (!cancelled) {
            setBatches(list);
            setBatchesReady(true);
          }
        })
        .catch(() => {
          if (!cancelled) toast.error('Failed to load batches');
        })
        .finally(() => {
          if (!cancelled) setLoadingBatches(false);
        });
    };

    load();

    const { socket, release } = acquireSharedSocket();
    const onUnitsUpdated = ({ batch_id, class_id }) => {
      console.log(`📡 units-updated received — batch ${batch_id}, class ${class_id}. Refreshing batches...`);
      load();
    };
    const onBatchRemoved = ({ batch_id }) => {
      console.log(`📡 batch-removed received — batch ${batch_id}. Refreshing batches...`);
      load();
    };
    if (socket) {
      socketRef.current = socket;
      socket.on('units-updated', onUnitsUpdated);
      socket.on('batch-removed', onBatchRemoved);
    }

    const interval = setInterval(load, 300 * 1000);
    return () => {
      cancelled = true;
      if (socket) {
        socket.off('units-updated', onUnitsUpdated);
        socket.off('batch-removed', onBatchRemoved);
      }
      release();
      socketRef.current = null;
      clearInterval(interval);
    };
  }, [user?.id]);

  // The activity behind XP/streak: tests attempted and class joins. Both are
  // real, existing student endpoints; a failed call leaves that slice unknown
  // instead of turning it into a zero.
  useEffect(() => {
    if (!user?.id) return undefined;
    let cancelled = false;

    Promise.allSettled([
      api.get('/assessments/my/tests'),
      api.get('/live-classes/my-classes'),
    ]).then(([testsResult, classesResult]) => {
      if (cancelled) return;
      if (testsResult.status === 'fulfilled') {
        setTests(testsResult.value?.data?.tests || []);
      }
      if (classesResult.status === 'fulfilled') {
        setClassSessions(classesResult.value?.data?.classes || []);
      }
      setGamifySettled(true);
    });

    return () => {
      cancelled = true;
    };
  }, [user?.id]);

  const activeBatches = batches.filter(
    (batch) => !batch.is_demo_batch && batch.status === 'active' && batch.is_active !== false
  ).length;
  const classesCompleted = Math.round(
    batches.reduce(
      (sum, batch) => sum + (batch.is_demo_batch ? 0 : Math.max(0, parseFloat(batch.used_units) || 0)),
      0
    )
  );
  const testsTaken = tests === null
    ? null
    : tests.filter((test) => (parseFloat(test.attempts_used) || 0) > 0).length;
  const xp = classesCompleted * XP_PER_COMPLETED_CLASS + (testsTaken || 0) * XP_PER_ATTEMPTED_TEST;

  const creditTotals = batches.reduce((totals, batch) => {
    if (batch.is_demo_batch) return totals;
    const total = parseFloat(batch.total_units) || 0;
    if (total > 0) {
      totals.total += total;
      totals.used += Math.min(total, Math.max(0, parseFloat(batch.used_units) || 0));
    }
    totals.remaining += Math.max(0, parseFloat(batch.remaining_units) || 0);
    totals.pending += Math.max(0, parseFloat(batch.pending_amount) || 0);
    return totals;
  }, { total: 0, used: 0, remaining: 0, pending: 0 });

  const ringPercent = creditTotals.total > 0
    ? Math.min(100, Math.max(0, Math.round((creditTotals.used / creditTotals.total) * 100)))
    : null;
  const { activeDays, streakDays } = computeClassActivity(classSessions);
  const dashboardStatsReady = batchesReady && gamifySettled;

  // Everything below is derived from the responses already in state — none of it
  // opens a request, and each derivation returns null (never a zero) when its
  // source has not arrived.
  const attendance = computeAttendance(classSessions, pageNowMs);
  const marks = computeMarksTrend(tests);
  const fees = computeFees(batches);
  const nextUpcoming = (Array.isArray(classSessions) ? classSessions : [])
    .map((session) => ({ session, starts: instantMs(session?.scheduled_at) }))
    .filter((row) => row.session
      && row.session.status === 'scheduled'
      && row.starts !== null
      && row.starts > pageNowMs)
    .sort((a, b) => a.starts - b.starts)[0]?.session ?? null;

  // One celebration per page load, and only when real XP has grown since the
  // last visit snapshot (a completed class or a newly attempted test).
  useEffect(() => {
    if (!user?.id || !dashboardStatsReady || testsTaken === null || achievementCheckedRef.current) {
      return;
    }
    achievementCheckedRef.current = true;

    const storageKey = `acadynex_gamify_seen_${user.id}`;
    let previous = null;
    try {
      previous = JSON.parse(storageGet(storageKey) || 'null');
    } catch {
      previous = null;
    }

    const previousXp = Number(previous?.xp);
    const hasNewAchievement = Boolean(previous) && Number.isFinite(previousXp) && xp > previousXp;

    try {
      storageSet(storageKey, JSON.stringify({
        xp,
        classes: classesCompleted,
        tests: testsTaken,
        at: Date.now(),
      }));
    } catch {
      // Private mode / storage full: the snapshot is optional.
    }

    if (hasNewAchievement) celebrate();
  }, [user?.id, dashboardStatsReady, testsTaken, xp, classesCompleted, celebrate]);

  return (
    <DashboardLayout>
      <Celebrate />
      <div className="max-w-7xl mx-auto space-y-6 sm:space-y-8">
        <PinnedAnnouncementBanner />

        {/* Page header */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">STUDENT PORTAL</p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">
              Welcome back, {user?.name ? user.name.split(' ')[0] : 'Student'}
            </h1>
            <p className="text-body-sm text-ink-3 mt-1">Four looks, in order: what is on today, what is due, how you are doing, what you owe</p>
          </div>
          <div className="flex w-full flex-col flex-wrap gap-2 sm:w-auto sm:flex-row sm:items-center">
            <button
              onClick={() => setShowIdCard(true)}
              className="inline-flex min-h-10 items-center justify-center gap-1.5 px-3.5 py-2 bg-card hover:bg-tile text-ink border border-hair rounded-inner text-xs font-semibold shadow-e-card transition-all active:scale-[0.98] cursor-pointer"
            >
              <CreditCardIcon className="w-3.5 h-3.5 text-acc-ink" aria-hidden="true" />
              <span>Digital ID Card</span>
            </button>
            <button
              onClick={() => navigate('/dashboard/classes')}
              className="inline-flex min-h-10 items-center justify-center gap-2 px-4 py-2 bg-acc hover:bg-acc-ink text-on-acc rounded-inner text-xs font-semibold shadow-e-card hover:shadow-e-pill transition-all active:scale-[0.98] cursor-pointer"
            >
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2.5" aria-hidden="true">
                <path strokeLinecap="round" strokeLinejoin="round" d="M14.752 11.168l-3.197-2.132A1 1 0 0010 9.87v4.263a1 1 0 001.555.832l3.197-2.132a1 1 0 000-1.664z" />
              </svg>
              <span>Go to Live Classes</span>
            </button>
          </div>
        </div>

        {/* 01 — what is happening today. Full width, above everything, with
            the join action and a live countdown. */}
        <TodayFocus nextUpcoming={nextUpcoming} />

        {/* 02 — what is due, and 03 — how you are doing. Two containers of
            different weight: the deadline list takes the wider column, the
            gauges sit on a recessed slab so the two never read as one grid of
            equal tiles. */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 sm:gap-6 animate-[fadeIn_.45s_ease-out_both] [animation-delay:70ms] motion-reduce:animate-none">
          <div className="lg:col-span-7 min-w-0">
            <DueBoard tests={tests} testsSettled={gamifySettled} />
          </div>
          <div className="lg:col-span-5 min-w-0">
            <DoingPanel
              xp={xp}
              streakDays={streakDays}
              activeDays={activeDays}
              name={user?.name}
              attendance={attendance}
              marks={marks}
              creditTotals={creditTotals}
              ringPercent={ringPercent}
              classesCompleted={classesCompleted}
              testsTaken={testsTaken}
              activeBatches={activeBatches}
              ready={dashboardStatsReady}
            />
          </div>
        </div>

        {/* 04 — what you owe: balance, how much of the course price is paid,
            and which batch is holding the due. */}
        <div className="animate-[fadeIn_.45s_ease-out_both] [animation-delay:110ms] motion-reduce:animate-none">
          <FeePanel fees={fees} loading={!batchesReady} />
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 md:gap-8 animate-[fadeIn_.45s_ease-out_both] [animation-delay:140ms] motion-reduce:animate-none">
          <section className="lg:col-span-8 min-w-0 space-y-6">
            {/* My active batches */}
            <Card className="p-5 sm:p-6" depth="raised">
              <div className="flex justify-between items-center gap-3 mb-4">
                <div className="min-w-0">
                  <h3 className="text-h4 font-bold text-ink tracking-tight">My Active Batches</h3>
                  <p className="text-xs text-ink-3 mt-0.5">1 credit is consumed per completed live class session</p>
                </div>
                <span className="shrink-0 text-xs font-semibold px-2.5 py-1 rounded-full bg-tile text-ink-2">
                  {batches.length} {batches.length === 1 ? 'Batch' : 'Batches'}
                </span>
              </div>
              {loadingBatches ? (
                <div className="space-y-3">
                  {[1, 2].map(i => (
                    <SkeletonCard key={i} className="!shadow-none !border-hair" />
                  ))}
                </div>
              ) : batches.length === 0 ? (
                <div className="text-center py-10 px-4 rounded-card bg-inset/50 border border-dashed border-hair">
                  <p className="text-sm font-medium text-ink-2 mb-2">No active batches assigned</p>
                  <p className="text-xs text-ink-4 max-w-sm mx-auto mb-4">Explore our course catalog to enroll in a batch</p>
                  <Button size="md" onClick={() => navigate('/dashboard/courses')}>Browse Courses</Button>
                </div>
              ) : (
                <div className="space-y-4">
                  {batches.map(batch => (
                    <BatchCard
                      key={batch.id}
                      batch={batch}
                      unreadMap={unreadMap}
                      markSeen={markSeen}
                      onOpenRecordings={openRecordings}
                    />
                  ))}
                </div>
              )}
            </Card>

            {/* Explore more courses */}
            <div className="p-4 sm:p-6 rounded-card bg-slab border border-hair text-ink shadow-none">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div>
                  <h3 className="text-h5 font-bold text-ink mb-1">Explore More Courses</h3>
                  <p className="text-xs text-ink-3">Discover courses and sub-courses across STEM, Coding, Competitive Exams, Commerce, and more</p>
                </div>
                <Button
                  variant="secondary"
                  size="md"
                  onClick={() => navigate('/dashboard/courses')}
                  className="shrink-0"
                >
                  Browse Catalog →
                </Button>
              </div>
            </div>

            {/* Interactive learning & materials */}
            {batches.length > 0 && (
              <Card className="p-5 sm:p-6" depth="inset">
                <h3 className="text-h4 font-bold text-ink mb-4 tracking-tight">Interactive Learning & Materials</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                  <button
                    onClick={() => navigate('/dashboard/h5p')}
                    className="flex min-h-[64px] items-center gap-3.5 p-3.5 rounded-card bg-inset/50 hover:bg-tile/70 border border-hair hover:border-acc-hair transition-all text-left group active:scale-[0.995] cursor-pointer"
                  >
                    <div className="w-10 h-10 rounded-inner bg-acc-tint text-acc-ink flex items-center justify-center shrink-0 shadow-e-card">
                      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M11 4a2 2 0 114 0v1a1 1 0 001 1h3a1 1 0 011 1v3a1 1 0 01-1 1h-1a1 1 0 100 4h1a1 1 0 011 1v3a1 1 0 01-1 1h-3a1 1 0 01-1-1v-1a1 1 0 10-4 0v1a1 1 0 01-1 1H7a1 1 0 01-1-1v-3a1 1 0 00-1-1H4a1 1 0 110-4h1a1 1 0 001-1V7a1 1 0 011-1h3a1 1 0 001-1V4z" />
                      </svg>
                    </div>
                    <div>
                      <p className="text-xs font-bold text-ink">Interactive Content</p>
                      <p className="text-micro text-acc-ink font-medium">H5P exercises & quizzes</p>
                    </div>
                  </button>
                  <button
                    onClick={() => navigate(`/dashboard/batches/${batches[0].id}/materials`)}
                    className="flex min-h-[64px] items-center gap-3.5 p-3.5 rounded-card bg-inset/50 hover:bg-tile/70 border border-hair hover:border-acc-hair transition-all text-left group active:scale-[0.995] cursor-pointer"
                  >
                    <div className="w-10 h-10 rounded-inner bg-acc-tint text-acc-ink flex items-center justify-center shrink-0 shadow-e-card">
                      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M12 6.253v13m0-13C10.832 5.477 9.246 5 7.5 5S4.168 5.477 3 6.253v13C4.168 18.477 5.754 18 7.5 18s3.332.477 4.5 1.253m0-13C13.168 5.477 14.754 5 16.5 5c1.747 0 3.332.477 4.5 1.253v13C19.832 18.477 18.247 18 16.5 18c-1.746 0-3.332.477-4.5 1.253" />
                      </svg>
                    </div>
                    <div>
                      <p className="text-xs font-bold text-ink">Study Materials</p>
                      <p className="text-micro text-acc-ink font-medium">Download PDFs & handouts</p>
                    </div>
                  </button>
                  <button
                    onClick={() => navigate('/dashboard/certificates')}
                    className="flex min-h-[64px] items-center gap-3.5 p-3.5 rounded-card bg-inset/50 hover:bg-tile/70 border border-hair hover:border-acc-hair transition-all text-left group active:scale-[0.995] cursor-pointer"
                  >
                    <div className="w-10 h-10 rounded-inner bg-acc-tint text-acc-ink flex items-center justify-center shrink-0 shadow-e-card">
                      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
                        <path strokeLinecap="round" strokeLinejoin="round" d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622C17.176 19.29 21 14.591 21 9c0-1.042-.133-2.052-.382-3.016z" />
                      </svg>
                    </div>
                    <div>
                      <p className="text-xs font-bold text-ink">Certificates</p>
                      <p className="text-micro text-acc-ink font-medium">View & verify achievements</p>
                    </div>
                  </button>
                </div>
              </Card>
            )}

          </section>

          {/* Floating support button — compact circular FAB on phones so it never covers card text */}
          <div className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] right-4 sm:bottom-6 sm:right-6 z-drawer">
            <button
              onClick={() => window.open('https://wa.me/918595623713?text=' + encodeURIComponent('Hi, I need help with my account/classes.'), '_blank')}
              title="WhatsApp / Call: +91 8595623713 · Email: business@vita-m.com"
              aria-label="Contact Support via WhatsApp (+91 8595623713)"
              className="flex h-12 w-12 sm:h-auto sm:w-auto sm:min-h-10 items-center justify-center sm:gap-2 p-0 sm:px-5 sm:py-2.5 bg-ok hover:bg-ok-ink text-on-ok rounded-full text-xs font-semibold shadow-e-float transition-all active:scale-[0.98] group cursor-pointer"
            >
              <svg className="w-5 h-5 sm:w-4 sm:h-4 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
                <path strokeLinecap="round" strokeLinejoin="round" d="M8.684 10.742h.01m3.999 0h.01M16.5 10.742h.01M9 16.5h.01M12 16.5h.01m3 0h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z" />
              </svg>
              <span className="hidden sm:inline">Contact Support · +91 8595623713</span>
              <span className="hidden sm:block w-2 h-2 rounded-full bg-white/80 shrink-0" />
            </button>
          </div>

          {/* The right rail is reading, not action: notifications first, then
              announcements. The live-class card that used to sit here is now
              the full-width TODAY panel at the top of the page, which is also
              what puts it above everything on a phone. */}
          <aside className="lg:col-span-4 min-w-0 space-y-4 sm:space-y-6">
            <NotificationsWidget />
            <AnnouncementsWidget />
          </aside>
        </div>
      </div>

      {showIdCard && (
        <StudentIDCardModal
          isOpen={showIdCard}
          onClose={() => setShowIdCard(false)}
          studentId={user?.id}
          mode="single"
        />
      )}

      {/* Class recordings */}
      <Modal
        open={!!recordingsBatch}
        onClose={() => setRecordingsBatch(null)}
        title={`Class Recordings: ${recordingsBatch?.name || 'Batch'}`}
        size="lg"
      >
        {loadingRecordings ? (
          <div className="space-y-3 py-2">
            {[1, 2].map(i => (
              <SkeletonCard key={i} className="!shadow-none !border-hair" />
            ))}
          </div>
        ) : recordings.length === 0 ? (
          <EmptyState
            icon={PlayCircleIcon}
            title="No recordings yet"
            helper="Recordings for this batch will appear here after class sessions conclude."
          />
        ) : (
          <div className="space-y-4 max-h-[70dvh] overflow-y-auto pr-1">
            {recordings.map(rec => (
              <div key={rec.id} className="p-4 rounded-card border border-hair bg-card/60 space-y-3 shadow-e-card">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1">
                  <h4 className="font-bold text-label-sm text-ink">{rec.class_title}</h4>
                  <span className="text-micro font-mono text-ink-3 shrink-0">{formatDate(rec.scheduled_at)}</span>
                </div>
                {rec.stream_url ? (
                  <SignedRecordingPlayer recording={rec} recordingId={rec.id} title={rec.class_title} enableWatermark />
                ) : (
                  <div className="p-3 rounded-inner bg-tile/40 text-xs text-ink-3">
                    {rec.status === 'recording' ? (
                      <span className="flex items-center gap-1.5 text-bad">
                        <Radio className="w-3.5 h-3.5 animate-pulse" /> This session is currently live and being recorded.
                      </span>
                    ) : rec.status === 'failed' ? (
                      <span className="flex items-center gap-1.5 text-warn">
                        <AlertCircle className="w-3.5 h-3.5" /> This recording could not be produced.
                      </span>
                    ) : (
                      <span className="flex items-center gap-1.5">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" /> Processing recording. It normally appears within a few minutes of the class ending.
                      </span>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </Modal>
    </DashboardLayout>
  );
}
