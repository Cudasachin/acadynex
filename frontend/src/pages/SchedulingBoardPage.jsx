import { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import Button from '../components/Button';
import Input from '../components/Input';
import Badge from '../components/Badge';
import EmptyState from '../components/EmptyState';
import LoadingSpinner from '../components/LoadingSpinner';
import Modal from '../components/Modal';
import Select from '../components/ui/Select';
import DataGrid from '../components/data/DataGrid';
import { formatIST } from '../utils/timezone';

/**
 * SchedulingBoardPage — SMART SCHEDULING slice (flag: schedule.smart).
 *
 * Day view across branches, conflict warnings, room chips + best-fit
 * allocation, and a substitute picker. API is inline fetch (this slice must
 * not touch the central services/api.js); display times reuse
 * utils/timezone.js for IST and Intl for any other IANA zone.
 */

// ── inline API (frozen central api.js is not imported) ──────────────────────
const API_BASE = (import.meta.env.VITE_API_URL || '/api').replace(/\/+$/, '');

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${localStorage.getItem('token') || ''}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || 'Request failed');
    err.status = res.status;
    err.code = data.code;
    throw err;
  }
  return data;
}

const TZ_OPTIONS = [
  'Asia/Kolkata',
  'UTC',
  'Asia/Dubai',
  'Asia/Singapore',
  'Europe/London',
  'America/New_York',
  'Australia/Sydney',
];

/** Display: IST reuses the shared util; every other zone is Intl only. */
function fmtTz(utc, tz) {
  if (!utc) return '—';
  if (!tz || tz === 'Asia/Kolkata') return formatIST(utc);
  try {
    return new Date(utc).toLocaleString('en-IN', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      timeZone: tz,
    });
  } catch {
    return formatIST(utc);
  }
}

/**
 * datetime-local (wall clock in `tz`) -> UTC ISO for the API.
 * Intl/Date only. A DST fold edge can be off by one transition — the server
 * echoes the window it tested, so the UI always shows what was compared.
 */
function zonedToUtc(naive, tz) {
  if (!naive) return null;
  const guess = new Date(`${naive}:00Z`);
  if (Number.isNaN(guess.getTime())) return null;
  if (!tz || tz === 'UTC') return guess.toISOString();
  try {
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const wallMs = (d) => Date.parse(dtf.format(d).replace(/(\d+)\/(\d+)\/(\d+),? (.*)/, '$3-$1-$2T$4Z'));
    let utcMs = guess.getTime();
    for (let i = 0; i < 2; i += 1) utcMs -= wallMs(new Date(utcMs)) - guess.getTime();
    return new Date(utcMs).toISOString();
  } catch {
    return guess.toISOString();
  }
}

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

