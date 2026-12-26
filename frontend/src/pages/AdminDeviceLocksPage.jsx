import { useState, useEffect, useMemo } from 'react';
import toast from 'react-hot-toast';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import StatBand from '../components/StatBand';
import EmptyState from '../components/EmptyState';
import Button from '../components/Button';
import Badge from '../components/Badge';
import { DevicePhoneIcon, ShieldIcon, PinIcon } from '../components/Icon';
import { SkeletonListPage } from '../components/Skeleton';
import api from '../services/api';
import DataGrid from '../components/data/DataGrid';
import { IdentityCell, StatusCell, DateCell } from '../components/data/cells';
import { usePermissions } from '../hooks/usePermissions';
import { useConfirm } from '../hooks/useConfirm';

/**
 * Device oversight.
 *
 * WHAT IS REAL HERE TODAY: `GET /admin/users` still returns the legacy
 * `locked_device_id` / `device_name` columns. They are leftovers of the old
 * one-browser-string rule; 045_student_devices.sql left them in place so the
 * reset endpoint would not break mid-deploy, and the new sign-in gate ignores
 * them. Every column below that reads them says "legacy" so nobody mistakes it
 * for the current model.
 *
 * WHAT IS NOT AVAILABLE: the live device rows (`student_devices` — label,
 * last_seen_at, last_ip, seen_count, cap of 3) have no admin endpoint. Only
 * `GET /auth/devices` exists and it is scoped to whoever is signed in, so this
 * page cannot see another student's devices, cannot count them against the cap,
 * and cannot group accounts by shared address. That is stated on the page rather
 * than filled with invented numbers.
 */

/** Enrolled-device cap in the current model. Displayed as policy text, sourced
 *  from the server on /auth/devices when a student reads it; here it is the
 *  documented constant used only in explanatory copy. */
const DEVICE_CAP = 3;

function useSortState() {
  const [sort, setSort] = useState({ key: 'name', dir: 'asc' });
  const onSort = (key) => setSort((prev) => ({
    key,
    dir: prev.key === key && prev.dir === 'asc' ? 'desc' : 'asc',
  }));
  return { sort, onSort };
}

