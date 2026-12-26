import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api from '../services/api';
import Card from './Card';
import Button from './Button';
import Badge from './Badge';
import EmptyState from './EmptyState';
import Select from './ui/Select';
import { CalendarIcon, PlusIcon, TrashIcon } from './Icon';

/**
 * BatchTimetableEditor — the weekly pattern behind a cohort's sessions.
 *
 * Saving replaces the pattern as a set: anything removed here is deactivated,
 * not deleted, so the sessions it already produced keep a readable parent. The
 * save response carries the conflicts the new pattern would create, which is how
 * an admin sees a double-booking *before* generating anything.
 *
 * Generation is an explicit action, never a cron. It is idempotent, so pressing
 * it twice creates nothing new.
 */

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function todayIST() {
  return new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
function addDays(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00Z');
  return new Date(d.getTime() + days * 86400000).toISOString().slice(0, 10);
}
function prettyDate(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' });
}
function prettyTime(hhmm) {
  if (!hhmm) return '—';
  const [h, m] = String(hhmm).split(':').map(Number);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const hour = h % 12 === 0 ? 12 : h % 12;
  return hour + ':' + String(m).padStart(2, '0') + ' ' + suffix;
}

const fieldClass = 'h-10 w-full rounded-inner border border-hair bg-card px-3 text-label-sm text-ink focus:outline-none focus:border-acc focus:ring-2 focus:ring-acc/25';

export default function BatchTimetableEditor({ batchId, batchStartDate, batchEndDate, onGenerated }) {
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [slots, setSlots] = useState([]);
  const [teachers, setTeachers] = useState([]);
  const [conflicts, setConflicts] = useState([]);
  const [lastGenerated, setLastGenerated] = useState(null);
  const [weeks, setWeeks] = useState(8);
  const [replaceFuture, setReplaceFuture] = useState(false);
  const [draft, setDraft] = useState({
    day_of_week: 1,
    start_time: '18:00',
    duration_minutes: 60,
    room_code: '',
    teacher_id: '',
    effective_from: batchStartDate ? String(batchStartDate).slice(0, 10) : todayIST(),
  });

  // Raise the loader when the cohort changes, during render via the
  // previous-value comparison — load() used to set it synchronously, and a
  // synchronous setState called from the effect is what set-state-in-effect
  // flags. First mount is covered by useState(true); load() is only ever
  // called from the effect below.
  const [prevBatch, setPrevBatch] = useState(batchId);
  if (batchId !== prevBatch) {
    setPrevBatch(batchId);
    setLoading(true);
  }

  const load = useCallback(() => api.get('/batches/' + batchId + '/schedule')
    .then(({ data }) => {
      setSlots(Array.isArray(data.slots) ? data.slots : []);
      setTeachers(Array.isArray(data.teachers) ? data.teachers : []);
      setLastGenerated(data.last_generated_at || null);
      if (data.batch && data.batch.start_date) {
        setDraft((d) => ({ ...d, effective_from: d.effective_from || String(data.batch.start_date).slice(0, 10) }));
      }
    })
    .catch(() => {
      toast.error('Could not load the timetable');
    })
    .finally(() => setLoading(false)), [batchId]);

  useEffect(() => { load(); }, [load]);

  const activeSlots = slots.filter((s) => s.is_active);
  const horizonEnd = lastGenerated ? String(lastGenerated).slice(0, 10) : null;
  const horizonSoon = !horizonEnd || horizonEnd < addDays(todayIST(), 14);

  const addSlot = () => {
    const from = draft.effective_from || todayIST();
    const teacherId = draft.teacher_id === '' ? null : Number(draft.teacher_id);
    const next = activeSlots.concat([{
      day_of_week: Number(draft.day_of_week),
      start_time: draft.start_time,
      duration_minutes: Number(draft.duration_minutes) || 60,
      room_code: draft.room_code ? draft.room_code.trim() : null,
      teacher_id: teacherId,
      effective_from: from,
      effective_to: null,
      is_active: true,
    }]);
    setSlots(next);
  };

  const removeSlot = (slot) => {
    setSlots((list) => list.filter((s) => s !== slot && !(slot.id && s.id === slot.id)));
  };

  const save = async () => {
    setSaving(true);
    try {
      const payload = {
        slots: slots.map((s) => ({
          id: s.id || undefined,
          day_of_week: s.day_of_week,
          start_time: s.start_time,
          duration_minutes: s.duration_minutes,
          room_code: s.room_code || null,
          teacher_id: s.teacher_id || null,
          effective_from: s.effective_from,
          effective_to: s.effective_to || null,
          is_active: s.is_active !== false,
        })),
      };
      const { data } = await api.put('/batches/' + batchId + '/schedule', payload);
      setSlots(Array.isArray(data.slots) ? data.slots.filter((s) => s.is_active) : []);
      setConflicts(Array.isArray(data.conflicts) ? data.conflicts : []);
      toast.success(data.note || 'Timetable saved');
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not save the timetable');
    } finally {
      setSaving(false);
    }
  };

  const generate = async () => {
    setGenerating(true);
    try {
      const { data } = await api.post('/batches/' + batchId + '/schedule/generate', {
        weeks,
        replace_future: replaceFuture,
      });
      toast.success(data.message || 'Sessions generated');
      setConflicts(Array.isArray(data.conflicts) ? data.conflicts : []);
      setLastGenerated(data.last_generated_at || null);
      onGenerated?.();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not generate sessions');
    } finally {
      setGenerating(false);
    }
  };

  if (loading) {
    return (
      <Card className="p-6">
        <div className="h-4 w-40 animate-pulse rounded bg-tile" />
        <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[0, 1, 2, 3].map((i) => <div key={i} className="h-16 animate-pulse rounded-inner bg-tile/70" />)}
        </div>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <Card className="p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-h5 font-semibold text-ink">Weekly timetable</h3>
            <p className="mt-1 text-fine text-ink-3">
              The pattern sessions are generated from. A cohort cannot be in two classes at once.
            </p>
          </div>
          <Badge variant={activeSlots.length ? 'accent' : 'neutral'} dot>
            {activeSlots.length} {activeSlots.length === 1 ? 'slot' : 'slots'}
          </Badge>
        </div>

        {activeSlots.length === 0 ? (
          <div className="mt-4">
            <EmptyState
              icon={CalendarIcon}
              title="No weekly pattern yet"
              helper="Add the days and times this cohort meets, then generate the sessions."
            />
          </div>
        ) : (
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {activeSlots
              .slice()
              .sort((a, b) => (a.day_of_week - b.day_of_week) || String(a.start_time).localeCompare(String(b.start_time)))
              .map((slot, index) => (
                <div key={slot.id || 'new-' + index} className="rounded-inner border border-hair bg-inset p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-mono text-micro uppercase tracking-[0.12em] text-ink-4">
                        {SHORT[slot.day_of_week]}
                      </p>
                      <p className="mt-0.5 text-[13.5px] font-semibold text-ink">{prettyTime(String(slot.start_time).slice(0, 5))}</p>
                      <p className="mt-0.5 text-micro text-ink-3">
                        {slot.duration_minutes} min{slot.room_code ? ' · ' + slot.room_code : ''}
                      </p>
                      {slot.teacher_name && (
                        <p className="mt-1 truncate text-micro text-ink-4">{slot.teacher_name}</p>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={() => removeSlot(slot)}
                      aria-label={'Remove ' + DAYS[slot.day_of_week] + ' slot'}
                      className="grid h-7 w-7 shrink-0 place-items-center rounded-ctrl text-ink-4 transition-colors hover:bg-bad-tint hover:text-bad-ink cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
                    >
                      <TrashIcon className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
          </div>
        )}

        {/* Add a slot */}
        <div className="mt-5 rounded-inner border border-hair bg-slab p-3">
          <p className="mb-2 text-micro font-mono uppercase tracking-[0.12em] text-ink-4">Add a slot</p>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-6">
            <Select
              label="Weekday"
              value={draft.day_of_week}
              onChange={(e) => setDraft({ ...draft, day_of_week: Number(e.target.value) })}
            >
              {DAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
            </Select>
            <label className="block">
              <span className="sr-only">Start time</span>
              <input
                type="time"
                value={draft.start_time}
                onChange={(e) => setDraft({ ...draft, start_time: e.target.value })}
                className={fieldClass}
              />
            </label>
            <label className="block">
              <span className="sr-only">Duration in minutes</span>
              <input
                type="number"
                min="5"
                max="600"
                step="5"
                value={draft.duration_minutes}
                onChange={(e) => setDraft({ ...draft, duration_minutes: e.target.value })}
                className={fieldClass}
                placeholder="Minutes"
              />
            </label>
            <label className="block">
              <span className="sr-only">Room</span>
              <input
                type="text"
                value={draft.room_code}
                onChange={(e) => setDraft({ ...draft, room_code: e.target.value })}
                className={fieldClass}
                placeholder="Room (optional)"
              />
            </label>
            <Select
              label="Teacher"
              value={draft.teacher_id}
              onChange={(e) => setDraft({ ...draft, teacher_id: e.target.value })}
            >
              <option value="">Batch teacher</option>
              {teachers.map((t) => <option key={t.teacher_id} value={t.teacher_id}>{t.name}</option>)}
            </Select>
            <Button type="button" variant="secondary" onClick={addSlot}>
              <PlusIcon className="h-4 w-4" /> Add
            </Button>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <Button onClick={save} disabled={saving}>
            {saving ? 'Saving…' : 'Save timetable'}
          </Button>
          <Button variant="secondary" onClick={load} disabled={saving}>Reset</Button>
        </div>
      </Card>

      <Card className="p-5 sm:p-6">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h3 className="text-h5 font-semibold text-ink">Generate sessions</h3>
            <p className="mt-1 text-fine text-ink-3">
              Creates the dated classes this cohort will hold. Safe to run twice — existing sessions are skipped.
            </p>
          </div>
          {horizonSoon ? (
            <Badge variant="warn" dot>Schedule runs out soon</Badge>
          ) : (
            <Badge variant="neutral" dot>Covered to {prettyDate(horizonEnd)}</Badge>
          )}
        </div>

        <div className="mt-4 flex flex-wrap items-end gap-3">
          <Select label="Horizon" value={weeks} onChange={(e) => setWeeks(Number(e.target.value))} wrapperClassName="w-32">
            <option value={2}>2 weeks</option>
            <option value={4}>4 weeks</option>
            <option value={8}>8 weeks</option>
            <option value={12}>12 weeks</option>
          </Select>
          <label className="flex items-center gap-2 pb-2 cursor-pointer">
            <input
              type="checkbox"
              checked={replaceFuture}
              onChange={(e) => setReplaceFuture(e.target.checked)}
              className="h-4 w-4 rounded border-hairS text-acc-ink focus:ring-acc"
            />
            <span className="text-fine text-ink-2">
              Replace untouched future sessions (use after changing the pattern)
            </span>
          </label>
          <Button onClick={generate} disabled={generating || activeSlots.length === 0} className="ml-auto">
            {generating ? 'Generating…' : 'Generate sessions'}
          </Button>
        </div>

        {batchEndDate && (
          <p className="mt-3 text-micro text-ink-4">
            Nothing is generated past the cohort end date ({prettyDate(batchEndDate)}).
          </p>
        )}

        {conflicts.length > 0 && (
          <div className="mt-4 rounded-inner border border-warn-hair bg-warn-tint p-3">
            <p className="text-fine font-semibold text-warn-ink">
              {conflicts.length} clash{conflicts.length === 1 ? '' : 'es'} in this window
            </p>
            <ul className="mt-2 space-y-1.5">
              {conflicts.slice(0, 6).map((c, i) => (
                <li key={i} className="text-micro text-warn-ink/90">
                  <span className="font-mono tabular-nums">
                    {new Date(c.starts_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}
                  </span>
                  {' — conflicts with '}
                  <span className="font-semibold">{c.with_title}</span>
                  {' (' + c.with_batch + (c.with_teacher ? ' · ' + c.with_teacher : '') + '): ' + c.reasons.join(', ')}
                </li>
              ))}
            </ul>
            {conflicts.length > 6 && (
              <p className="mt-1.5 text-micro text-warn-ink/80">and {conflicts.length - 6} more…</p>
            )}
          </div>
        )}
      </Card>
    </div>
  );
}
