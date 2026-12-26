import { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import api from '../services/api';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import StatBand from '../components/StatBand';
import Badge from '../components/Badge';
import Button from '../components/Button';
import Input from '../components/Input';
import EmptyState from '../components/EmptyState';
import LoadingSpinner from '../components/LoadingSpinner';
import Select from '../components/ui/Select';
import { CheckCircleIcon, ClockIcon, BanIcon, PinIcon } from '../components/Icon';
import { useAuthStore } from '../stores/authStore';

/**
 * QR attendance — one code, projected on the classroom screen, one scan each.
 *
 * The code is short-lived and single-use per student, so photographing it and
 * posting it to a group chat does not work after the window closes. That is the
 * whole point versus a roll call read out in a room of 150.
 */

const isStaff = (role) => ['admin', 'sub_admin', 'teacher'].includes(role);

function getInitials(name) {
  if (!name || typeof name !== 'string') return 'ST';
  return (
    name
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((part) => part[0]?.toUpperCase() || '')
      .join('') || 'ST'
  );
}

/**
 * AudienceBar — states which side of the glass you are on (staff console or
 * student check-in) and, for staff, the session's current state. The page
 * renders exactly one audience, so the bar is what makes that obvious at a
 * glance instead of relying on a badge in the page header.
 */
function AudienceBar({ tone = 'acc', label, hint, state }) {
  const tones = {
    acc: 'bg-acc-tint text-acc-ink',
    info: 'bg-info-tint text-info-ink',
  };
  return (
    <div className="flex flex-col gap-2 rounded-card border border-hair bg-slab px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
        <span
          className={`inline-flex h-6 shrink-0 items-center rounded-full px-2.5 font-mono text-micro font-bold uppercase tracking-[0.12em] ${tones[tone] || tones.acc}`}
        >
          {label}
        </span>
        <p className="min-w-0 text-xs text-ink-3">{hint}</p>
      </div>
      {state}
    </div>
  );
}

/**
 * FlowHops — who does what, in what order, on which device.
 *
 * The page renders exactly one audience, so the other side of the code was
 * invisible: a teacher could not tell whether students scan with a camera or
 * type a code, and a student could not tell where the code comes from. These
 * three hops name the device at each step and mark the one you are on.
 */
function FlowHops({ active = 1, hops }) {
  return (
    <ol className="grid gap-2 border-t border-hair pt-3 text-micro sm:grid-cols-3">
      {hops.map((hop, i) => {
        const isCurrent = active === i + 1;
        return (
          <li key={hop.title} className={`flex items-start gap-2 ${isCurrent ? 'text-ink' : 'text-ink-3'}`}>
            <span
              className={`mt-0.5 grid h-5 w-5 shrink-0 place-items-center rounded-full font-mono text-micro font-bold ${
                isCurrent ? 'bg-acc text-on-acc' : 'bg-inset text-ink-3'
              }`}
            >
              {i + 1}
            </span>
            <span className="min-w-0">
              <span className="block font-semibold leading-tight">{hop.title}</span>
              <span className="block text-micro text-ink-4">{hop.where}</span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}

const STAFF_HOPS = [
  { title: 'Open the code', where: 'This device — staff console' },
  { title: 'Show the code', where: 'Room screen, projector, or read it out' },
  { title: 'Students check in', where: 'Their own phone, in the app' },
];

const STUDENT_HOPS = [
  { title: 'Teacher opens a code', where: 'Shown in the classroom' },
  { title: 'Open Attendance', where: 'Your phone — this screen' },
  { title: 'Enter the code, submit', where: 'One check-in per student' },
];

function useCountdown(expiresAt) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  if (!expiresAt) return { seconds: 0, expired: true };
  const secs = Math.max(0, Math.floor((new Date(expiresAt).getTime() - now) / 1000));
  return { seconds: secs, expired: secs <= 0 };
}

function StaffPanel() {
  const [batches, setBatches] = useState([]);
  const [batchId, setBatchId] = useState('');
  const [geo, setGeo] = useState({ on: false, radius: '50', lat: '', lng: '' });
  const [session, setSession] = useState(null);
  const [detail, setDetail] = useState(null);
  const [busy, setBusy] = useState(false);
  const [loadingBatches, setLoadingBatches] = useState(true);

  const countdown = useCountdown(session?.expires_at);

  useEffect(() => {
    api.get('/batches')
      .then(({ data }) => {
        const list = data.batches || data || [];
        setBatches(list.filter((b) => b.is_active !== false));
      })
      .catch(() => toast.error('Could not load your batches'))
      .finally(() => setLoadingBatches(false));
  }, []);

  // Pure loader — no state. The poll awaits it behind a cancellation guard, so
  // a tick that lands after the page has gone cannot write to a dead tree.
  const fetchDetail = useCallback(async (id) => {
    const { data } = await api.get(`/attendance-qr/sessions/${id}`);
    return data;
  }, []);

  const refreshDetail = useCallback(async (id) => {
    try {
      setDetail(await fetchDetail(id));
    } catch { /* a closed session is still useful on screen */ }
  }, [fetchDetail]);

  useEffect(() => {
    const id = session?.session_id;
    if (!id) return undefined;
    let cancelled = false;
    const run = () => {
      fetchDetail(id)
        .then((data) => { if (!cancelled) setDetail(data); })
        .catch(() => { /* a closed session is still useful on screen */ });
    };
    run();
    const t = setInterval(run, 5000);
    return () => { cancelled = true; clearInterval(t); };
  }, [session?.session_id, fetchDetail]);

  const open = async () => {
    if (!batchId) return;
    setBusy(true);
    try {
      const body = { batch_id: Number(batchId) };
      if (geo.on) {
        body.radius_meters = Number(geo.radius) || 50;
        if (geo.lat && geo.lng) { body.latitude = Number(geo.lat); body.longitude = Number(geo.lng); }
      }
      const { data } = await api.post('/attendance-qr/sessions', body);
      setSession(data);
      setDetail(null);
      toast.success('Code is live');
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not open the code');
    } finally {
      setBusy(false);
    }
  };

  const useMyLocation = () => {
    if (!navigator.geolocation) return toast.error('This browser cannot share a location');
    navigator.geolocation.getCurrentPosition(
      (pos) => setGeo((g) => ({ ...g, lat: pos.coords.latitude.toFixed(6), lng: pos.coords.longitude.toFixed(6) })),
      () => toast.error('Location was refused. Enter the room coordinates manually.'),
    );
  };

  const close = async () => {
    setBusy(true);
    try {
      await api.post(`/attendance-qr/sessions/${session.session_id}/close`);
      toast.success('Code closed');
      refreshDetail(session.session_id);
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not close the code');
    } finally {
      setBusy(false);
    }
  };

  const scans = detail?.scans || [];

  if (!session) {
    return (
      <div className="space-y-4">
        <AudienceBar
          label="Staff console"
          hint="You are on the staff side: you open the code, the room screens it, and students check in on their own phones."
          state={<Badge variant="neutral" dot>No session</Badge>}
        />
        <Card
          icon={ClockIcon}
          title="Open a code"
          sub="Students check in once each; it dies when the window closes."
        >
          {loadingBatches ? <LoadingSpinner message="Loading batches…" /> : (
            <div className="space-y-4 max-w-md">
              <Select
                label="Batch"
                value={batchId}
                onChange={(e) => setBatchId(e.target.value)}
                className="mt-1.5 w-full h-10 px-3 rounded-ctrl bg-card border border-hair text-sm text-ink focus:outline-none focus:border-acc focus:ring-2 focus:ring-acc/20"
              >
                <option value="">Choose a batch…</option>
                {batches.map((b) => (
                  <option key={b.id} value={b.id}>{b.name}</option>
                ))}
              </Select>

              <label className="flex items-center gap-2.5 text-sm text-ink-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={geo.on}
                  onChange={(e) => setGeo((g) => ({ ...g, on: e.target.checked }))}
                  className="accent-acc"
                />
                Require students to be physically present (geo-fence)
              </label>

              {geo.on && (
                <div className="space-y-3 pl-6 border-l-2 border-hair">
                  <Input
                    label="Radius (metres)"
                    type="number" min="10" max="2000"
                    value={geo.radius}
                    onChange={(e) => setGeo((g) => ({ ...g, radius: e.target.value }))}
                  />
                  <div className="grid grid-cols-2 gap-2">
                    <Input label="Latitude" value={geo.lat} onChange={(e) => setGeo((g) => ({ ...g, lat: e.target.value }))} />
                    <Input label="Longitude" value={geo.lng} onChange={(e) => setGeo((g) => ({ ...g, lng: e.target.value }))} />
                  </div>
                  <Button size="sm" variant="secondary" className="h-10" onClick={useMyLocation} type="button">
                    <PinIcon className="w-3.5 h-3.5" />
                    Use this room’s location
                  </Button>
                </div>
              )}

              <Button onClick={open} disabled={!batchId || busy} className="h-10 w-full sm:w-auto">
                {busy ? 'Opening…' : 'Generate code'}
              </Button>

              <FlowHops active={1} hops={STAFF_HOPS} />
            </div>
          )}
        </Card>
      </div>
    );
  }

  const windowDisplay = countdown.expired
    ? 'Expired'
    : `${Math.floor(countdown.seconds / 60)}m ${String(countdown.seconds % 60).padStart(2, '0')}s`;

  return (
    <div className="space-y-4">
      <AudienceBar
        label="Staff console"
        hint="Left: the code for the room screen. Right: names as scans land. Students get a check-in form, never this console."
        state={
          <Badge variant={countdown.expired ? 'bad' : 'ok'} dot>
            {countdown.expired ? 'Session closed' : 'Session open'}
          </Badge>
        }
      />

      <Card className="p-3 sm:p-4">
        <p className="mb-1 font-mono text-micro font-bold uppercase tracking-[0.12em] text-ink-4">
          How this works
        </p>
        <FlowHops active={scans.length ? 3 : 2} hops={STAFF_HOPS} />
      </Card>

      <StatBand
        stats={[
          {
            label: 'Batch',
            value: session.batch_name || `Batch #${batchId}`,
            tone: 'text-ink',
          },
          {
            label: 'Code Window',
            value: windowDisplay,
            sub: session.ttl_seconds ? `${session.ttl_seconds}s per code, counted down` : 'Time left in this window',
            // A draining bar makes "how much of the window is left" readable
            // from across a room, which a ticking number is not.
            progress: session.ttl_seconds ? (countdown.seconds / Number(session.ttl_seconds)) * 100 : undefined,
            tone: countdown.expired ? 'text-bad-ink' : 'text-acc',
          },
          {
            label: 'Students Marked',
            value: String(scans.length),
            tone: 'text-ok-ink',
          },
          {
            label: 'Geo-Fence',
            value: session.geo_required ? `${session.radius_meters} m` : 'Off',
            tone: session.geo_required ? 'text-info-ink' : 'text-ink-3',
          },
        ]}
      />

      <div className="grid gap-4 md:grid-cols-2 md:gap-6">
        <Card
          icon={ClockIcon}
          title={session.batch_name || 'Attendance code'}
          sub={session.geo_required ? `Geo-fenced to ${session.radius_meters} m` : 'No location requirement'}
          controls={
            <Badge variant={countdown.expired ? 'bad' : 'ok'} dot>
              {countdown.expired ? 'Window Closed' : 'Live Code'}
            </Badge>
          }
        >
          <div className="flex flex-col items-center gap-3.5 py-2">
            {countdown.expired && (
              <div className="w-full rounded-inner border border-bad/20 bg-bad-tint px-3 py-2 text-center text-xs text-bad-ink">
                <span className="font-semibold">Session closed.</span> New scans are rejected — generate a new code to keep marking this class.
              </div>
            )}
            {session.qr_data_url && (
              <img
                src={session.qr_data_url}
                alt="Attendance QR code"
                className={`h-48 w-48 max-w-full rounded-ctrl border border-hair bg-card p-3 shadow-e-card sm:h-56 sm:w-56 ${
                  countdown.expired ? 'opacity-40' : ''
                }`}
              />
            )}
            <p className="select-all rounded-ctrl border border-hair bg-inset px-3 py-2 text-center font-mono text-sm font-bold tracking-[0.06em] text-ink break-all" title="The code students type on their own phone">
              {session.token}
            </p>
            <p className="-mt-2 text-micro text-ink-4">
              This is the whole code. It changes when you start a new one.
            </p>
            <p className={`text-sm font-semibold tabular-nums font-mono flex items-center gap-1.5 ${countdown.expired ? 'text-bad-ink' : 'text-ink-2'}`}>
              <ClockIcon className="w-4 h-4" />
              {countdown.expired
                ? 'Expired — generate a new code'
                : `Expires in ${Math.floor(countdown.seconds / 60)}m ${countdown.seconds % 60}s. It does not refresh itself.`}
            </p>
            <div className="w-full space-y-2 border-t border-hair pt-3">
              <p className="text-center text-micro font-mono uppercase tracking-[0.12em] text-ink-4">
                Session controls
              </p>
              <div className="flex flex-wrap justify-center gap-2">
                <Button
                  size="sm"
                  variant={countdown.expired ? 'primary' : 'secondary'}
                  className="h-10 sm:h-9"
                  onClick={open}
                  disabled={busy}
                  title="Mints a fresh code for the same batch. The one on screen stops working at once."
                >
                  Start a new code
                </Button>
                <Button size="sm" variant="secondary" className="h-10 sm:h-9" onClick={close} disabled={busy}>
                  <BanIcon className="w-4 h-4 mr-1" /> Close the window
                </Button>
              </div>
            </div>
          </div>
        </Card>

        <Card
          icon={CheckCircleIcon}
          title={`Marked so far (${scans.length})`}
          sub="Rows land here as each scan is accepted."
        >
          {scans.length ? (
            <ul className="max-h-80 overflow-y-auto divide-y divide-hair text-sm">
              {scans.map((s) => (
                <li
                  key={s.student_id}
                  className="py-2.5 flex items-center justify-between gap-3"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <div className="w-8 h-8 rounded-ctrl bg-acc-tint text-acc font-mono text-xs font-bold flex items-center justify-center shrink-0">
                      {getInitials(s.name)}
                    </div>
                    <div className="min-w-0">
                      <p className="font-semibold text-ink truncate">{s.name}</p>
                      <p className="text-xs text-ink-4 tabular-nums font-mono truncate">
                        {s.roll_number || 'No Roll #'}
                        {s.distance_meters != null ? ` · ${Math.round(s.distance_meters)} m away` : ''}
                      </p>
                    </div>
                  </div>
                  <Badge variant="ok" dot>
                    Present
                  </Badge>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState
              title="Nobody has scanned yet"
              helper="Students open Attendance on their own phone and enter the code you are showing. A row lands here as each one is accepted."
            />
          )}
        </Card>
      </div>
    </div>
  );
}

function StudentPanel() {
  // A camera scan lands here as ?token=... . Prefilling it is what makes the
  // printed QR actually work; before this the code was decoded into a URL
  // nothing read, so a scan opened the app and marked nothing.
  //
  // Read once during the initial render (lazy useState) rather than in an
  // effect: an effect would set the same state right after mount, which is the
  // extra render React's set-state-in-effect rule flags.
  const [token, setToken] = useState(() => {
    try {
      return new URLSearchParams(window.location.search).get('token')?.trim() || '';
    } catch {
      return '';
    }
  });
  const [busy, setBusy] = useState(false);
  const [coords, setCoords] = useState(null);
  const [fromScan, setFromScan] = useState(() => {
    try {
      return Boolean(new URLSearchParams(window.location.search).get('token')?.trim());
    } catch {
      return false;
    }
  });

  const share = () => {
    if (!navigator.geolocation) return toast.error('This browser cannot share a location');
    navigator.geolocation.getCurrentPosition(
      (p) => {
        setCoords({ latitude: p.coords.latitude, longitude: p.coords.longitude });
        toast.success('Location attached to your scan');
      },
      () => toast.error('Location refused — the teacher may still accept a manual mark'),
    );
  };

  const submit = async (e) => {
    e.preventDefault();
    if (!token.trim()) return;
    setBusy(true);
    try {
      const { data } = await api.post('/attendance-qr/scan', { token: token.trim(), ...coords });
      toast.success(data.message || 'Attendance marked');
      setToken('');
      setFromScan(false);
      // Drop the scanned code from the address bar, otherwise a refresh
      // re-fills a code that has already been spent.
      if (fromScan) window.history.replaceState(null, '', window.location.pathname);
    } catch (err) {
      toast.error(err?.response?.data?.error || 'That code did not work');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <AudienceBar
        tone="info"
        label="Student check-in"
        hint="Your phone is the check-in device. Your teacher opens a code in class and you enter it below."
        state={<Badge variant="info" dot>One scan per student</Badge>}
      />

      <Card
        icon={CheckCircleIcon}
        title="Mark my attendance"
        sub="Type the code your teacher shows."
      >
        <form onSubmit={submit} className="space-y-3.5 max-w-md">
          <Input
            label="Attendance code"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder="paste or type the code"
            required
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button type="submit" disabled={busy || !token.trim()}>
              {busy ? 'Submitting…' : 'Mark me present'}
            </Button>
            <Button type="button" size="sm" variant="secondary" className="h-10 sm:h-9" onClick={share}>
              {coords ? 'Location attached ✓' : 'Attach my location'}
            </Button>
          </div>
          <p className="text-xs text-ink-4">
            One check-in per student. You will see a confirmation the moment it is accepted, and
            your name appears on your teacher's list. The code stops working when the teacher
            closes it or the timer runs out; if the class is geo-fenced, submit from the room.
          </p>

          <FlowHops active={2} hops={STUDENT_HOPS} />
        </form>
      </Card>
    </div>
  );
}

export default function AttendanceQrPage() {
  const user = useAuthStore((s) => s.user);
  const staff = useMemo(() => isStaff(user?.role), [user?.role]);

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* §4.7 Page Header */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">
              CLASSROOM ROLL-CALL
            </p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">
              QR Attendance Register
            </h1>
            <p className="text-body-sm text-ink-3 mt-1">
              One short-lived code per class window, one check-in per student, optional campus geo-fence
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <Badge variant="accent" dot>
              {staff ? 'Instructor Console' : 'Student Check-In'}
            </Badge>
          </div>
        </div>

        {staff ? <StaffPanel /> : <StudentPanel />}
      </div>
    </DashboardLayout>
  );
}

