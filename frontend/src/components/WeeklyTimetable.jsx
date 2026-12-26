import { useState } from 'react';
import toast from 'react-hot-toast';
import { Radio } from 'lucide-react';
import { useAuthStore } from '../stores/authStore';
import api from '../services/api';
import Button from './Button';
import Card from './Card';
import Badge from './Badge';

/**
 * WeeklyTimetable — the week grid for live classes.
 *
 * Two views over the same data: a seven-column grid on desktop (which doubles
 * as a drag-and-drop target for rescheduling) and a tabbed single-day list on
 * mobile. Only staff may reschedule, so the drag affordances are hidden from
 * students entirely.
 *
 * A reschedule writes through the API, but the card is ALSO patched locally
 * (`overrides`) so the new slot shows immediately — the parent refreshes the
 * real list through `onClassUpdated` once the write lands.
 */

/** `HH:MM` in IST, for the slot labels. */
function formatTime(value) {
  return value
    ? new Date(value).toLocaleTimeString('en-IN', {
        timeZone: 'Asia/Kolkata',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      })
    : '';
}

/** Monday 00:00 of the week that `date` falls in. */
function startOfWeek(date) {
  const d = new Date(date);
  const day = d.getDay();
  const diff = d.getDate() - day + (day === 0 ? -6 : 1);
  const monday = new Date(d.setDate(diff));
  monday.setHours(0, 0, 0, 0);
  return monday;
}

