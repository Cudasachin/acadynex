import { useCallback, useEffect, useState } from 'react';
import { useAuthStore } from '../stores/authStore';
import toast from 'react-hot-toast';
import api from '../services/api';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import Button from '../components/Button';
import Input from '../components/Input';
import Select from '../components/ui/Select';
import Checkbox from '../components/ui/Checkbox';
import Badge from '../components/Badge';
import LoadingSpinner from '../components/LoadingSpinner';
import EmptyState from '../components/EmptyState';

const STRINGS = {
  title: 'WhatsApp Sender & Automation',
  sub: 'Configure Meta WhatsApp Cloud API or QR Gateway, test sends, and broadcast batch updates',
};

function PageHeader({ connected, label }) {
  return (
    <div className="flex items-center justify-between gap-4 pb-4 border-b border-hair">
      <div>
        <h1 className="text-page-title font-bold tracking-tight text-ink font-display">{STRINGS.title}</h1>
        <p className="text-body-sm text-ink-3 mt-1">{STRINGS.sub}</p>
      </div>
      <Badge variant={connected ? 'ok' : 'warn'} dot>
        {label || (connected ? 'Configured' : 'Not configured')}
      </Badge>
    </div>
  );
}

function InstituteWhatsAppPanel({ role, batches }) {
  const isOwner = role === 'admin';
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [config, setConfig] = useState({
    provider: 'meta_cloud',
    phoneNumberId: '',
    businessAccountId: '',
    accessToken: '',
    apiVersion: 'v21.0',
    qrGatewayUrl: '',
    qrGatewayApiKey: '',
    isActive: true,
    absenceAlertsEnabled: true,
    feeRemindersEnabled: true,
    examScorecardsEnabled: true,
    isConfigured: false,
  });
  const [logs, setLogs] = useState([]);
  const [testTo, setTestTo] = useState('');
  const [testMsg, setTestMsg] = useState('Hello from Acadynex! Your institute WhatsApp alerts are active.');
  const [batchId, setBatchId] = useState('');
  const [batchMsg, setBatchMsg] = useState('');
  const [sending, setSending] = useState(false);

  const loadInstituteData = useCallback(async () => {
    try {
      const [{ data: cfgRes }, { data: logRes }] = await Promise.all([
        api.get('/admin/whatsapp/config'),
        api.get('/admin/whatsapp/logs', { params: { limit: 25 } }),
      ]);
      if (cfgRes?.config) setConfig((prev) => ({ ...prev, ...cfgRes.config }));
      setLogs(logRes?.logs || []);
    } catch {
      // Non-fatal if teacher or restricted
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadInstituteData();
  }, [loadInstituteData]);

  const saveConfig = async (e) => {
    e.preventDefault();
    setSaving(true);
    try {
      await api.post('/admin/whatsapp/config', {
        provider: config.provider,
        phoneNumberId: config.phoneNumberId,
        businessAccountId: config.businessAccountId,
        accessToken: config.accessToken,
        apiVersion: config.apiVersion,
        qrGatewayUrl: config.qrGatewayUrl,
        qrGatewayApiKey: config.qrGatewayApiKey,
        isActive: config.isActive,
        absenceAlertsEnabled: config.absenceAlertsEnabled,
        feeRemindersEnabled: config.feeRemindersEnabled,
        examScorecardsEnabled: config.examScorecardsEnabled,
      });
      toast.success('Institute WhatsApp configuration saved');
      await loadInstituteData();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not save WhatsApp configuration');
    } finally {
      setSaving(false);
    }
  };

  const sendInstituteTest = async (e) => {
    e.preventDefault();
    if (!testTo.trim()) return toast.error('Enter recipient phone number');
    setSending(true);
    try {
      const { data } = await api.post('/admin/whatsapp/test-send', {
        recipientPhone: testTo.trim(),
        testText: testMsg.trim(),
      });
      if (data?.result?.mock) {
        toast('Logged as mock — enable active Meta Cloud or QR credentials above to send live');
      } else {
        toast.success('Test WhatsApp message dispatched');
      }
      await loadInstituteData();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Test dispatch failed');
    } finally {
      setSending(false);
    }
  };

  const sendBatchBroadcast = async (e) => {
    e.preventDefault();
    if (!batchId) return toast.error('Select a batch');
    if (!batchMsg.trim()) return toast.error('Enter a message');
    setSending(true);
    try {
      const { data } = await api.post('/admin/whatsapp/batch-send', {
        batchId: Number(batchId),
        message: batchMsg.trim(),
      });
      toast.success(`Broadcast complete: ${data.sent ?? 0} sent, ${data.skipped ?? 0} skipped`);
      setBatchMsg('');
      await loadInstituteData();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Broadcast failed');
    } finally {
      setSending(false);
    }
  };

  if (loading) return <LoadingSpinner message="Loading WhatsApp settings…" />;

  return (
    <div className="space-y-6">
      <Card
        title="Institute WhatsApp Provider"
        sub="Zero-markup gateway for fee reminders, absence alerts & batch broadcasts"
      >
        <form onSubmit={saveConfig} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Select
              label="Provider"
              value={config.provider || 'meta_cloud'}
              disabled={!isOwner}
              onChange={(e) => setConfig((c) => ({ ...c, provider: e.target.value }))}
              options={[
                { value: 'meta_cloud', label: 'Meta WhatsApp Cloud API (Official)' },
                { value: 'qr_gateway', label: 'Self-Hosted QR Gateway (Baileys / WPPConnect)' },
              ]}
            />
            <Input
              label="Graph API Version"
              value={config.apiVersion || 'v21.0'}
              disabled={!isOwner}
              onChange={(e) => setConfig((c) => ({ ...c, apiVersion: e.target.value }))}
            />
          </div>

          {config.provider === 'qr_gateway' ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Input
                label="QR Gateway URL"
                value={config.qrGatewayUrl || ''}
                disabled={!isOwner}
                onChange={(e) => setConfig((c) => ({ ...c, qrGatewayUrl: e.target.value }))}
                placeholder="https://wa.yourinstitute.in"
              />
              <Input
                label="QR Gateway API Key"
                value={config.qrGatewayApiKey || ''}
                disabled={!isOwner}
                onChange={(e) => setConfig((c) => ({ ...c, qrGatewayApiKey: e.target.value }))}
                placeholder="Secret bearer key"
              />
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <Input
                label="Phone Number ID"
                value={config.phoneNumberId || ''}
                disabled={!isOwner}
                onChange={(e) => setConfig((c) => ({ ...c, phoneNumberId: e.target.value }))}
                placeholder="From Meta App Dashboard"
              />
              <Input
                label="Business Account ID"
                value={config.businessAccountId || ''}
                disabled={!isOwner}
                onChange={(e) => setConfig((c) => ({ ...c, businessAccountId: e.target.value }))}
                placeholder="WABA ID"
              />
              <Input
                label="Permanent Access Token"
                value={config.accessToken || ''}
                disabled={!isOwner}
                onChange={(e) => setConfig((c) => ({ ...c, accessToken: e.target.value }))}
                placeholder="EAAG..."
              />
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2 border-t border-hair">
            <Checkbox
              checked={Boolean(config.isActive)}
              disabled={!isOwner}
              onChange={(e) => setConfig((c) => ({ ...c, isActive: e.target.checked }))}
              label="Enable live WhatsApp sending"
              helper="When off, messages log as mock without dispatching."
            />
            <Checkbox
              checked={Boolean(config.absenceAlertsEnabled)}
              disabled={!isOwner}
              onChange={(e) => setConfig((c) => ({ ...c, absenceAlertsEnabled: e.target.checked }))}
              label="Parent absence alerts"
              helper="Notify guardians when a student misses class."
            />
            <Checkbox
              checked={Boolean(config.feeRemindersEnabled)}
              disabled={!isOwner}
              onChange={(e) => setConfig((c) => ({ ...c, feeRemindersEnabled: e.target.checked }))}
              label="Fee & overdue dunning reminders"
              helper="Remind parents 3 days pre-due and every 3 days overdue."
            />
            <Checkbox
              checked={Boolean(config.examScorecardsEnabled)}
              disabled={!isOwner}
              onChange={(e) => setConfig((c) => ({ ...c, examScorecardsEnabled: e.target.checked }))}
              label="Exam scorecard alerts"
              helper="Share mock test results and ranks on publish."
            />
          </div>

          {isOwner && (
            <div className="flex justify-end">
              <Button type="submit" disabled={saving}>
                {saving ? 'Saving…' : 'Save WhatsApp settings'}
              </Button>
            </div>
          )}
        </form>
      </Card>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {isOwner && (
          <Card title="Test dispatch" sub="Verify credentials on your number">
            <form onSubmit={sendInstituteTest} className="space-y-3">
              <Input
                label="Recipient mobile"
                value={testTo}
                onChange={(e) => setTestTo(e.target.value)}
                placeholder="+91 8595623713"
              />
              <Input
                label="Message"
                value={testMsg}
                onChange={(e) => setTestMsg(e.target.value)}
              />
              <Button type="submit" disabled={sending}>Send test</Button>
            </form>
          </Card>
        )}

        <Card title="Batch broadcast" sub="Send an update to all active students/guardians in a batch">
          <form onSubmit={sendBatchBroadcast} className="space-y-3">
            <Select
              label="Batch"
              value={batchId}
              onChange={(e) => setBatchId(e.target.value)}
              placeholder="Choose batch…"
              options={batches.map((b) => ({ value: String(b.id), label: b.name }))}
            />
            <Input
              label="Broadcast message"
              value={batchMsg}
              onChange={(e) => setBatchMsg(e.target.value)}
              placeholder="Tomorrow's mock test starts at 10 AM sharp."
            />
            <Button type="submit" disabled={sending}>Send to batch</Button>
          </form>
        </Card>
      </div>

      <Card title="Delivery log" sub={`${logs.length} most recent transmissions`}>
        {logs.length === 0 ? (
          <EmptyState title="No WhatsApp logs yet" description="Sent, mock, and failed alerts appear here automatically." />
        ) : (
          <ul className="divide-y divide-hair text-sm">
            {logs.map((l) => (
              <li key={l.id} className="py-2.5 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-medium text-ink truncate">
                    {l.student_name || l.recipient_phone} · <span className="font-mono text-xs text-ink-3">{l.trigger_type}</span>
                  </p>
                  <p className="text-xs text-ink-3 truncate">{l.message_body}</p>
                </div>
                <Badge variant={l.delivery_status === 'sent' ? 'ok' : l.delivery_status === 'mock' ? 'warn' : 'bad'} dot>
                  {l.delivery_status}
                </Badge>
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

// AdminView: manages per-tenant WhatsApp engine + platform bridge when tenant === 1
function AdminView({ role }) {
  const canManage = role === 'admin';
  const [status, setStatus] = useState(null);
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [batches, setBatches] = useState([]);
  const [phone, setPhone] = useState('8595623713');
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState(null);
  const [qr, setQr] = useState(null);
  const [qrHint, setQrHint] = useState('');
  const [testTo, setTestTo] = useState('');
  const [testMsg, setTestMsg] = useState('Acadynex WhatsApp sender is live');

  useEffect(() => {
    let cancelled = false;
    api.get('/batches')
      .then(({ data }) => {
        if (!cancelled) setBatches(Array.isArray(data?.batches) ? data.batches : (data?.data?.batches || []));
      })
      .catch(() => {});
    api.get('/wa-sender/status')
      .then(({ data }) => {
        if (cancelled) return;
        setStatus(data);
        if (data.sender_phone) setPhone(data.sender_phone.replace(/^91(?=\d{10}$)/, ''));
      })
      .catch((err) => {
        if (cancelled) return;
        if (err?.response?.status === 403) setForbidden(true);
        else setStatus(null);
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const { data } = await api.get('/wa-sender/status');
      setStatus(data);
      setForbidden(false);
      if (!data.connected && canManage) {
        try {
          const q = await api.get('/wa-sender/qr');
          setQr(q?.data?.qr || null);
          setQrHint(q?.data?.qr ? '' : 'No QR yet — retry in a few seconds');
        } catch (err) {
          setQr(null);
          setQrHint(err?.response?.status === 404 ? 'No QR yet — retry in a few seconds' : (err?.response?.data?.error || ''));
        }
      } else {
        setQr(null);
      }
    } catch (err) {
      if (err?.response?.status === 403) setForbidden(true);
    }
  }, [canManage]);

  const connected = Boolean(status && status.connected);

  useEffect(() => {
    if (connected || forbidden) return undefined;
    const t = setInterval(refresh, 8000);
    return () => clearInterval(t);
  }, [connected, forbidden, refresh]);

  const saveNumber = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const { data } = await api.put('/wa-sender/number', { phone: phone.trim() });
      setCode(null);
      toast.success(`Sender set to ${data.phone} — now request a pairing code`);
      refresh();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not save the number');
    } finally {
      setBusy(false);
    }
  };

  const requestCode = async () => {
    setBusy(true);
    try {
      const { data } = await api.post('/wa-sender/pair');
      if (data.alreadyPaired) toast.success('Already paired');
      else {
        setCode(data.code);
        toast.success('Code issued — enter it on the phone within a minute');
      }
      refresh();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Pairing failed');
    } finally {
      setBusy(false);
    }
  };

  const sendTest = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      await api.post('/wa-sender/test', { to: testTo.trim(), message: testMsg.trim() });
      toast.success('Test message sent');
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Send failed');
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    setBusy(true);
    try {
      await api.post('/wa-sender/disconnect');
      setCode(null);
      toast.success('Sender disconnected');
      refresh();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not disconnect');
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return (
      <DashboardLayout>
        <div className="max-w-4xl mx-auto"><LoadingSpinner /></div>
      </DashboardLayout>
    );
  }

  return (
    <DashboardLayout>
      <div className="max-w-4xl mx-auto space-y-6">
        <PageHeader
          connected={connected}
          label={forbidden ? 'Institute Mode' : (connected ? 'Bridge Connected' : status?.state || 'Offline')}
        />

        <InstituteWhatsAppPanel role={role} batches={batches} />

        {!forbidden && status && (
          <div className="space-y-6 pt-4 border-t border-hair">
            <Card title="Built-in Baileys Bridge (Platform Owner)" sub="Direct WhatsApp pairing for platform-hosted reminders">
              <div className="space-y-4">
                <form onSubmit={saveNumber} className="flex flex-col sm:flex-row gap-3">
                  <Input label="WhatsApp number" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="8595623713" disabled={!canManage} />
                  <div className="flex items-end gap-2">
                    <Button type="submit" disabled={busy || !canManage}>Save</Button>
                  </div>
                </form>

                {qr && !status.connected && (
                  <div className="flex flex-col items-start gap-2">
                    <img src={qr} alt="WhatsApp pairing QR" className="w-56 h-56 rounded border border-hair bg-white" />
                    <p className="text-body-sm text-ink-3">Scan with the sender phone (Linked devices → Link a device).</p>
                  </div>
                )}
                {!qr && !status.connected && qrHint && (
                  <p className="text-body-sm text-ink-3">{qrHint}</p>
                )}

                <div className="flex flex-wrap gap-2 items-center">
                  <Button type="button" onClick={requestCode} disabled={busy || !canManage}>Get pairing code</Button>
                  {code && <span className="font-mono text-2xl tracking-[0.25em] text-ink tabular-nums">{code}</span>}
                </div>

                <form onSubmit={sendTest} className="space-y-3 pt-3 border-t border-hair">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Input label="Bridge test to" value={testTo} onChange={(e) => setTestTo(e.target.value)} placeholder="8595623713" disabled={!canManage} />
                    <Input label="Message" value={testMsg} onChange={(e) => setTestMsg(e.target.value)} disabled={!canManage} />
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button type="submit" disabled={busy || !status.connected || !canManage}>Send bridge test</Button>
                    <Button type="button" variant="secondary" onClick={disconnect} disabled={busy || !canManage}>Disconnect</Button>
                  </div>
                </form>
              </div>
            </Card>
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}

// TeacherView: can send scoped batch broadcasts via /admin/whatsapp/batch-send
function TeacherView() {
  const [batches, setBatches] = useState([]);
  const [batchId, setBatchId] = useState('');
  const [message, setMessage] = useState('');
  const [sending, setSending] = useState(false);

  useEffect(() => {
    api.get('/batches')
      .then(({ data }) => setBatches(Array.isArray(data?.batches) ? data.batches : (data?.data?.batches || [])))
      .catch(() => {});
  }, []);

  const send = async (e) => {
    e.preventDefault();
    if (!batchId) return toast.error('Select a batch');
    if (!message.trim()) return toast.error('Enter a message');
    setSending(true);
    try {
      const { data } = await api.post('/admin/whatsapp/batch-send', { batchId: Number(batchId), message: message.trim() });
      toast.success(`Sent to ${data.sent ?? 0} recipient(s)`);
      setMessage('');
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not send broadcast');
    } finally {
      setSending(false);
    }
  };

  return (
    <DashboardLayout>
      <div className="max-w-3xl mx-auto space-y-6">
        <PageHeader connected label="Teacher Broadcast" />
        <Card title="Send to my batch" sub="Messages are delivered to registered parent/student WhatsApp numbers">
          <form onSubmit={send} className="space-y-3">
            <Select
              label="Batch"
              value={batchId}
              onChange={(e) => setBatchId(e.target.value)}
              placeholder="Choose batch…"
              options={batches.map((b) => ({ value: String(b.id), label: b.name }))}
            />
            <Input
              label="Announcement / reminder"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              placeholder="Class starts 15 minutes early today."
            />
            <Button type="submit" disabled={sending}>Send batch WhatsApp</Button>
          </form>
        </Card>
      </div>
    </DashboardLayout>
  );
}

// StudentView: read-only
function StudentView() {
  return (
    <DashboardLayout>
      <div className="max-w-3xl mx-auto space-y-6">
        <PageHeader connected label="Student" />
        <Card title="WhatsApp notifications" sub="Automated reminders from your institute">
          <p className="text-body-sm text-ink-3">
            Fee due reminders, class absence notices, and exam scorecards are sent to the guardian/student phone number on file.
          </p>
        </Card>
      </div>
    </DashboardLayout>
  );
}

export default function WhatsAppSenderPage() {
  const user = useAuthStore((s) => s.user);
  const role = user?.role || 'student';
  if (role === 'teacher') return <TeacherView />;
  if (role === 'student') return <StudentView />;
  return <AdminView role={role} />;
}
