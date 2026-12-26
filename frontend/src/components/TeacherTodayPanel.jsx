import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import api from '../services/api';
import Card from './Card';
import Button from './Button';
import Badge from './Badge';
import Modal from './Modal';
import EmptyState from './EmptyState';
import { CalendarIcon, ClockFilledIcon, UsersIcon, PlayCircleIcon, CheckCircleIcon } from './Icon';

/**
 * TeacherTodayPanel — the daily loop, in one place.
 *
 * "What am I teaching today, how do I start it, and who turned up." The roll
 * call opens with the whole roster marked present and the teacher taps only the
 * absentees, which is the interaction every Indian coaching product converges
 * on; ticking forty boxes before a 6pm batch means nobody ticks them.
 *
 * The sheet writes into class_participants (the store the attendance register,
 * risk engine and PTM report already read), so nothing downstream has to learn a
 * second attendance model.
 */

function istTime(value) {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
}
function istMonth(value) {
  const d = value ? new Date(value) : new Date();
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7);
}
function isPast(value) {
  const d = new Date(value);
  return !Number.isNaN(d.getTime()) && d.getTime() <= Date.now();
}

const STATUS_TONE = {
  live: 'primary',
  scheduled: 'default',
  completed: 'default',
};

export default function TeacherTodayPanel({ step = 1 }) {
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [classes, setClasses] = useState([]);

  const [sheet, setSheet] = useState({ open: false, classInfo: null, loading: false, saving: false, students: [], marks: {} });

  const load = useCallback(() => api.get('/live-classes/today')
    .then(({ data }) => setClasses(Array.isArray(data.classes) ? data.classes : []))
    .catch(() => {
      // The dashboard keeps working without today's agenda.
    })
    .finally(() => setLoading(false)), []);

  useEffect(() => { load(); }, [load]);

  const openRollCall = async (classInfo) => {
    setSheet({ open: true, classInfo, loading: true, saving: false, students: [], marks: {} });
    try {
      const [rosterRes, registerRes] = await Promise.all([
        api.get('/batches/' + classInfo.batch_id + '/students'),
        api.get('/batches/' + classInfo.batch_id + '/attendance-register?month=' + istMonth(classInfo.scheduled_at)).catch(() => ({ data: {} })),
      ]);
      const students = (rosterRes.data.students || []).filter((s) => s.id);
      const register = {};
      (registerRes.data.students || []).forEach((row) => {
        const cell = row.records ? row.records[classInfo.id] : null;
        if (cell) register[row.id] = cell.status;
      });

      const marks = {};
      const visible = [];
      students.forEach((s) => {
        const existing = register[s.id];
        // 'na' means the student enrolled after this class; they are not on
        // this register at all.
        if (existing === 'na') return;
        visible.push(s);
        marks[s.id] = existing === 'absent' || existing === 'late' ? existing : 'present';
      });

      setSheet((prev) => ({ ...prev, loading: false, students: visible, marks }));
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not load the roster');
      setSheet((prev) => ({ ...prev, loading: false }));
    }
  };

  const setMark = (studentId, status) => {
    setSheet((prev) => ({ ...prev, marks: { ...prev.marks, [studentId]: status } }));
  };

  const saveRollCall = async () => {
    const entries = Object.entries(sheet.marks).map(([studentId, status]) => ({
      student_id: Number(studentId),
      status,
    }));
    if (!entries.length) {
      toast.error('There is nobody on this register');
      return;
    }
    setSheet((prev) => ({ ...prev, saving: true }));
    try {
      const { data } = await api.post('/live-classes/' + sheet.classInfo.id + '/attendance', { entries });
      toast.success(data.message + ' — ' + data.present + ' present, ' + data.absent + ' absent');
      setSheet({ open: false, classInfo: null, loading: false, saving: false, students: [], marks: {} });
      load();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not save attendance');
      setSheet((prev) => ({ ...prev, saving: false }));
    }
  };

  const marked = Object.values(sheet.marks);
  const presentCount = marked.filter((m) => m === 'present' || m === 'late').length;

  if (loading) {
    return (
      <Card className="p-4 sm:p-5">
        <div className="flex items-start gap-3">
          <div className="h-7 w-7 shrink-0 animate-pulse rounded-full bg-tile" />
          <div className="min-w-0 flex-1">
            <div className="h-4 w-24 animate-pulse rounded bg-tile" />
            <div className="mt-2 h-3 w-48 max-w-full animate-pulse rounded bg-tile/70" />
          </div>
        </div>
        <div className="mt-4 space-y-2">
          {[0, 1].map((i) => <div key={i} className="h-16 animate-pulse rounded-inner bg-tile/70" />)}
        </div>
      </Card>
    );
  }

  return (
    <>
      <Card className="p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="flex min-w-0 items-start gap-3">
            <span
              aria-hidden="true"
              className="mt-0.5 grid h-7 w-7 shrink-0 place-items-center rounded-full border border-acc-hair bg-acc-tint font-mono text-micro font-semibold text-acc-ink"
            >
              {String(step).padStart(2, '0')}
            </span>
            <div className="min-w-0">
              <h2 className="text-h5 font-semibold text-ink">Today</h2>
              <p className="mt-0.5 text-fine text-ink-3">
                {classes.length
                  ? classes.length + ' session' + (classes.length === 1 ? '' : 's') + ' on your timetable'
                  : 'Nothing scheduled for today'}
              </p>
            </div>
          </div>
          <Badge variant="neutral" dot className="shrink-0">
            {new Date().toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'long', day: '2-digit', month: 'short' })}
          </Badge>
        </div>

        {classes.length === 0 ? (
          <div className="mt-3">
            <EmptyState
              icon={CalendarIcon}
              title="No classes today"
              helper="Sessions from your cohort timetable appear here on the day."
            />
          </div>
        ) : (
          <ul className="mt-3 space-y-2.5">
            {classes.map((c) => {
              const past = isPast(c.scheduled_at);
              const canStart = c.status === 'live' || (c.status === 'scheduled' && past);
              return (
                <li key={c.id} className="rounded-inner border border-hair bg-inset p-3 sm:p-3.5">
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-fine font-semibold tabular-nums text-ink">
                          <ClockFilledIcon className="mr-1 inline h-3 w-3 text-ink-4" />
                          {istTime(c.scheduled_at)}
                        </span>
                        <Badge variant={STATUS_TONE[c.status] || 'neutral'} dot>{c.status}</Badge>
                        {c.broadcast_mode && <Badge variant="neutral">View-only</Badge>}
                      </div>
                      <p className="mt-1 truncate text-[13.5px] font-semibold text-ink">{c.batch_name}</p>
                      <p className="mt-0.5 flex flex-wrap items-center gap-2 text-micro text-ink-3">
                        <span className="inline-flex items-center gap-1">
                          <UsersIcon className="h-3 w-3" />
                          {c.marked_count ? c.present_count + '/' + c.roster_count + ' present' : c.roster_count + ' enrolled'}
                        </span>
                        {c.room_code && <span>· {c.room_code}</span>}
                        {c.duration ? <span>· {c.duration} min</span> : null}
                      </p>
                    </div>

                    <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:shrink-0 sm:flex-nowrap">
                      <Button
                        size="sm"
                        variant="secondary"
                        className="h-10 flex-1 sm:flex-none"
                        onClick={() => openRollCall(c)}
                        disabled={!past}
                        title={past ? 'Mark the register' : 'Available once the session has started'}
                      >
                        <CheckCircleIcon className="h-3.5 w-3.5" />
                        {c.marked_count ? 'Edit register' : 'Take attendance'}
                      </Button>
                      {canStart && (
                        <Button
                          size="sm"
                          className="h-10 flex-1 sm:flex-none"
                          onClick={() => navigate('/dashboard/classes?id=' + c.id)}
                        >
                          <PlayCircleIcon className="h-3.5 w-3.5" />
                          {c.status === 'live' ? 'Rejoin' : 'Start class'}
                        </Button>
                      )}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Card>

      <Modal
        open={sheet.open}
        onClose={() => setSheet({ open: false, classInfo: null, loading: false, saving: false, students: [], marks: {} })}
        title="Roll call"
        subtitle={sheet.classInfo ? sheet.classInfo.batch_name + ' · ' + istTime(sheet.classInfo.scheduled_at) : ''}
        size="lg"
      >
        {sheet.loading ? (
          <div className="space-y-2">
            {[0, 1, 2, 3].map((i) => <div key={i} className="h-11 animate-pulse rounded-inner bg-tile/70" />)}
          </div>
        ) : sheet.students.length === 0 ? (
          <EmptyState
            icon={UsersIcon}
            title="Nobody on this roster"
            helper="Enrol students in this cohort to take a register."
          />
        ) : (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-inner bg-inset px-3 py-2">
              <p className="text-fine text-ink-3">
                Everyone starts <span className="font-semibold text-ink">present</span> — tap only the absentees.
              </p>
              <p className="font-mono text-fine tabular-nums text-ink-2">
                {presentCount}/{sheet.students.length} present
              </p>
            </div>

            <ul className="max-h-[46vh] space-y-1.5 overflow-y-auto pr-1">
              {sheet.students.map((s) => {
                const mark = sheet.marks[s.id] || 'present';
                return (
                  <li key={s.id} className="flex flex-col gap-2 rounded-inner border border-hair bg-card px-3 py-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                    <div className="min-w-0">
                      <p className="truncate text-label-sm font-semibold text-ink">{s.name}</p>
                      <p className="truncate font-mono text-micro text-ink-4">{s.roll_number || 'No roll no.'}</p>
                    </div>
                    <div className="flex w-full shrink-0 gap-1.5 sm:w-auto" role="group" aria-label={'Attendance for ' + s.name}>
                      {[
                        { value: 'present', label: 'Present' },
                        { value: 'late', label: 'Late' },
                        { value: 'absent', label: 'Absent' },
                      ].map((option) => {
                        const active = mark === option.value;
                        const activeClass = option.value === 'absent'
                          ? 'bg-bad text-white border-bad'
                          : option.value === 'late'
                            ? 'bg-warn text-white border-warn'
                            : 'bg-acc text-on-acc border-acc';
                        return (
                          <button
                            key={option.value}
                            type="button"
                            aria-pressed={active}
                            onClick={() => setMark(s.id, option.value)}
                            className={'h-10 flex-1 rounded-ctrl border px-2 text-micro font-semibold transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 active:scale-[0.98] sm:flex-none ' + (active ? activeClass : 'border-hair bg-slab text-ink-3 hover:border-hairS hover:text-ink')}
                          >
                            {option.label}
                          </button>
                        );
                      })}
                    </div>
                  </li>
                );
              })}
            </ul>

            <div className="flex flex-col-reverse gap-2 border-t border-hair pt-3 sm:flex-row sm:justify-end">
              <Button
                variant="secondary"
                className="h-10 w-full sm:w-auto"
                onClick={() => setSheet({ open: false, classInfo: null, loading: false, saving: false, students: [], marks: {} })}
                disabled={sheet.saving}
              >
                Cancel
              </Button>
              <Button className="h-10 w-full sm:w-auto" onClick={saveRollCall} disabled={sheet.saving}>
                {sheet.saving ? 'Saving…' : 'Save register'}
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </>
  );
}