export default function WeeklyTimetable({
  classes = [],
  onJoinClass,
  isTeacher = false,
  onRescheduleClass,
  onClassUpdated,
}) {
  const user = useAuthStore((s) => s.user);
  const canReschedule =
    !!onRescheduleClass ||
    isTeacher ||
    ['admin', 'sub_admin', 'teacher'].includes(user?.role);

  // Optimistic local patches for a reschedule that has not been refetched yet.
  const [overrides, setOverrides] = useState({});
  const [dragging, setDragging] = useState(null);
  const [dropTargetIdx, setDropTargetIdx] = useState(null);
  const [savingId, setSavingId] = useState(null);

  const mergedClasses = classes.map((c) =>
    overrides[c.id] ? { ...c, scheduled_at: overrides[c.id] } : c
  );

  const [weekStart, setWeekStart] = useState(() => startOfWeek(new Date()));
  const [selectedMobileDayIdx, setSelectedMobileDayIdx] = useState(() => {
    const day = new Date().getDay();
    return day === 0 ? 6 : day - 1;
  });

  const changeWeek = (delta) => {
    const next = new Date(weekStart);
    next.setDate(next.getDate() + delta * 7);
    setWeekStart(next);
  };

  const resetToThisWeek = () => setWeekStart(startOfWeek(new Date()));

  const weekDays = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(weekStart);
    d.setDate(d.getDate() + i);
    return d;
  });

  const todayStr = new Date().toDateString();

  const classesByDay = weekDays.map((day) => {
    const dayStart = new Date(day);
    dayStart.setHours(0, 0, 0, 0);
    const dayEnd = new Date(day);
    dayEnd.setHours(23, 59, 59, 999);
    return mergedClasses
      .filter((c) => {
        const d = new Date(c.scheduled_at);
        return d >= dayStart && d <= dayEnd;
      })
      .sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at));
  });

  const dayNames = [
    'Monday',
    'Tuesday',
    'Wednesday',
    'Thursday',
    'Friday',
    'Saturday',
    'Sunday',
  ];
  const dayShort = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

  const weekRangeLabel = () => {
    const first = weekDays[0];
    const last = weekDays[6];
    return `${first.toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
    })} – ${last.toLocaleDateString('en-IN', {
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    })}`;
  };

  const handleDragStart = (e, cls) => {
    if (!canReschedule || cls.status === 'completed' || cls.status === 'live') {
      e.preventDefault();
      return;
    }
    setDragging(cls);
    try {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(cls.id));
    } catch {
      // Some browsers refuse dataTransfer outside a real drag gesture.
    }
  };

  const handleDragEnd = () => {
    setDragging(null);
    setDropTargetIdx(null);
  };

  const handleDragOver = (e, dayIdx) => {
    if (dragging) {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      if (dropTargetIdx !== dayIdx) setDropTargetIdx(dayIdx);
    }
  };

  const handleDrop = async (e, day) => {
    e.preventDefault();
    setDropTargetIdx(null);
    const cls = dragging;
    setDragging(null);
    if (!cls) return;

    const original = new Date(cls.scheduled_at);
    const target = new Date(day);
    // Move the date only — the time of day is carried over.
    target.setHours(
      original.getHours(),
      original.getMinutes(),
      original.getSeconds(),
      0
    );
    if (original.toDateString() === target.toDateString()) return;

    const scheduledAt = target.toISOString();
    // Rescheduling moves the class, not its length: send the real duration, and
    // omit it when unknown so the backend's COALESCE keeps the stored value.
    const duration = cls.duration;

    if (onRescheduleClass) {
      await onRescheduleClass(cls, scheduledAt, target);
      return;
    }

    setSavingId(cls.id);
    try {
      // Best-effort conflict check; a failure here must not block the move.
      try {
        const { data } = await api.get('/live-classes/conflicts', {
          params: {
            batch_id: cls.batch_id,
            scheduled_at: scheduledAt,
            duration,
            exclude_id: cls.id,
            exclude_class_id: cls.id,
          },
        });
        const conflicts = data?.conflicts || [];
        if (conflicts.length > 0) {
          toast.error(
            `Schedule conflict detected with "${conflicts[0].title || 'another class'}"`
          );
          setSavingId(null);
          return;
        }
      } catch {
        // The conflict endpoint is advisory — carry on and let the write decide.
      }

      await api.put(`/live-classes/${cls.id}`, {
        title: cls.title,
        description: cls.description,
        scheduled_at: scheduledAt,
        duration,
      });

      setOverrides((prev) => ({ ...prev, [cls.id]: scheduledAt }));
      toast.success(
        `Rescheduled "${cls.title}" to ${target.toLocaleDateString('en-IN', {
          weekday: 'short',
          day: '2-digit',
          month: 'short',
        })}`
      );
      onClassUpdated?.();
    } catch (err) {
      toast.error(
        err.response?.data?.error || 'Could not reschedule class session'
      );
    } finally {
      setSavingId(null);
    }
  };

  const renderClassCard = (cls) => {
    const isLive = cls.status === 'live';
    const isCompleted = cls.status === 'completed';
    const isDraggable = canReschedule && !isLive && !isCompleted;
    const isDragging = dragging?.id === cls.id;
    const isSaving = savingId === cls.id;
    const duration = Number(cls.duration) > 0 ? Number(cls.duration) : null;
    const endTime = duration !== null
      ? new Date(new Date(cls.scheduled_at).getTime() + duration * 60000)
      : null;

    return (
      <div
        key={cls.id}
        draggable={isDraggable}
        onDragStart={(e) => handleDragStart(e, cls)}
        onDragEnd={handleDragEnd}
        title={isDraggable ? 'Drag to another day column to reschedule' : undefined}
        className={`rounded-inner border p-3 transition-all ${
          isDragging || isSaving ? 'opacity-50 scale-[0.98]' : ''
        } ${
          isDraggable ? 'cursor-grab active:cursor-grabbing' : ''
        } ${
          isLive
            ? 'border-bad bg-bad-tint/30 shadow-e-pill ring-1 ring-bad'
            : isCompleted
              ? 'border-hair bg-slab/60 opacity-80'
              : 'border-hair bg-card shadow-e-card hover:border-acc/40 hover:shadow-e-card'
        }`}
      >
        <div className="flex items-start justify-between gap-1.5 mb-1.5">
          <span className="text-micro font-mono font-bold text-ink-3 tabular-nums">
            {formatTime(cls.scheduled_at)}{endTime ? ` – ${formatTime(endTime)}` : ''}
          </span>
          <span
            className={`text-micro font-bold px-1.5 py-0.5 rounded-full uppercase tracking-wider font-mono ${
              isLive
                ? 'bg-bad text-on-acc animate-pulse motion-reduce:animate-none'
                : isCompleted
                  ? 'bg-ink-4/20 text-ink-3'
                  : 'bg-primary/10 text-primary'
            }`}
          >
            {isLive ? '● Live' : isCompleted ? 'Past' : 'Upcoming'}
          </span>
        </div>
        <p className="font-bold text-xs text-ink line-clamp-1 leading-snug">
          {cls.title}
        </p>
        <div className="text-micro text-ink-3 mt-1 flex items-center justify-between font-mono tabular-nums">
          <span className="truncate max-w-[120px]">
            {cls.batch_name || 'Cohort'}
          </span>
          <span>{duration !== null ? `${duration}m` : '—'}</span>
        </div>
        {cls.instructor_name && !isTeacher && (
          <p className="text-micro text-ink-4 mt-1 truncate">
            Teacher: {cls.instructor_name}
          </p>
        )}
        {isLive && (
          <button
            type="button"
            onClick={() => onJoinClass && onJoinClass(cls)}
            className={`w-full mt-2.5 min-h-10 py-2 px-3 rounded-ctrl bg-bad hover:bg-bad-ink text-on-bad font-bold text-xs shadow-e-card transition-all active:scale-[0.99] flex items-center justify-center gap-1.5 cursor-pointer`}
          >
            <Radio className="w-3.5 h-3.5 animate-pulse" />
            <span>{isTeacher ? 'Start / Enter Class' : 'Join Classroom'}</span>
          </button>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-3 bg-card p-3.5 rounded-inner border border-hair sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <div className="w-full px-3 py-2 bg-inset rounded-ctrl text-xs font-bold font-mono tabular-nums text-ink text-center sm:w-auto sm:min-w-[170px]">
            {weekRangeLabel()}
          </div>
          <div className="grid w-full grid-cols-3 gap-2 sm:flex sm:w-auto sm:items-center">
            <Button size="sm" variant="secondary" className="min-h-10 px-2 sm:px-4" onClick={() => changeWeek(-1)}>
              ‹ Prev Week
            </Button>
            <Button size="sm" variant="secondary" className="min-h-10 px-2 sm:px-4" onClick={() => changeWeek(1)}>
              Next Week ›
            </Button>
            <button
              type="button"
              onClick={resetToThisWeek}
              className="inline-flex min-h-10 items-center justify-center rounded-full px-2 text-micro font-semibold text-primary hover:bg-primary/10 hover:underline cursor-pointer transition-colors active:scale-[0.99] sm:ml-1"
            >
              This Week
            </button>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-xs text-ink-3">
          {canReschedule && (
            <span className="hidden lg:inline-block text-micro font-mono text-ink-4 mr-1">
              ⇄ Drag upcoming sessions to reschedule
            </span>
          )}
          <span className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-bad animate-ping motion-reduce:animate-none inline-block" />
            Live
          </span>
          <span className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-primary inline-block" />
            Upcoming
          </span>
          <span className="flex items-center gap-1">
            <span className="w-2 h-2 rounded-full bg-ink-4/40 inline-block" />
            Completed
          </span>
        </div>
      </div>

      {/* Desktop — seven columns, one per day, each a drop target. */}
      <div className="hidden md:block">
        <div className="grid grid-cols-7 gap-2.5 items-start">
          {weekDays.map((day, dayIdx) => {
            const isToday = day.toDateString() === todayStr;
            const dayClasses = classesByDay[dayIdx];
            const isDropTarget = dropTargetIdx === dayIdx;
            return (
              <div
                key={dayIdx}
                onDragOver={(e) => handleDragOver(e, dayIdx)}
                onDragLeave={() => setDropTargetIdx(null)}
                onDrop={(e) => handleDrop(e, day)}
                className={`flex flex-col rounded-inner border transition-all ${
                  isDropTarget
                    ? 'border-acc bg-acc-tint/30 ring-2 ring-acc/40'
                    : isToday
                      ? 'border-primary/40 bg-card shadow-e-card ring-1 ring-primary/20'
                      : 'border-hair bg-slab/50'
                }`}
              >
                <div
                  className={`p-2.5 text-center border-b rounded-t-xl ${
                    isToday
                      ? 'bg-primary text-on-acc font-bold'
                      : 'border-hair bg-card text-ink'
                  }`}
                >
                  <p className="text-micro uppercase tracking-wider font-mono font-semibold">
                    {dayShort[dayIdx]}
                  </p>
                  <p className="text-sm font-bold font-mono tabular-nums mt-0.5">
                    {day.getDate()}{' '}
                    {day.toLocaleDateString('en-IN', { month: 'short' })}
                  </p>
                  {isToday && (
                    <span className="inline-block text-micro bg-white/20 px-2 py-0.2 rounded-full uppercase tracking-tighter mt-1">
                      Today
                    </span>
                  )}
                </div>
                <div className="p-2 space-y-2 min-h-[220px]">
                  {dayClasses.length === 0 ? (
                    <div className="h-full flex items-center justify-center py-10 text-center text-micro text-ink-4">
                      {isDropTarget ? 'Drop here to reschedule' : 'No sessions'}
                    </div>
                  ) : (
                    dayClasses.map((cls) => renderClassCard(cls))
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Mobile — day tabs plus a single-day list. Seven compact tabs fit a
          360px phone without a horizontal scroller. */}
      <div className="block md:hidden space-y-3">
        <div className="grid grid-cols-7 gap-1">
          {weekDays.map((day, dayIdx) => {
            const isSelected = selectedMobileDayIdx === dayIdx;
            const isToday = day.toDateString() === todayStr;
            const count = classesByDay[dayIdx].length;
            return (
              <button
                key={dayIdx}
                type="button"
                onClick={() => setSelectedMobileDayIdx(dayIdx)}
                aria-pressed={isSelected}
                className={`min-h-11 px-0.5 py-1.5 rounded-ctrl text-center border transition-all cursor-pointer active:scale-[0.98] ${
                  isSelected
                    ? 'bg-primary text-on-acc border-primary shadow-e-card font-bold'
                    : isToday
                      ? 'bg-card border-primary/40 text-primary font-semibold'
                      : 'bg-card border-hair text-ink-3'
                }`}
              >
                <div className="text-micro uppercase font-mono">
                  {dayShort[dayIdx]}
                </div>
                <div className="text-xs font-bold font-mono tabular-nums mt-0.5">
                  {day.getDate()}
                </div>
                {count > 0 && (
                  <span
                    className={`inline-block text-micro px-1 rounded-full mt-0.5 font-mono tabular-nums ${
                      isSelected
                        ? 'bg-white/20 text-on-acc'
                        : 'bg-primary/10 text-primary font-bold'
                    }`}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <Card className="p-4 space-y-3">
          <div className="flex items-center justify-between border-b border-hair pb-2">
            <div>
              <h4 className="font-bold text-label-sm text-ink">
                {dayNames[selectedMobileDayIdx]}
              </h4>
              <p className="text-xs text-ink-3 font-mono tabular-nums">
                {weekDays[selectedMobileDayIdx].toLocaleDateString('en-IN', {
                  day: '2-digit',
                  month: 'long',
                  year: 'numeric',
                })}
              </p>
            </div>
            <Badge variant="neutral">
              {classesByDay[selectedMobileDayIdx].length} Class
              {classesByDay[selectedMobileDayIdx].length === 1 ? '' : 'es'}
            </Badge>
          </div>

          {classesByDay[selectedMobileDayIdx].length === 0 ? (
            <p className="py-8 text-center text-xs text-ink-4">
              No live classes scheduled for this day. Enjoy your study break!
            </p>
          ) : (
            <div className="space-y-2.5">
              {classesByDay[selectedMobileDayIdx].map((cls) =>
                renderClassCard(cls)
              )}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
