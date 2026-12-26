import { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import api from '../services/api';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import Button from '../components/Button';
import Badge from '../components/Badge';
import Input from '../components/Input';
import LoadingSpinner from '../components/LoadingSpinner';
import { LockIcon, BellIcon, ComputerIcon, CheckCircleIcon } from '../components/Icon';
import { useAuthStore } from '../stores/authStore';
import { isPushSupported, subscribePush, unsubscribePush } from '../utils/pushClient';

/**
 * Settings — the page whose absence reads "demo product".
 *
 * Three things a director actually needs: change a password, choose which mail
 * arrives, and see every machine their account is live on. The third one is what
 * makes device locking explainable instead of mysterious.
 */

const RULES = [
  { label: '8+ characters', test: (p) => p.length >= 8 },
  { label: 'Upper and lower case', test: (p) => /[a-z]/.test(p) && /[A-Z]/.test(p) },
  { label: 'A number', test: (p) => /\d/.test(p) },
  // This used to read "Not the same as now" and test `p.length > 0`: it never
  // saw the current password, so it told the user they had met a rule they had
  // not. The check needs both values, and the badge has to be shown.
  { label: 'Different from current', test: (p, current) => p.length > 0 && p !== current },
];

function PushSection() {
  const [state, setState] = useState({ supported: false, enabled: false, loading: true });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.get('/push/mine')
      .then(({ data }) => {
        if (cancelled) return;
        setState({
          supported: isPushSupported(),
          enabled: (data.subscriptions || []).length > 0,
          vapid: data.vapid_public_key || null,
          loading: false,
        });
      })
      .catch(() => { if (!cancelled) setState((s) => ({ ...s, supported: isPushSupported(), loading: false })); });
    return () => { cancelled = true; };
  }, []);

  const enable = async () => {
    setBusy(true);
    const out = await subscribePush({ vapidPublicKey: state.vapid, post: (p, b) => api.post(p, b) });
    setBusy(false);
    if (out.ok) {
      setState((s) => ({ ...s, enabled: true }));
      toast.success('Push notifications on for this device');
    } else {
      toast.error({ denied: 'Notifications are blocked in the browser', no_vapid: 'Push is not configured yet', no_sw: 'Service worker missing', unsupported: 'Push is not supported here' }[out.reason] || 'Could not enable push');
    }
  };

  const disable = async () => {
    setBusy(true);
    await unsubscribePush({ post: (p, b) => api.post(p, b) });
    setBusy(false);
    setState((s) => ({ ...s, enabled: false }));
    toast.success('Push notifications off for this device');
  };

  return (
    <Card icon={BellIcon} title="Push notifications" sub="Class reminders and fee alerts on this device">
      {state.loading ? (
        <LoadingSpinner />
      ) : !state.supported ? (
        <p className="text-body-sm text-ink-3">This browser does not support push notifications.</p>
      ) : (
        <div className="flex items-center justify-between gap-3">
          <Badge variant={state.enabled ? 'ok' : 'warn'} dot>{state.enabled ? 'On' : 'Off'}</Badge>
          <Button type="button" onClick={state.enabled ? disable : enable} disabled={busy}>
            {state.enabled ? 'Turn off' : 'Turn on'}
          </Button>
        </div>
      )}
    </Card>
  );
}

