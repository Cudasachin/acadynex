import { useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import api from '../services/api';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import Button from '../components/Button';
import Badge from '../components/Badge';
import Input from '../components/Input';
import EmptyState from '../components/EmptyState';
import { SkeletonDashboard, SkeletonLine } from '../components/Skeleton';
import {
  ProfileIcon, DevicePhoneIcon, BanIcon, ShieldIcon, CheckCircleIcon,
} from '../components/Icon';
import { DateCell } from '../components/data/cells';
import { useAuthStore } from '../stores/authStore';
import { useConfirm } from '../hooks/useConfirm';
import { useFileUrl } from '../utils/fileUrl';

/**
 * Profile — the details a person owns about themselves.
 *
 * Email is shown but not editable: it is the single identity across institutes
 * (011_tenancy.sql deliberately keeps users.email globally unique), so letting a
 * user change it here would silently move their login for every institute they
 * belong to.
 *
 * Devices come from `GET /auth/devices`, which is the real model: up to three
 * named devices per student, each self-retirable, an unknown one asking for an
 * emailed code instead of being refused. `users.locked_device_id` still exists
 * but no longer gates sign-in, so nothing on this page reads it — a "Device
 * Bound" badge driven by that column told a student their account was broken
 * when it was not.
 */

/** How the device got enrolled, in words a student can act on. */
const SOURCE_COPY = {
  otp: 'added after an emailed code',
  auto: 'added automatically at first sign-in',
  admin: 'added by your institute office',
};

/** A device nobody has signed in with for 30 days is worth mentioning. */
const STALE_AFTER_DAYS = 30;

function isStale(device) {
  if (!device.active || !device.last_seen_at) return false;
  const seen = new Date(device.last_seen_at).getTime();
  if (!Number.isFinite(seen)) return false;
  return Date.now() - seen > STALE_AFTER_DAYS * 24 * 60 * 60 * 1000;
}

/**
 * One device, as a container rather than a text row.
 * Presentational only — it holds no hooks, so the parent's hook order is safe.
 */
function DeviceTile({ device, current, removing, onRemove }) {
  const surface = current
    ? 'bg-inset border border-hair border-l-4 border-l-acc'
    : isStale(device)
      ? 'bg-inset border border-hair border-l-4 border-l-warn'
      : device.active
        ? 'bg-inset border border-hair'
        : 'bg-slab border border-hair';

  const uses = Number(device.seen_count);
  const useText = Number.isFinite(uses)
    ? `${uses} sign-in${uses === 1 ? '' : 's'}`
    : 'sign-ins not recorded';
  const sourceText = SOURCE_COPY[device.source] || 'added at sign-in';

  return (
    <li className={`${surface} rounded-ctrl p-3.5 flex flex-wrap items-start gap-3`}>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2 flex-wrap">
          <p className={`text-sm font-semibold truncate ${device.active ? 'text-ink' : 'text-ink-3'}`}>
            {device.label || 'Unnamed device'}
          </p>
          {current && (
            <span className="inline-flex items-center gap-1 rounded-full bg-acc text-on-acc px-2 py-0.5 text-micro font-bold uppercase tracking-[0.12em] shrink-0">
              <CheckCircleIcon className="w-3 h-3" />
              This device
            </span>
          )}
          {!device.active && (
            <span className="inline-flex items-center rounded-full bg-tile text-ink-3 px-2 py-0.5 text-micro font-semibold uppercase tracking-[0.12em] shrink-0">
              Retired
            </span>
          )}
          {isStale(device) && (
            <span className="inline-flex items-center rounded-full border border-warn/30 text-warn-ink px-2 py-0.5 text-micro font-semibold shrink-0">
              Unused for over a month
            </span>
          )}
        </div>

        <p className="text-micro text-ink-3 mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="font-mono text-micro uppercase tracking-[0.12em] text-ink-4">Last seen</span>
          <DateCell value={device.last_seen_at} />
          <span className="text-ink-4 font-mono">{device.last_ip || 'no address recorded'}</span>
          <span className="text-ink-4">·</span>
          <span className="text-ink-3">{useText}</span>
        </p>

        <p className="text-micro text-ink-4 mt-1">
          {sourceText} · first seen {device.first_seen_at ? new Date(device.first_seen_at).toLocaleDateString('en-IN') : '—'}
        </p>
      </div>

      {device.active && (
        <button
          type="button"
          onClick={() => onRemove(device)}
          disabled={removing}
          className="h-8 px-3 rounded-ctrl text-xs font-semibold text-ink-2 bg-card border border-hair hover:text-bad hover:border-bad/40 transition-colors active:scale-[0.98] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed shrink-0"
        >
          {removing ? 'Removing…' : 'Remove'}
        </button>
      )}
    </li>
  );
}

export default function ProfilePage() {
  const storeUser = useAuthStore((s) => s.user);
  const updateUser = useAuthStore((s) => s.updateUser);
  const confirm = useConfirm();
  const [me, setMe] = useState(null);
  const [form, setForm] = useState({ name: '', phone: '', bio: '', avatar: '' });
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const [devices, setDevices] = useState([]);
  const [deviceLimit, setDeviceLimit] = useState(3);
  const [devicesLoading, setDevicesLoading] = useState(true);
  const [devicesError, setDevicesError] = useState('');
  const [removingId, setRemovingId] = useState(null);
  const [currentIp, setCurrentIp] = useState('');
  const [deviceReload, setDeviceReload] = useState(0);

  const savedPhotoUrl = useFileUrl(me?.photo || '');
  const avatarFallbackUrl = useFileUrl(form.avatar || '');
  // Display only: the profile photo is set by institute staff, never here.
  const displayPhoto = savedPhotoUrl || avatarFallbackUrl;

  // Only students are gated at sign-in, so only students load a device list.
  // storeUser carries the role immediately; `me` confirms it once /auth/me lands.
  const roleKey = String(me?.role || storeUser?.role || '').toLowerCase();
  const isStudent = roleKey === 'student';

  useEffect(() => {
    api.get('/auth/me')
      .then(({ data }) => {
        const u = data.user || data;
        setMe(u);
        setForm({ name: u.name || '', phone: u.phone || '', bio: u.bio || '', avatar: u.avatar || '' });
      })
      .catch(() => toast.error('Could not load your profile'))
      .finally(() => setLoading(false));
  }, []);

  const dirty = useMemo(
    () => me && (form.name !== (me.name || '') || form.phone !== (me.phone || '')
      || form.bio !== (me.bio || '') || form.avatar !== (me.avatar || '')),
    [form, me],
  );

  const fetchDevices = async () => {
    const { data } = await api.get('/auth/devices');
    return {
      list: Array.isArray(data.devices) ? data.devices : [],
      cap: Number(data.limit || data.active_limit) || 3,
    };
  };

  useEffect(() => {
    if (!isStudent) return undefined;
    let cancelled = false;
    fetchDevices()
      .then(({ list, cap }) => {
        if (cancelled) return;
        setDevices(list);
        setDeviceLimit(cap);
      })
      .catch((err) => {
        if (!cancelled) setDevicesError(err?.response?.data?.error || 'Could not load your devices');
      })
      .finally(() => { if (!cancelled) setDevicesLoading(false); });
    return () => { cancelled = true; };
  }, [isStudent, deviceReload]);

  // /auth/devices gives no "is this the browser I am sitting in" flag, and the
  // device row's token hash is never returned, so the only honest signals are
  // the current session's address (from /auth/sessions) and last_seen_at.
  useEffect(() => {
    if (!isStudent) return undefined;
    let cancelled = false;
    api.get('/auth/sessions')
      .then(({ data }) => {
        if (cancelled) return;
        const current = (data.sessions || []).find((s) => s.current);
        setCurrentIp(current?.ip || '');
      })
      .catch(() => { if (!cancelled) setCurrentIp(''); });
    return () => { cancelled = true; };
  }, [isStudent]);

  const activeDevices = useMemo(() => devices.filter((d) => d.active), [devices]);

  const currentDeviceId = useMemo(() => {
    if (activeDevices.length === 0) return null;
    const byRecency = (a, b) => new Date(b.last_seen_at || 0).getTime()
      - new Date(a.last_seen_at || 0).getTime();
    const sameIp = currentIp ? activeDevices.filter((d) => d.last_ip && d.last_ip === currentIp) : [];
    const candidates = sameIp.length > 0 ? sameIp : activeDevices;
    return [...candidates].sort(byRecency)[0].id;
  }, [activeDevices, currentIp]);

  const retryDevices = () => {
    setDevicesLoading(true);
    setDevicesError('');
    setDeviceReload((n) => n + 1);
  };

  const removeDevice = async (device) => {
    const ok = await confirm({
      title: 'Remove this device?',
      message: 'That machine is signed out and has to confirm a fresh emailed code before it can sign in again. Your other enrolled devices are unaffected. If this is the browser you are using now, you are signed out here too.',
      detail: device.label || 'Unnamed device',
      confirmLabel: 'Remove device',
    });
    if (!ok) return;
    setRemovingId(device.id);
    try {
      const { data } = await api.delete(`/auth/devices/${device.id}`);
      toast.success(data?.message || 'Device removed');
      const { list, cap } = await fetchDevices();
      setDevices(list);
      setDeviceLimit(cap);
      setDevicesError('');
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not remove that device');
    } finally {
      setRemovingId(null);
    }
  };

  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const { data } = await api.put('/auth/profile', form);
      const next = data.user || data;
      setMe(next);
      updateUser(next);
      toast.success('Profile updated');
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not save your profile');
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <DashboardLayout>
        <div className="max-w-7xl mx-auto space-y-6">
          <SkeletonDashboard />
        </div>
      </DashboardLayout>
    );
  }

  const user = me || storeUser || {};
  const roleLabel = String(user.role || 'student').replace('_', ' ');
  const initials = (form.name || user.name || '?')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part[0])
    .join('')
    .toUpperCase() || '?';

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* §4.7 Page Header */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">
              ACCOUNT & IDENTITY
            </p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">
              My Profile
            </h1>
            <p className="text-body-sm text-ink-3 mt-1 capitalize">
              {roleLabel}
              {user.tenant_name ? ` · ${user.tenant_name}` : ' · Verified Institutional Identity'}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Badge variant="accent" dot className="capitalize">
              {roleLabel}
            </Badge>
            {isStudent && (
              <Badge
                variant={devicesLoading || devicesError ? 'neutral' : activeDevices.length >= deviceLimit ? 'warn' : 'ok'}
                dot
              >
                {devicesLoading
                  ? 'Loading devices'
                  : devicesError
                    ? 'Devices unavailable'
                    : `${activeDevices.length} of ${deviceLimit} devices`}
              </Badge>
            )}
          </div>
        </div>

        {/* 12-Column Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left 4 cols: Identity Summary Card */}
          <div className="lg:col-span-4 space-y-6">
            <Card className="p-6">
              <div className="flex flex-col items-start">
                {displayPhoto ? (
                  <img
                    src={displayPhoto}
                    alt={form.name || 'Profile photo'}
                    className="w-20 h-20 rounded-card object-cover border border-hair shadow-e-card"
                  />
                ) : (
                  <div className="w-20 h-20 rounded-card bg-acc-tint text-acc font-mono text-2xl font-bold flex items-center justify-center border border-acc-hair">
                    {initials}
                  </div>
                )}

                {/* Display only: only institute staff can add or replace the photo. */}
                <p className="mt-3 text-micro text-ink-4">
                  {savedPhotoUrl
                    ? 'Your institute sets this photo. Ask the office to change it.'
                    : 'No institute photo yet, so your avatar link below is used instead.'}
                </p>

                <div className="mt-4 min-w-0 w-full">
                  <div className="flex items-center gap-2 flex-wrap">
                    <h2 className="text-h4 font-bold text-ink truncate">
                      {form.name || user.name || 'Unnamed User'}
                    </h2>
                    <Badge variant="accent" className="capitalize">
                      {roleLabel}
                    </Badge>
                  </div>
                  {form.bio && (
                    <p className="text-xs text-ink-3 mt-1.5 leading-relaxed">{form.bio}</p>
                  )}
                </div>

                <dl className="mt-5 pt-4 border-t border-hair w-full space-y-3 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-ink-4 uppercase tracking-wider font-mono text-micro">Sign-In Email</dt>
                    <dd className="text-ink-2 font-mono truncate">{user.email || '—'}</dd>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-ink-4 uppercase tracking-wider font-mono text-micro">Phone</dt>
                    <dd className="text-ink-2 font-mono tabular-nums">{form.phone || user.phone || 'Not set'}</dd>
                  </div>
                  {user.tenant_name && (
                    <div className="flex items-center justify-between gap-2">
                      <dt className="text-ink-4 uppercase tracking-wider font-mono text-micro">Institute</dt>
                      <dd className="text-ink-2 font-medium truncate">{user.tenant_name}</dd>
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-ink-4 uppercase tracking-wider font-mono text-micro">Sign-In Devices</dt>
                    <dd>
                      {isStudent ? (
                        <Badge variant={devicesLoading || devicesError ? 'neutral' : activeDevices.length >= deviceLimit ? 'warn' : 'ok'} dot>
                          {devicesLoading || devicesError ? 'Not loaded' : `${activeDevices.length} of ${deviceLimit} in use`}
                        </Badge>
                      ) : (
                        <span className="text-ink-3">Staff — not device-gated</span>
                      )}
                    </dd>
                  </div>
                </dl>
              </div>
            </Card>
          </div>

          {/* Right 8 cols: Personal Details Form + Registered Hardware Device */}
          <div className="lg:col-span-8 space-y-6">
            <Card
              icon={ProfileIcon}
              title="Personal Details"
              sub="What your teachers, batchmates and receipts show."
            >
              <form onSubmit={save} className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <Input
                    label="Full name"
                    value={form.name}
                    onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                    error={form.name.trim().length < 2 ? 'Enter your full name' : undefined}
                    required
                  />
                  <Input
                    label="Phone"
                    value={form.phone}
                    onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))}
                    placeholder="9876543210"
                  />
                </div>

                <div>
                  <label className="block text-label-sm font-semibold mb-1.5 text-ink-2">Email</label>
                  <input
                    value={user.email || ''}
                    readOnly
                    disabled
                    className="w-full h-11 px-3.5 rounded-ctrl bg-inset text-ink-3 border border-hair text-sm font-mono cursor-not-allowed"
                  />
                  <p className="text-micro text-ink-4 mt-1.5">
                    Email is your sign-in identity. Ask the office to change it — it moves your login
                    for every institute you belong to.
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <Input
                    label="Avatar link"
                    hint="Used only when your institute has not set a photo for you."
                    type="url"
                    value={form.avatar}
                    onChange={(e) => setForm((f) => ({ ...f, avatar: e.target.value }))}
                    placeholder="https://…"
                  />
                  <Input
                    label="About (shown on your ID card)"
                    value={form.bio}
                    onChange={(e) => setForm((f) => ({ ...f, bio: e.target.value }))}
                    placeholder="Batch, roll number, or short note"
                  />
                </div>

                <div className="flex items-center gap-2.5 pt-2 border-t border-hair">
                  <Button type="submit" disabled={!dirty || busy || form.name.trim().length < 2}>
                    {busy ? 'Saving…' : 'Save changes'}
                  </Button>
                  {dirty && !busy && (
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={() =>
                        setForm({
                          name: user.name || '',
                          phone: user.phone || '',
                          bio: user.bio || '',
                          avatar: user.avatar || '',
                        })
                      }
                    >
                      Discard
                    </Button>
                  )}
                </div>
              </form>
            </Card>

            {isStudent ? (
              <Card
                icon={DevicePhoneIcon}
                title="My Devices"
                sub={`Browsers you are allowed to sign in from — up to ${deviceLimit} at a time.`}
                controls={
                  !devicesLoading && !devicesError && (
                    <Badge variant={activeDevices.length >= deviceLimit ? 'warn' : 'neutral'}>
                      {activeDevices.length} of {deviceLimit} in use
                    </Badge>
                  )
                }
              >
                {devicesLoading ? (
                  <div className="space-y-3" aria-busy="true">
                    <SkeletonLine height="h-[74px]" />
                    <SkeletonLine height="h-[74px]" />
                    <p className="text-micro text-ink-4">Loading your device list…</p>
                  </div>
                ) : devicesError ? (
                  <div className="rounded-ctrl bg-inset border border-hair border-l-4 border-l-bad p-3.5 flex flex-wrap items-center justify-between gap-3">
                    <p className="text-sm text-ink-2 min-w-0 flex-1">{devicesError}</p>
                    <Button size="xs" variant="secondary" onClick={retryDevices}>
                      Try again
                    </Button>
                  </div>
                ) : devices.length === 0 ? (
                  <EmptyState
                    icon={DevicePhoneIcon}
                    title="No devices registered yet"
                    helper="This account has never completed a sign-in, so there is nothing listed. Nothing is blocking you: the first browser you sign in from registers itself, and you will see it here."
                  />
                ) : (
                  <div className="space-y-4">
                    <p className="text-fine text-ink-3">
                      <span className="font-semibold text-ink tabular-nums">{activeDevices.length}</span>
                      {' '}of{' '}
                      <span className="font-semibold text-ink tabular-nums">{deviceLimit}</span>
                      {' '}device slots in use
                      {activeDevices.length >= deviceLimit
                        ? ' — at the limit, so a new sign-in replaces the least recently used device.'
                        : '.'}
                    </p>

                    <ul className="space-y-3">
                      {devices.map((device) => (
                        <DeviceTile
                          key={device.id}
                          device={device}
                          current={device.id === currentDeviceId}
                          removing={removingId === device.id}
                          onRemove={removeDevice}
                        />
                      ))}
                    </ul>

                    <div className="rounded-ctrl bg-inset border border-hair border-l-4 border-l-warn p-3.5">
                      <p className="text-xs text-ink-2 flex items-start gap-2 leading-relaxed">
                        <BanIcon className="w-4 h-4 text-warn shrink-0 mt-0.5" />
                        <span>
                          Removing a device signs <strong className="text-ink-2">that device</strong> out and
                          makes it confirm a fresh emailed code before it can sign in again. Your other devices
                          keep working. If the device marked &ldquo;this device&rdquo; is the one you are sitting
                          at, removing it signs you out here as well. If a machine you no longer own is listed,
                          remove it.
                        </span>
                      </p>
                    </div>

                    <p className="text-micro text-ink-4 leading-relaxed">
                      A new browser is not blocked — it is sent a 6-digit code to the email on this account.
                      The device marked &ldquo;this device&rdquo; is the best match for where you are sitting,
                      taken from the most recent sign-in; it is a label, not a guarantee.
                    </p>
                  </div>
                )}
              </Card>
            ) : (
              <Card
                icon={ShieldIcon}
                title="Device Sign-In"
                sub="How device limits apply to a staff account."
              >
                <div className="rounded-ctrl bg-inset border border-hair border-l-4 border-l-acc p-3.5">
                  <p className="text-xs text-ink-2 leading-relaxed">
                    The three-device rule and the emailed code apply to <strong className="text-ink-2">student</strong>{' '}
                    accounts. Staff accounts, including yours, are not device-gated at sign-in, so there is no
                    device list to manage here. To see and end the machines your account is signed in on, use
                    <strong className="text-ink-2"> Settings → Where You Are Signed In</strong>.
                  </p>
                </div>
              </Card>
            )}
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}