export default function SchedulingBoardPage() {
  const [tz, setTz] = useState('Asia/Kolkata');
  const [flagOff, setFlagOff] = useState(false);
  const [booting, setBooting] = useState(true);

  // ── day view ──
  const [dayDate, setDayDate] = useState(todayStr());
  const [dayBranch, setDayBranch] = useState('');
  const [dayClasses, setDayClasses] = useState([]);
  const [dayBookings, setDayBookings] = useState([]);
  const [dayLoading, setDayLoading] = useState(false);
  const [branches, setBranches] = useState([]);

  // ── conflict checker ──
  const [cf, setCf] = useState({ batch_id: '', teacher_id: '', room_id: '', starts_at: '', ends_at: '' });
  const [cfLoading, setCfLoading] = useState(false);
  const [cfResult, setCfResult] = useState(null);

  // ── rooms + allocation ──
  const [rooms, setRooms] = useState([]);
  const [roomsLoading, setRoomsLoading] = useState(false);
  const [al, setAl] = useState({ starts_at: '', ends_at: '', required_seats: '30', branch_id: '', live_class_id: '' });
  const [alLoading, setAlLoading] = useState(false);
  const [alResult, setAlResult] = useState(null);
  const [roomModal, setRoomModal] = useState(false);
  const [roomForm, setRoomForm] = useState({ name: '', capacity: '', branch_id: '' });

  // ── substitutes ──
  const [subs, setSubs] = useState([]);
  const [subsLoading, setSubsLoading] = useState(false);
  const [subModal, setSubModal] = useState(false);
  const [subForm, setSubForm] = useState({ live_class_id: '', absent_teacher_id: '' });
  const [pickRow, setPickRow] = useState(null);
  const [eligible, setEligible] = useState([]);
  const [eligibleLoading, setEligibleLoading] = useState(false);

  // ── role + week view ──
  const [me, setMe] = useState(null);
  const role = String(me?.role || '').toLowerCase();
  const isStudent = role === 'student';
  const isTeacher = role === 'teacher';
  const [mode, setMode] = useState('day');
  const [weekDays, setWeekDays] = useState([]);
  const [weekLoading, setWeekLoading] = useState(false);
  const [mineOnly, setMineOnly] = useState(true);

  const onApiError = useCallback((err, fallback) => {
    if (err && err.code === 'FLAG_DISABLED') {
      setFlagOff(true);
      return;
    }
    toast.error((err && err.message) || fallback);
  }, []);

  const loadDay = useCallback(async () => {
    setDayLoading(true);
    try {
      const q = new URLSearchParams({ date: dayDate || todayStr(), tz });
      if (dayBranch) q.set('branch_id', dayBranch);
      const data = await api(`/scheduling/day?${q.toString()}`);
      setDayClasses(data.classes || []);
      setDayBookings(data.room_bookings || []);
    } catch (err) {
      onApiError(err, 'Could not load the day view');
    } finally {
      setDayLoading(false);
    }
  }, [dayDate, dayBranch, tz, onApiError]);

  const loadRooms = useCallback(async () => {
    setRoomsLoading(true);
    try {
      const data = await api('/scheduling/rooms?active=true');
      setRooms(data.rooms || []);
    } catch (err) {
      onApiError(err, 'Could not load rooms');
    } finally {
      setRoomsLoading(false);
    }
  }, [onApiError]);

  const loadSubs = useCallback(async () => {
    setSubsLoading(true);
    try {
      const data = await api('/scheduling/substitutes');
      setSubs(data.substitutes || []);
    } catch (err) {
      onApiError(err, 'Could not load substitute requests');
    } finally {
      setSubsLoading(false);
    }
  }, [onApiError]);

  const weekDates = useMemo(() => {
    const base = dayDate || todayStr();
    return Array.from({ length: 7 }, (_, i) => {
      const d = new Date(`${base}T00:00:00Z`);
      d.setUTCDate(d.getUTCDate() + i);
      return d.toISOString().slice(0, 10);
    });
  }, [dayDate]);

  const loadWeek = useCallback(async () => {
    setWeekLoading(true);
    try {
      const out = await Promise.all(weekDates.map(async (date) => {
        const q = new URLSearchParams({ date, tz });
        if (dayBranch) q.set('branch_id', dayBranch);
        const data = await api(`/scheduling/day?${q.toString()}`);
        return { date, classes: data.classes || [], bookings: data.room_bookings || [] };
      }));
      setWeekDays(out);
    } catch (err) {
      onApiError(err, 'Could not load the week view');
    } finally {
      setWeekLoading(false);
    }
  }, [weekDates, tz, dayBranch, onApiError]);

  // Teachers default to their own diary; admins see every class.
  const myId = me ? Number(me.id) : null;
  const scopeClasses = useCallback((list) => (
    isTeacher && mineOnly && myId ? list.filter((c) => Number(c.instructor_id) === myId) : list
  ), [isTeacher, mineOnly, myId]);

  const visibleSubs = useMemo(() => {
    if (!isTeacher || !myId) return subs;
    return subs.filter((s) => Number(s.absent_teacher_id) === myId || Number(s.substitute_teacher_id) === myId);
  }, [subs, isTeacher, myId]);

  useEffect(() => {
    (async () => {
      setBooting(true);
      let who = null;
      try {
        const m = await api('/auth/me');
        who = m.user || null;
        setMe(who);
      } catch {
        setMe(null);
      }
      const student = String(who?.role || '').toLowerCase() === 'student';
      try {
        const data = await api(`/scheduling/day?date=${todayStr()}&tz=${encodeURIComponent(tz)}`);
        setDayClasses(data.classes || []);
        setDayBookings(data.room_bookings || []);
      } catch (err) {
        onApiError(err, 'Could not load scheduling');
      } finally {
        setBooting(false);
      }
      if (!student) {
        loadRooms();
        loadSubs();
      }
      // Branch picker is a convenience — the board works with a raw id too.
      try {
        const b = await api('/branches');
        setBranches(b.branches || b.data || []);
      } catch {
        setBranches([]);
      }
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const checkConflicts = async (e) => {
    e.preventDefault();
    const startsAt = zonedToUtc(cf.starts_at, tz);
    const endsAt = zonedToUtc(cf.ends_at, tz);
    if (!startsAt || !endsAt) {
      toast.error('Pick a start and end time');
      return;
    }
    setCfLoading(true);
    try {
      const q = new URLSearchParams({ starts_at: startsAt, ends_at: endsAt });
      if (cf.batch_id) q.set('batch_id', cf.batch_id);
      // Teachers may only probe their own diary — the server enforces the
      // same rule, so the form locks to self for that role.
      if (isTeacher && myId) q.set('teacher_id', String(myId));
      else if (cf.teacher_id) q.set('teacher_id', cf.teacher_id);
      if (cf.room_id) q.set('room_id', cf.room_id);
      const data = await api(`/scheduling/conflicts?${q.toString()}`);
      setCfResult(data);
      if ((data.conflicts || []).length === 0) toast.success('No clashes in that window');
      else toast.error(`${data.conflicts.length} clash(es) found`);
    } catch (err) {
      onApiError(err, 'Could not check conflicts');
    } finally {
      setCfLoading(false);
    }
  };

  const allocate = async (book) => {
    const startsAt = zonedToUtc(al.starts_at, tz);
    const endsAt = zonedToUtc(al.ends_at, tz);
    if (!startsAt || !endsAt) {
      toast.error('Pick a start and end time');
      return;
    }
    setAlLoading(true);
    try {
      const payload = {
        starts_at: startsAt,
        ends_at: endsAt,
        required_seats: Number(al.required_seats) || 0,
        book,
      };
      if (al.branch_id) payload.branch_id = Number(al.branch_id);
      if (al.live_class_id) payload.live_class_id = Number(al.live_class_id);
      const data = await api('/scheduling/allocate-room', { method: 'POST', body: payload });
      setAlResult(data);
      toast.success(book ? `Booked ${data.room.name}` : `Best fit: ${data.room.name}`);
      if (book) loadDay();
    } catch (err) {
      setAlResult(null);
      onApiError(err, 'Could not allocate a room');
    } finally {
      setAlLoading(false);
    }
  };

  const createRoom = async (e) => {
    e.preventDefault();
    if (!roomForm.name.trim()) {
      toast.error('Room name is required');
      return;
    }
    try {
      const payload = { name: roomForm.name.trim() };
      if (roomForm.capacity) payload.capacity = Number(roomForm.capacity);
      if (roomForm.branch_id) payload.branch_id = Number(roomForm.branch_id);
      await api('/scheduling/rooms', { method: 'POST', body: payload });
      toast.success('Room created');
      setRoomModal(false);
      setRoomForm({ name: '', capacity: '', branch_id: '' });
      loadRooms();
    } catch (err) {
      onApiError(err, 'Could not create the room');
    }
  };

  const createSub = async (e) => {
    e.preventDefault();
    if (!subForm.live_class_id) {
      toast.error('Class id is required');
      return;
    }
    try {
      const payload = { live_class_id: Number(subForm.live_class_id) };
      if (subForm.absent_teacher_id) payload.absent_teacher_id = Number(subForm.absent_teacher_id);
      await api('/scheduling/substitutes', { method: 'POST', body: payload });
      toast.success('Cover request opened');
      setSubModal(false);
      setSubForm({ live_class_id: '', absent_teacher_id: '' });
      loadSubs();
    } catch (err) {
      onApiError(err, 'Could not open the request');
    }
  };

  const openPicker = async (row) => {
    setPickRow(row);
    setEligible([]);
    setEligibleLoading(true);
    try {
      const data = await api(`/scheduling/substitutes/eligible?live_class_id=${row.live_class_id}`);
      setEligible(data.eligible || []);
      if ((data.eligible || []).length === 0) toast.error('No free same-subject teacher in that window');
    } catch (err) {
      onApiError(err, 'Could not suggest substitutes');
    } finally {
      setEligibleLoading(false);
    }
  };

  const assignSub = async (teacherId) => {
    if (!pickRow) return;
    try {
      await api(`/scheduling/substitutes/${pickRow.id}`, {
        method: 'PATCH',
        body: { substitute_teacher_id: teacherId },
      });
      toast.success('Substitute assigned');
      setPickRow(null);
      loadSubs();
    } catch (err) {
      onApiError(err, 'Could not assign that teacher');
    }
  };

  const dayColumns = useMemo(() => [
    {
      key: 'scheduled_at',
      header: `Time (${tz})`,
      render: (c) => <span className="font-medium text-ink">{fmtTz(c.scheduled_at, tz)}</span>,
    },
    {
      key: 'title',
      header: 'Class',
      render: (c) => (
        <div className="min-w-0">
          <p className="truncate font-medium text-ink">{c.title}</p>
          <p className="truncate text-fine text-ink-3">{c.batch_name || '—'} · {c.instructor_name || 'Unassigned'}</p>
        </div>
      ),
    },
    {
      key: 'branch_name',
      header: 'Branch',
      hideBelow: 'md',
      render: (c) => <span className="text-fine text-ink-2">{c.branch_name || c.branch_code || '—'}</span>,
    },
    {
      key: 'status',
      header: 'Status',
      render: (c) => (
        <Badge variant={c.status === 'live' ? 'bad' : 'info'} dot size="sm">{c.status}</Badge>
      ),
    },
  ], [tz]);

  const subColumns = useMemo(() => [
    {
      key: 'class_title',
      header: 'Class',
      render: (s) => (
        <div className="min-w-0">
          <p className="truncate font-medium text-ink">{s.class_title || `Class #${s.live_class_id}`}</p>
          <p className="truncate text-fine text-ink-3">{s.batch_name || ''} {fmtTz(s.scheduled_at, tz)}</p>
        </div>
      ),
    },
    {
      key: 'absent_teacher_name',
      header: 'Absent',
      hideBelow: 'md',
      render: (s) => <span className="text-fine text-ink-2">{s.absent_teacher_name || '—'}</span>,
    },
    {
      key: 'substitute_teacher_name',
      header: 'Cover',
      render: (s) => <span className="text-fine text-ink-2">{s.substitute_teacher_name || '—'}</span>,
    },
    {
      key: 'status',
      header: 'Status',
      render: (s) => (
        <Badge variant={s.status === 'open' ? 'warn' : s.status === 'assigned' ? 'ok' : 'neutral'} dot size="sm">
          {s.status}
        </Badge>
      ),
    },
    {
      key: 'actions',
      header: '',
      render: (s) => s.status === 'open' ? (
        <Button size="xs" variant="secondary" onClick={() => openPicker(s)}>Pick substitute</Button>
      ) : null,
    },
  // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [tz]);

  if (booting) {
    return (
      <DashboardLayout>
        <div className="flex min-h-[40vh] items-center justify-center">
          <LoadingSpinner />
        </div>
      </DashboardLayout>
    );
  }

  if (flagOff) {
    return (
      <DashboardLayout>
        <div className="mx-auto max-w-2xl px-4 py-10">
          <Card>
            <EmptyState
              title="Smart scheduling is off"
              helper="This institute has not enabled the scheduling board yet (flag schedule.smart). Ask an admin to switch it on."
            />
          </Card>
        </div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout>
      <div className="mx-auto max-w-6xl space-y-4 px-4 py-6">
        {/* header + tz toggle */}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 className="text-h2 font-bold tracking-tight text-ink">Scheduling board</h1>
            <p className="mt-1 text-body-sm text-ink-3">
              {isStudent && 'Your upcoming classes — stored UTC, shown in your zone.'}
              {isTeacher && 'Your diary, clash checks, rooms and cover — stored UTC, shown in your zone.'}
              {!isStudent && !isTeacher && 'One day across every branch, clash checks, rooms and cover — stored UTC, shown in your zone.'}
            </p>
          </div>
          <Select
            label="Display timezone"
            value={tz}
            onChange={(e) => { setTz(e.target.value); }}
            options={TZ_OPTIONS.map((z) => ({ value: z, label: z }))}
            className="sm:w-56"
          />
        </div>

        {/* day / week view */}
        <Card>
          <div className="mb-3 flex flex-col gap-3 sm:flex-row sm:items-end">
            <div className="flex items-end gap-2" role="group" aria-label="Board range">
              <Button size="sm" variant={mode === 'day' ? 'primary' : 'secondary'} onClick={() => setMode('day')}>Day</Button>
              <Button size="sm" variant={mode === 'week' ? 'primary' : 'secondary'} onClick={() => { setMode('week'); }}>Week</Button>
            </div>
            <Input
              label={mode === 'week' ? 'Week starting' : 'Date'}
              type="date"
              value={dayDate}
              onChange={(e) => setDayDate(e.target.value)}
              wrapperClassName="sm:w-48"
            />
            {branches.length > 0 ? (
              <Select
                label="Branch"
                value={dayBranch}
                onChange={(e) => setDayBranch(e.target.value)}
                options={[{ value: '', label: 'All branches' }, ...branches.map((b) => ({ value: String(b.id), label: b.name || b.code || `Branch ${b.id}` }))]}
                className="sm:w-56"
              />
            ) : (
              <Input
                label="Branch id (blank = all)"
                type="number"
                value={dayBranch}
                onChange={(e) => setDayBranch(e.target.value)}
                wrapperClassName="sm:w-48"
              />
            )}
            {isTeacher && (
              <label className="text-fine text-ink-2 inline-flex items-center gap-2 pb-2">
                <input type="checkbox" checked={mineOnly} onChange={(e) => setMineOnly(e.target.checked)} />
                Mine only
              </label>
            )}
            {mode === 'day' ? (
              <Button size="sm" onClick={loadDay} loading={dayLoading}>Refresh</Button>
            ) : (
              <Button size="sm" onClick={loadWeek} loading={weekLoading}>Refresh</Button>
            )}
          </div>
          {mode === 'day' && (
            <>
              {dayBookings.length > 0 && (
                <div className="mb-3 flex flex-wrap gap-2" aria-label="Room bookings today">
                  {dayBookings.map((b) => (
                    <Badge key={b.id} variant="lilac" size="sm">
                      {b.room_name} · {fmtTz(b.starts_at, tz)}{b.class_title ? ` · ${b.class_title}` : ''}
                    </Badge>
                  ))}
                </div>
              )}
              <DataGrid
                ariaLabel="Day schedule"
                columns={dayColumns}
                rows={scopeClasses(dayClasses)}
                rowKey="id"
                loading={dayLoading}
                empty={<EmptyState title="Nothing scheduled" helper={isTeacher && mineOnly ? 'None of your classes fall in this day and branch filter.' : 'No classes in this day and branch filter.'} />}
                mobilePrimary={(c) => (
                  <div className="flex items-center justify-between gap-3">
                    <span className="font-medium text-ink">{c.title}</span>
                    <Badge variant={c.status === 'live' ? 'bad' : 'info'} size="sm">{c.status}</Badge>
                  </div>
                )}
                mobileMeta={(c) => (
                  <p className="text-fine text-ink-3">
                    {fmtTz(c.scheduled_at, tz)} · {c.batch_name || '—'} · {c.branch_name || '—'}
                  </p>
                )}
              />
            </>
          )}
          {mode === 'week' && (
            <div className="space-y-4">
              {weekLoading && <p className="text-body-sm text-ink-3">Loading the week…</p>}
              {!weekLoading && weekDays.length === 0 && (
                <EmptyState title="Week not loaded" helper="Press Refresh to pull the seven days from the selected date." />
              )}
              {weekDays.map((d) => {
                const list = scopeClasses(d.classes);
                return (
                  <div key={d.date} className="rounded-card border border-hair">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hair px-3 py-2">
                      <p className="text-label-sm font-semibold text-ink">{d.date}</p>
                      <span className="flex flex-wrap gap-1">
                        {d.bookings.slice(0, 3).map((b) => (
                          <Badge key={b.id} variant="lilac" size="sm">{b.room_name}</Badge>
                        ))}
                        {d.bookings.length > 3 && <Badge variant="neutral" size="sm">+{d.bookings.length - 3} rooms</Badge>}
                      </span>
                    </div>
                    {list.length === 0 ? (
                      <p className="px-3 py-2 text-fine text-ink-3">Nothing scheduled.</p>
                    ) : (
                      <ul className="divide-y divide-hair">
                        {list.map((c) => (
                          <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                            <span className="text-body-sm text-ink">
                              <span className="font-medium">{fmtTz(c.scheduled_at, tz)}</span>
                              {' · '}{c.title}
                              <span className="text-fine text-ink-3"> · {c.batch_name || '—'} · {c.instructor_name || 'Unassigned'}</span>
                            </span>
                            <Badge variant={c.status === 'live' ? 'bad' : 'info'} dot size="sm">{c.status}</Badge>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </Card>

        {/* conflict checker */}
        {!isStudent && (
        <Card>
          <h2 className="text-h3 text-ink">Clash check</h2>
          <p className="mt-1 text-body-sm text-ink-3">
            Test a window against live classes and room bookings before you schedule it. Times are in {tz}.
            {isTeacher && ' Checks run against your own diary.'}
          </p>
          <form onSubmit={checkConflicts} className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-6">
            <Input label="Batch id" type="number" value={cf.batch_id} onChange={(e) => setCf({ ...cf, batch_id: e.target.value })} />
            {!isTeacher && (
              <Input label="Teacher id" type="number" value={cf.teacher_id} onChange={(e) => setCf({ ...cf, teacher_id: e.target.value })} />
            )}
            <Input label="Room id" type="number" value={cf.room_id} onChange={(e) => setCf({ ...cf, room_id: e.target.value })} />
            <Input label="Starts" type="datetime-local" value={cf.starts_at} onChange={(e) => setCf({ ...cf, starts_at: e.target.value })} required />
            <Input label="Ends" type="datetime-local" value={cf.ends_at} onChange={(e) => setCf({ ...cf, ends_at: e.target.value })} required />
            <div className="flex items-end">
              <Button size="sm" type="submit" loading={cfLoading}>Check</Button>
            </div>
          </form>
          {cfResult && (
            <div className="mt-3 space-y-2">
              {(cfResult.conflicts || []).length === 0 ? (
                <Badge variant="ok" dot>Clear — no clashes</Badge>
              ) : (
                cfResult.conflicts.map((c, i) => (
                  <div key={`${c.kind}-${c.id}-${i}`} className="flex flex-wrap items-center gap-2 rounded-card border border-bad-hair bg-bad-tint px-3 py-2">
                    <Badge variant="bad" size="sm">{c.kind === 'room' ? 'Room booked' : 'Class clash'}</Badge>
                    <span className="text-body-sm text-ink">
                      {c.kind === 'room' ? c.room_name : `${c.title} (${c.batch_name || '—'})`}
                    </span>
                    <span className="text-fine text-ink-3">
                      {(c.reasons || []).join(' · ') || 'overlaps'}
                    </span>
                  </div>
                ))
              )}
            </div>
          )}
        </Card>
        )}

        {/* rooms */}
        {!isStudent && (
        <Card>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-h3 text-ink">Rooms</h2>
              <p className="mt-1 text-body-sm text-ink-3">Best-fit allocation picks the smallest free room that seats the class.</p>
            </div>
            {!isTeacher && <Button size="sm" variant="secondary" onClick={() => setRoomModal(true)}>Add room</Button>}
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            {roomsLoading && <span className="text-body-sm text-ink-3">Loading rooms…</span>}
            {!roomsLoading && rooms.length === 0 && <span className="text-body-sm text-ink-3">No rooms yet — add the first one.</span>}
            {rooms.map((r) => (
              <Badge key={r.id} variant="accent" size="sm">
                #{r.id} {r.name}{r.capacity ? ` · ${r.capacity} seats` : ''}{r.branch_name ? ` · ${r.branch_name}` : ''}
              </Badge>
            ))}
          </div>
          <form onSubmit={(e) => { e.preventDefault(); allocate(false); }} className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-6">
            <Input label="Starts" type="datetime-local" value={al.starts_at} onChange={(e) => setAl({ ...al, starts_at: e.target.value })} required />
            <Input label="Ends" type="datetime-local" value={al.ends_at} onChange={(e) => setAl({ ...al, ends_at: e.target.value })} required />
            <Input label="Seats needed" type="number" value={al.required_seats} onChange={(e) => setAl({ ...al, required_seats: e.target.value })} />
            <Input label="Branch id" type="number" value={al.branch_id} onChange={(e) => setAl({ ...al, branch_id: e.target.value })} />
            <Input label="Class id (to book)" type="number" value={al.live_class_id} onChange={(e) => setAl({ ...al, live_class_id: e.target.value })} />
            <div className="flex items-end gap-2">
              <Button size="sm" variant="secondary" type="submit" loading={alLoading}>Suggest</Button>
              <Button size="sm" type="button" loading={alLoading} onClick={() => allocate(true)} disabled={!al.live_class_id}>Book</Button>
            </div>
          </form>
          {alResult && (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <Badge variant="ok" dot>Best fit: {alResult.room.name}{alResult.room.capacity ? ` (${alResult.room.capacity})` : ''}</Badge>
              {(alResult.alternatives || []).map((a) => (
                <Badge key={a.id} variant="neutral" size="sm">{a.name}</Badge>
              ))}
              {alResult.booking && <Badge variant="info" size="sm">Booked #{alResult.booking.id}</Badge>}
            </div>
          )}
        </Card>
        )}

        {/* substitutes */}
        {!isStudent && (
        <Card>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-h3 text-ink">Substitute cover</h2>
              <p className="mt-1 text-body-sm text-ink-3">
                {isTeacher
                  ? 'Your cover requests — open one when you are absent, then pick a free same-subject teacher.'
                  : 'Open a request for an absent teacher, then pick a free same-subject teacher.'}
              </p>
            </div>
            <Button size="sm" variant="secondary" onClick={() => setSubModal(true)}>New request</Button>
          </div>
          <div className="mt-3">
            <DataGrid
              ariaLabel="Substitute requests"
              columns={subColumns}
              rows={visibleSubs}
              rowKey="id"
              loading={subsLoading}
              empty={<EmptyState title="No cover requests" helper={isTeacher ? 'Your cover requests will appear here.' : 'Open one when a teacher calls in absent.'} />}
              mobilePrimary={(s) => (
                <div className="flex items-center justify-between gap-3">
                  <span className="font-medium text-ink">{s.class_title || `Class #${s.live_class_id}`}</span>
                  <Badge variant={s.status === 'open' ? 'warn' : 'ok'} size="sm">{s.status}</Badge>
                </div>
              )}
              mobileMeta={(s) => (
                <div className="flex items-center justify-between gap-2">
                  <p className="text-fine text-ink-3">{s.absent_teacher_name || '—'} → {s.substitute_teacher_name || 'unassigned'}</p>
                  {s.status === 'open' && <Button size="xs" variant="secondary" onClick={() => openPicker(s)}>Pick</Button>}
                </div>
              )}
            />
          </div>
        </Card>
        )}
      </div>

      {/* add-room modal */}
      <Modal open={roomModal} onClose={() => setRoomModal(false)} title="Add room" size="md">
        <form onSubmit={createRoom} className="space-y-3">
          <Input label="Name" value={roomForm.name} onChange={(e) => setRoomForm({ ...roomForm, name: e.target.value })} required />
          <div className="grid grid-cols-2 gap-3">
            <Input label="Capacity" type="number" value={roomForm.capacity} onChange={(e) => setRoomForm({ ...roomForm, capacity: e.target.value })} />
            <Input label="Branch id" type="number" value={roomForm.branch_id} onChange={(e) => setRoomForm({ ...roomForm, branch_id: e.target.value })} />
          </div>
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="secondary" type="button" onClick={() => setRoomModal(false)}>Cancel</Button>
            <Button size="sm" type="submit">Create</Button>
          </div>
        </form>
      </Modal>

      {/* new-request modal */}
      <Modal open={subModal} onClose={() => setSubModal(false)} title="Request cover" size="md">
        <form onSubmit={createSub} className="space-y-3">
          <Input label="Class id" type="number" value={subForm.live_class_id} onChange={(e) => setSubForm({ ...subForm, live_class_id: e.target.value })} required />
          <Input label="Absent teacher id (blank = class teacher)" type="number" value={subForm.absent_teacher_id} onChange={(e) => setSubForm({ ...subForm, absent_teacher_id: e.target.value })} />
          <div className="flex justify-end gap-2">
            <Button size="sm" variant="secondary" type="button" onClick={() => setSubModal(false)}>Cancel</Button>
            <Button size="sm" type="submit">Open request</Button>
          </div>
        </form>
      </Modal>

      {/* substitute picker modal */}
      <Modal open={!!pickRow} onClose={() => setPickRow(null)} title="Pick a substitute" subtitle={pickRow ? `${pickRow.class_title || `Class #${pickRow.live_class_id}`} — same subject, free in window` : ''} size="md">
        {eligibleLoading && <p className="text-body-sm text-ink-3">Finding free teachers…</p>}
        {!eligibleLoading && eligible.length === 0 && (
          <EmptyState title="Nobody free" helper="Every same-subject teacher is teaching in that window." />
        )}
        {!eligibleLoading && eligible.length > 0 && (
          <ul className="divide-y divide-hair">
            {eligible.map((t) => (
              <li key={t.id} className="flex items-center justify-between gap-3 py-2.5">
                <span className="text-body-sm text-ink">{t.name}</span>
                <Button size="xs" onClick={() => assignSub(t.id)}>Assign</Button>
              </li>
            ))}
          </ul>
        )}
      </Modal>
    </DashboardLayout>
  );
}