export default function AdminDeviceLocksPage() {
  const confirm = useConfirm();
  const [users, setUsers] = useState([]);
  const [sharedIps, setSharedIps] = useState([]);
  const [deviceLimit, setDeviceLimit] = useState(3);
  const [channelHealth, setChannelHealth] = useState(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [search, setSearch] = useState('');
  const [resetBusy, setResetBusy] = useState(null);
  const [revokeBusy, setRevokeBusy] = useState(null);
  const { sort, onSort } = useSortState();
  const { canWrite } = usePermissions();

  // Pure fetch — it sets nothing, so both the mount effect and the manual
  // refresh can call it without an effect driving a cascade of setState.
  //
  // The endpoint returns its own shape; it is mapped onto the row fields this
  // page already renders rather than rewriting the grid around it.
  const fetchOverview = async () => {
    const [res, health] = await Promise.all([
      api.get('/admin/device-lock/overview'),
      // The gate fails open when no channel can deliver a code. That is the
      // right trade, but only if somebody can see it — so this page asks.
      api.get('/admin/device-lock/health').catch(() => null),
    ]);
    const data = res.data || {};
    return {
      students: (data.students || []).map((s) => ({
        id: s.user_id,
        name: s.user_name,
        email: s.user_email,
        roll_number: s.roll_number,
        role: 'student',
        status: s.status,
        locked_device_id: s.legacy_locked_device_id,
        device_name: s.legacy_device_name,
        device_count: s.device_count,
        at_limit: s.at_limit,
        last_seen_at: s.last_seen_at,
        devices: s.devices || [],
      })),
      sharedIps: data.shared_ips || [],
      limit: data.limit || 3,
      health: health ? health.data : null,
    };
  };

  const applyOverview = (overview) => {
    setUsers(overview.students);
    setSharedIps(overview.sharedIps);
    setDeviceLimit(overview.limit);
    setChannelHealth(overview.health || null);
  };

  const refresh = async () => {
    setRefreshing(true);
    try {
      applyOverview(await fetchOverview());
    } catch {
      toast.error('Failed to reload the student roster');
    } finally {
      setRefreshing(false);
    }
  };

  const revokeDevice = async (student, device) => {
    if (!(await confirm({
      title: 'Remove this device?',
      message: 'That device is signed out immediately and will need a fresh email code before it can sign in again. The student keeps their other devices.',
      detail: `${device.label} — ${student.name}`,
      confirmLabel: 'Remove device',
    }))) return;
    setRevokeBusy(device.id);
    try {
      await api.post(`/admin/device-lock/${student.id}/devices/${device.id}/revoke`);
      toast.success('Device removed');
      applyOverview(await fetchOverview());
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not remove that device');
    } finally {
      setRevokeBusy(null);
    }
  };

  useEffect(() => {
    let cancelled = false;
    fetchOverview()
      .then((overview) => { if (!cancelled) applyOverview(overview); })
      .catch(() => { if (!cancelled) toast.error('Failed to load the student roster'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  const handleResetDevice = async (student) => {
    if (!(await confirm({
      title: 'Clear this legacy device lock?',
      message: 'This only clears the old locked_device_id column and notifies the student. It does not touch the devices enrolled under the current model — those are managed by the student on their own Profile page. A student stuck at the device limit does not need this button.',
      detail: student.name,
      confirmLabel: 'Clear legacy lock',
    }))) return;
    setResetBusy(student.id);
    try {
      await api.post(`/admin/users/${student.id}/reset-device`);
      toast.success(`Legacy device lock cleared for ${student.name}`);
      setUsers((prev) => prev.map((u) => (u.id === student.id
        ? { ...u, locked_device_id: null, device_name: null }
        : u)));
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not clear the legacy lock');
    } finally {
      setResetBusy(null);
    }
  };

  const students = useMemo(
    () => users.filter((u) => String(u.role || '').toLowerCase() === 'student'),
    [users],
  );

  const legacyLocked = useMemo(
    () => students.filter((u) => Boolean(u.locked_device_id)),
    [students],
  );

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = q
      ? students.filter((u) => [u.name, u.email, u.phone, u.device_name]
        .some((v) => String(v || '').toLowerCase().includes(q)))
      : students;
    const dir = sort.dir === 'desc' ? -1 : 1;
    return [...filtered].sort((a, b) => {
      if (sort.key === 'legacy') {
        return dir * ((a.locked_device_id ? 1 : 0) - (b.locked_device_id ? 1 : 0));
      }
      // Device count is a number, not a string: falling through to
      // localeCompare below would sort "10" before "2".
      if (sort.key === 'devices') {
        return dir * ((a.device_count || 0) - (b.device_count || 0));
      }
      if (sort.key === 'created_at') {
        return dir * (new Date(a.created_at || 0).getTime() - new Date(b.created_at || 0).getTime());
      }
      return dir * String(a[sort.key] || '').localeCompare(String(b[sort.key] || ''));
    });
  }, [students, search, sort]);

  if (loading) {
    return (
      <DashboardLayout>
        <div className="max-w-7xl mx-auto">
          <SkeletonListPage rows={6} />
        </div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Header (§4.7 rhythm) */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">Platform Security</p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">Device Sign-In Oversight</h1>
            <p className="text-body-sm text-ink-3 mt-1 max-w-2xl">
              A student now keeps up to {DEVICE_CAP} named devices of their own. An unrecognised
              browser is confirmed with an emailed code instead of being refused, so the old
              &ldquo;contact the admin&rdquo; lockout is gone.
            </p>
          </div>
          <div className="bg-card border border-hair rounded-full px-3.5 py-1.5 shadow-e-card flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-acc" />
            <span className="text-xs font-medium text-ink-2 font-mono">
              Device cap: <strong className="text-ink font-bold tabular-nums">{DEVICE_CAP} per student</strong>
            </span>
          </div>
        </div>

        <StatBand
          stats={[
            { label: 'Students On Roll', value: students.length },
            {
              label: 'Legacy Locks Still Recorded',
              value: legacyLocked.length,
              sub: 'Cleared from users.locked_device_id only',
              tone: legacyLocked.length > 0 ? 'text-warn' : 'text-ink',
            },
            {
              label: 'Never Legacy-Locked',
              value: students.length - legacyLocked.length,
              sub: 'Nothing to clear on these accounts',
              tone: 'text-ink',
            },
          ]}
        />

        {/* Two honest panels: what the model is, and what this page cannot see. */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <Card className="p-4 border-l-4 border-l-acc">
            <div className="flex items-start gap-3">
              <span className="w-8 h-8 rounded-chip bg-inset text-ink-2 grid place-items-center shrink-0">
                <ShieldIcon className="w-4 h-4" />
              </span>
              <div className="min-w-0">
                <h2 className="text-h4 font-bold text-ink">How sign-in works now</h2>
                <ul className="mt-2 space-y-1.5 text-fine text-ink-3 leading-relaxed list-disc pl-4">
                  <li>Each device is a token the server issues, not a string the browser invents, so a second browser on the same laptop no longer trips a block.</li>
                  <li>An unknown device gets a 6-digit code by email. Over the cap of {DEVICE_CAP}, the least recently used device retires itself automatically.</li>
                  <li>Students retire their own devices from Profile &rarr; My Devices. Staff do not need to intervene for a student who simply changed phone.</li>
                  <li>Simultaneous use is still refused by the session layer, which is the control that actually stops one subscription being used by several people.</li>
                </ul>
              </div>
            </div>
          </Card>

          {channelHealth && channelHealth.degraded ? (
            <Card className="p-4 border border-hair border-l-4 border-l-bad bg-inset">
              <div className="flex items-start gap-3">
                <span className="w-8 h-8 rounded-chip bg-card text-bad-ink grid place-items-center shrink-0 ring-1 ring-hair">
                  <ShieldIcon className="w-4 h-4" />
                </span>
                <div className="min-w-0 flex-1">
                  <h2 className="text-h4 font-bold text-ink">Sign-in codes cannot be delivered right now</h2>
                  <p className="mt-1.5 text-fine text-ink-3 leading-relaxed">
                    {channelHealth.impact}
                  </p>
                  <ul className="mt-2 space-y-1 text-fine text-ink-3 list-disc pl-4">
                    {(channelHealth.problems || []).map((problem) => (
                      <li key={problem}>{problem}</li>
                    ))}
                  </ul>
                  <p className="mt-2 text-micro text-ink-4 leading-relaxed">
                    Students are still able to sign in — the check falls back to registering the device
                    automatically rather than locking anyone out. Fix the channel, then remove any device
                    you now distrust from the list below.
                  </p>
                </div>
              </div>
            </Card>
          ) : null}

          <Card className={`p-4 border-l-4 ${sharedIps.length ? 'border-l-warn' : 'border-l-ok'}`}>
            <div className="flex items-start gap-3">
              <span className="w-8 h-8 rounded-chip bg-inset text-ink-2 grid place-items-center shrink-0">
                <PinIcon className="w-4 h-4" />
              </span>
              <div className="min-w-0 flex-1">
                <h2 className="text-h4 font-bold text-ink">
                  {sharedIps.length
                    ? `${sharedIps.length} address${sharedIps.length === 1 ? '' : 'es'} shared by more than one student`
                    : 'No student account shares an address with another'}
                </h2>
                <p className="mt-1.5 text-fine text-ink-3 leading-relaxed">
                  A device cap does not catch a reseller — one person selling twelve logins will happily use twelve
                  phones. The pattern that actually indicates it is one network carrying many student accounts. This
                  groups enrolled devices and live sessions by address, students only.
                </p>

                {sharedIps.length > 0 ? (
                  <ul className="mt-3 space-y-2">
                    {sharedIps.map((group) => (
                      <li key={group.ip} className="rounded-ctrl bg-inset border border-hair p-2.5">
                        <p className="text-fine font-mono text-ink-2">
                          {group.ip}
                          <span className="text-ink-4"> · {group.user_count} student accounts</span>
                        </p>
                        <p className="mt-1 text-fine text-ink-3">
                          {group.users.map((u) => u.name).join(', ')}
                        </p>
                      </li>
                    ))}
                  </ul>
                ) : null}

                <p className="mt-2.5 text-micro text-ink-4 leading-relaxed">
                  A shared address is a reason to look, not proof of anything: a hostel, a coaching centre lab and a
                  family with two children all legitimately share one connection. Compare the accounts against their
                  enrolled devices before acting.
                </p>
              </div>
            </div>
          </Card>
        </div>

        {/* Roster */}
        <div>
          <DataGrid
            ariaLabel="Student device records"
            columns={[
              {
                key: 'name',
                header: 'Student',
                sortable: true,
                render: (r) => (
                  <IdentityCell name={r.name || 'Unnamed'} secondary={r.email} seed={r.id} compact />
                ),
              },
              {
                key: 'phone',
                header: 'Phone',
                sortable: true,
                hideBelow: 'md',
                render: (r) => (
                  <span className="text-fine font-mono text-ink-3">{r.phone || '—'}</span>
                ),
              },
              {
                key: 'legacy',
                header: 'Legacy lock',
                sortable: true,
                render: (r) => (
                  <div className="min-w-0">
                    <StatusCell
                      label={r.locked_device_id ? 'Recorded (unused by sign-in)' : 'No legacy lock'}
                      toneName={r.locked_device_id ? 'warn' : 'neutral'}
                    />
                    <p className="text-micro text-ink-4 mt-0.5 truncate max-w-[220px]">
                      {r.locked_device_id
                        ? `${r.device_name || 'Unnamed device'} · ${String(r.locked_device_id).slice(0, 18)}…`
                        : 'Nothing stored on the account'}
                    </p>
                  </div>
                ),
              },
              {
                key: 'devices',
                header: `Enrolled devices (of ${deviceLimit})`,
                sortable: true,
                hideBelow: 'lg',
                render: (r) => {
                  const active = (r.devices || []).filter((d) => d.active);
                  if (active.length === 0) {
                    return <span className="text-micro text-ink-4">None registered yet</span>;
                  }
                  return (
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className={`text-fine font-mono tabular-nums ${r.at_limit ? 'text-warn-ink' : 'text-ink-2'}`}>
                          {active.length}/{deviceLimit}
                        </span>
                        {r.at_limit ? <Badge variant="warn">At limit</Badge> : null}
                      </div>
                      <ul className="mt-1 space-y-0.5">
                        {active.map((d) => (
                          <li key={d.id} className="flex items-center gap-1.5 text-micro text-ink-3 min-w-0">
                            <span className="truncate">{d.label}</span>
                            {canWrite('users') ? (
                              <button
                                type="button"
                                disabled={revokeBusy === d.id}
                                onClick={() => revokeDevice(r, d)}
                                className="shrink-0 text-ink-4 hover:text-bad underline decoration-dotted cursor-pointer disabled:opacity-50"
                              >
                                {revokeBusy === d.id ? '…' : 'remove'}
                              </button>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    </div>
                  );
                },
              },
              {
                key: 'created_at',
                header: 'Account created',
                sortable: true,
                hideBelow: 'lg',
                render: (r) => <DateCell value={r.created_at} />,
              },
              {
                key: 'action',
                header: '',
                align: 'right',
                render: (r) => (r.locked_device_id && canWrite('users') ? (
                  <Button
                    size="xs"
                    variant="secondary"
                    disabled={resetBusy === r.id}
                    onClick={() => handleResetDevice(r)}
                  >
                    {resetBusy === r.id ? 'Clearing…' : 'Clear legacy'}
                  </Button>
                ) : (
                  <span className="text-micro text-ink-4">—</span>
                )),
              },
            ]}
            rows={rows}
            rowKey="id"
            loading={refreshing}
            sort={sort}
            onSort={onSort}
            search={search}
            onSearch={setSearch}
            searchPlaceholder="Search name, email, phone, legacy device name…"
            actions={
              <Button size="sm" variant="secondary" onClick={refresh} disabled={refreshing}>
                {refreshing ? 'Refreshing…' : 'Refresh'}
              </Button>
            }
            mobilePrimary={(r) => (
              <div className="flex items-center justify-between gap-3">
                <IdentityCell name={r.name || 'Unnamed'} secondary={r.email} seed={r.id} compact />
                <StatusCell
                  label={r.locked_device_id ? 'Legacy lock' : 'Clean'}
                  toneName={r.locked_device_id ? 'warn' : 'neutral'}
                />
              </div>
            )}
            mobileMeta={(r) => (
              <div className="flex items-center justify-between gap-3 text-micro text-ink-4">
                <span className="truncate">{r.device_name || 'No legacy device name'}</span>
                <DateCell value={r.created_at} />
              </div>
            )}
            empty={
              <EmptyState
                icon={DevicePhoneIcon}
                title="No students match this search"
                helper="Clear the search to see the whole roster. Students with no legacy lock are expected — that column is a leftover, not a requirement."
              />
            }
          />
        </div>

        <p className="text-micro text-ink-4 leading-relaxed">
          When a student says they are locked out: check their own Profile &rarr; My Devices first, where the
          real list and the removal button live. &ldquo;Clear legacy&rdquo; only empties the old column and sends
          the student a notification; it cannot add, remove or list an enrolled device.
        </p>
      </div>
    </DashboardLayout>
  );
}