function PasswordSection() {
  const [form, setForm] = useState({ currentPassword: '', newPassword: '', confirm: '' });
  const [busy, setBusy] = useState(false);

  const checks = useMemo(
    () => RULES.map((r) => ({ ...r, ok: r.test(form.newPassword, form.currentPassword) })),
    [form.newPassword, form.currentPassword],
  );
  const strong = checks.slice(0, 3).every((c) => c.ok);
  const reused = !checks[3].ok;
  const mismatch = form.confirm.length > 0 && form.confirm !== form.newPassword;

  const submit = async (e) => {
    e.preventDefault();
    if (!strong || mismatch || reused) return;
    setBusy(true);
    try {
      await api.put('/auth/change-password', {
        currentPassword: form.currentPassword,
        newPassword: form.newPassword,
      });
      toast.success('Password changed');
      setForm({ currentPassword: '', newPassword: '', confirm: '' });
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not change the password');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card
      icon={LockIcon}
      title="Password"
      sub="Changing it does not sign out anything that is already signed in — use “Sign out the others” in sessions."
    >
      <form onSubmit={submit} className="space-y-4">
        <Input
          label="Current password"
          type="password"
          autoComplete="current-password"
          value={form.currentPassword}
          onChange={(e) => setForm((f) => ({ ...f, currentPassword: e.target.value }))}
          required
        />
        <Input
          label="New password"
          type="password"
          autoComplete="new-password"
          value={form.newPassword}
          onChange={(e) => setForm((f) => ({ ...f, newPassword: e.target.value }))}
          required
        />
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {checks.map((c) => (
            <Badge key={c.label} variant={c.ok ? 'ok' : 'neutral'} dot>
              {c.label}
            </Badge>
          ))}
        </div>
        <Input
          label="Confirm new password"
          type="password"
          autoComplete="new-password"
          value={form.confirm}
          onChange={(e) => setForm((f) => ({ ...f, confirm: e.target.value }))}
          error={mismatch ? 'The two passwords do not match' : undefined}
          required
        />
        <div className="pt-2 border-t border-hair">
          <Button type="submit" loading={busy} disabled={!strong || reused || mismatch || !form.currentPassword}>
            {busy ? 'Saving…' : 'Change password'}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function PreferencesSection() {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState('');

  useEffect(() => {
    api.get('/comms/preferences')
      .then(({ data }) => setRows(data.preferences || []))
      .catch(() => toast.error('Could not load your notification settings'))
      .finally(() => setLoading(false));
  }, []);

  const toggle = async (row) => {
    setSaving(row.category);
    try {
      const { data } = await api.put('/comms/preferences', {
        category: row.category,
        enabled: !row.enabled,
      });
      setRows((prev) => prev.map((r) => (r.category === data.category ? { ...r, enabled: data.enabled } : r)));
      toast.success(`${row.label}: ${data.enabled ? 'on' : 'off'}`);
    } catch (err) {
      toast.error(err?.response?.data?.error || 'That category cannot be changed');
    } finally {
      setSaving('');
    }
  };

  return (
    <Card
      icon={BellIcon}
      title="Email Notifications"
      sub="Money and account mail cannot be switched off; everything else can."
    >
      {loading ? (
        <LoadingSpinner message="Loading preferences…" />
      ) : (
        <ul className="divide-y divide-hair">
          {rows.map((row) => (
            <li key={row.category} className="py-3.5 first:pt-0 last:pb-0 flex items-start justify-between gap-4">
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <p className="text-sm font-semibold text-ink">{row.label}</p>
                  {!row.blockable && (
                    <Badge variant="neutral">Required</Badge>
                  )}
                </div>
                <p className="text-xs text-ink-3 mt-0.5">{row.description}</p>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={row.enabled}
                aria-label={`${row.label} notifications`}
                disabled={!row.blockable || saving === row.category}
                onClick={() => toggle(row)}
                title={row.blockable ? '' : 'Transactional: required for account access and money'}
                className={`shrink-0 w-11 h-6 rounded-full border transition-colors ${
                  row.enabled ? 'bg-ok border-ok' : 'bg-tiledeep border-hair'
                } ${!row.blockable ? 'opacity-60 cursor-not-allowed' : 'cursor-pointer'}`}
              >
                <span
                  className="block w-5 h-5 rounded-full bg-card shadow-e-card transition-transform"
                  style={{ transform: row.enabled ? 'translateX(20px)' : 'translateX(1px)' }}
                />
              </button>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function SessionsSection() {
  const [sessions, setSessions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState('');

  // Pure loader — no state. The mount effect awaits it behind a cancellation
  // guard so it never sets state synchronously.
  const fetchSessions = useCallback(async () => {
    const { data } = await api.get('/auth/sessions');
    return data.sessions || [];
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setSessions(await fetchSessions());
    } catch {
      toast.error('Could not load your sign-in history');
    } finally {
      setLoading(false);
    }
  }, [fetchSessions]);

  useEffect(() => {
    let cancelled = false;
    fetchSessions()
      .then((list) => { if (!cancelled) setSessions(list); })
      .catch(() => { if (!cancelled) toast.error('Could not load your sign-in history'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [fetchSessions]);

  const revoke = async (id) => {
    setBusy(String(id));
    try {
      await api.delete(`/auth/sessions/${id}`);
      toast.success('That session was signed out');
      load();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not sign that session out');
    } finally {
      setBusy('');
    }
  };

  const revokeOthers = async () => {
    setBusy('all');
    try {
      const { data } = await api.post('/auth/sessions/revoke-others');
      toast.success(data.message || 'Signed out everywhere else');
      load();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not revoke the other sessions');
    } finally {
      setBusy('');
    }
  };

  const others = sessions.filter((s) => s.active && !s.current).length;

  return (
    <Card
      icon={ComputerIcon}
      title="Where You Are Signed In"
      sub="Sign-in replaces the previous session, so one is normally active; the history below is kept with the address and browser used."
      controls={others > 0 && (
        <Button size="sm" variant="secondary" onClick={revokeOthers} disabled={busy === 'all'}>
          Sign out the other {others}
        </Button>
      )}
    >
      {loading ? <LoadingSpinner message="Loading sessions…" /> : (
        sessions.length ? (
          <ul className="divide-y divide-hair">
            {sessions.slice(0, 12).map((s) => (
              <li key={s.id} className="py-3 first:pt-0 last:pb-0 flex flex-wrap items-center justify-between gap-3 text-sm">
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium text-ink">{s.userAgent || 'Unknown device'}</span>
                  <span className="block text-xs text-ink-4 font-mono tabular-nums mt-0.5">
                    {s.ip || 'no address'} · {s.lastActive ? new Date(s.lastActive).toLocaleString('en-IN') : '—'}
                  </span>
                </span>
                {s.current ? (
                  <Badge variant="ok" dot>
                    Current Device
                  </Badge>
                ) : s.active ? (
                  <Button size="xs" variant="secondary" onClick={() => revoke(s.id)} disabled={busy === String(s.id)}>
                    Sign out
                  </Button>
                ) : (
                  <Badge variant="neutral">Signed out</Badge>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <div className="p-3.5 rounded-ctrl bg-inset border border-hair text-sm text-ink-3 flex items-center gap-2">
            <CheckCircleIcon className="w-4 h-4 text-ok-ink shrink-0" />
            <span>No other active sessions recorded.</span>
          </div>
        )
      )}
    </Card>
  );
}

function BrandingSection() {
  const [form, setForm] = useState({
    institute_name: '',
    institute_tagline: '',
    institute_logo_url: '',
    brand_accent_color: '#2B4162',
    institute_phone: '',
    institute_email: '',
    institute_address: '',
    institute_gstin: '',
    institute_tax_rate_cgst: '9',
    institute_tax_rate_sgst: '9',
  });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    api.get('/admin/branding')
      .then(({ data }) => {
        if (data?.branding) {
          setForm((prev) => ({ ...prev, ...data.branding }));
        }
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, []);

  const submit = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      const { data } = await api.put('/admin/branding', form);
      if (data?.branding) setForm((prev) => ({ ...prev, ...data.branding }));
      toast.success('Institute branding saved');
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not update branding');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card
      title="Institute White-Label Branding"
      sub="The institute name is printed on certificates, PTM reports and other documents. Only the institute owner can change it."
    >
      {loading ? (
        <LoadingSpinner message="Loading branding…" />
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <div>
            <Input
              label="Institute name"
              value={form.institute_name || ''}
              onChange={(e) => setForm((f) => ({ ...f, institute_name: e.target.value }))}
              placeholder="Acadynex"
            />
            <p className="text-xs text-ink-4 mt-1.5">
              Used on certificates and the Parent–Teacher Meeting report header.
            </p>
          </div>
          <Input
            label="Tagline / Subtitle"
            value={form.institute_tagline || ''}
            onChange={(e) => setForm((f) => ({ ...f, institute_tagline: e.target.value }))}
            placeholder="e.g. Excellence in Global Language Coaching"
          />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input
              label="Logo URL"
              value={form.institute_logo_url || ''}
              onChange={(e) => setForm((f) => ({ ...f, institute_logo_url: e.target.value }))}
              placeholder="https://..."
            />
            <div>
              <label className="block text-xs font-semibold text-ink-2 mb-1.5">Brand Accent Color</label>
              <div className="flex items-center gap-2">
                <input
                  type="color"
                  value={form.brand_accent_color || '#2B4162'}
                  onChange={(e) => setForm((f) => ({ ...f, brand_accent_color: e.target.value }))}
                  className="h-9 w-12 rounded-ctrl border border-hair bg-card p-1 cursor-pointer"
                />
                <input
                  type="text"
                  value={form.brand_accent_color || '#2B4162'}
                  onChange={(e) => setForm((f) => ({ ...f, brand_accent_color: e.target.value }))}
                  className="flex-1 h-9 px-3 rounded-ctrl border border-hair bg-card text-ink text-xs font-mono uppercase focus:outline-none focus:border-acc"
                />
              </div>
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input
              label="Support Phone"
              value={form.institute_phone || ''}
              onChange={(e) => setForm((f) => ({ ...f, institute_phone: e.target.value }))}
              placeholder="+91 8595623713"
            />
            <Input
              label="Support Email"
              value={form.institute_email || ''}
              onChange={(e) => setForm((f) => ({ ...f, institute_email: e.target.value }))}
              placeholder="business@vita-m.com"
            />
          </div>
          <Input
            label="Institute Address"
            value={form.institute_address || ''}
            onChange={(e) => setForm((f) => ({ ...f, institute_address: e.target.value }))}
            placeholder="Full branch address for GST receipts"
          />
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Input
              label="GSTIN"
              value={form.institute_gstin || ''}
              onChange={(e) => setForm((f) => ({ ...f, institute_gstin: e.target.value.toUpperCase() }))}
              placeholder="e.g. 29AAACE1234F1Z5"
            />
            <Input
              label="CGST (%)"
              type="number"
              step="0.5"
              min="0"
              max="28"
              value={form.institute_tax_rate_cgst ?? '9'}
              onChange={(e) => setForm((f) => ({ ...f, institute_tax_rate_cgst: e.target.value }))}
            />
            <Input
              label="SGST (%)"
              type="number"
              step="0.5"
              min="0"
              max="28"
              value={form.institute_tax_rate_sgst ?? '9'}
              onChange={(e) => setForm((f) => ({ ...f, institute_tax_rate_sgst: e.target.value }))}
            />
          </div>
          <div className="pt-2 border-t border-hair">
            <Button type="submit" disabled={saving}>
              {saving ? 'Saving…' : 'Save Branding'}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}

export default function SettingsPage() {
  const userRole = useAuthStore((s) => s.user?.role) || '';

  // Branding PUT is owner-only on the server; hiding the dead form from
  // sub-admins avoids a save that always returns 403.
  const canManageBranding = userRole === 'admin';

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* §4.7 Page Header */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">
              SECURITY & PREFERENCES
            </p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">
              Account Settings
            </h1>
            <p className="text-body-sm text-ink-3 mt-1">
              Manage your sign-in password, transactional email preferences, active device sessions{canManageBranding ? ', and institute branding' : ''}
            </p>
          </div>
        </div>

        {/* 12-Column Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left 5 cols: Password + Admin Branding */}
          <div className="lg:col-span-5 space-y-6">
            <PasswordSection />
            {canManageBranding && <BrandingSection />}
          </div>

          {/* Right 7 cols: Preferences + Sessions */}
          <div className="lg:col-span-7 space-y-6">
            <PreferencesSection />
            <PushSection />
            <SessionsSection />
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}
