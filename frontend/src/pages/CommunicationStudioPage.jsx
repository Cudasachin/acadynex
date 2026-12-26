import { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { FlaskConical, Mail, Moon, Pencil, Plus, Send, Trash2, Workflow, BarChart3 } from 'lucide-react';
import api from '../services/api';
import DashboardLayout from '../layouts/DashboardLayout';
import Button from '../components/Button';
import Badge from '../components/Badge';
import Input from '../components/Input';
import Select from '../components/ui/Select';
import Textarea from '../components/ui/Textarea';
import Modal from '../components/Modal';
import EmptyState from '../components/EmptyState';
import LoadingSpinner from '../components/LoadingSpinner';
import DataGrid from '../components/data/DataGrid';
import WorkflowBuilder from '../components/WorkflowBuilder';
import TemplateEditor from '../components/TemplateEditor';

/**
 * CommunicationStudioPage — COMMS studio (flag: comms.automation), admin.
 * Tabs: workflows (/api/workflows CRUD + test-fire) / templates
 * (/api/campaigns/templates CRUD + preview + test-send) / sends + stats
 * (POST /campaigns/send, GET /campaigns/stats). Mount at /dashboard/comms
 * (admin) — see App.jsx snippet in the slice report.
 */

const STRINGS = {
  title: 'Communication Studio',
  subtitle: 'Automated workflows, message templates and campaign sends.',
  tabWorkflows: 'Workflows',
  tabTemplates: 'Templates',
  tabSends: 'Sends & stats',
  flagOff: 'Communication automation is switched off for this tenant.',
  flagOffHint: 'Ask an admin to enable the comms.automation flag.',
  newWorkflow: 'New workflow',
  editWorkflow: 'Edit workflow',
  newTemplate: 'New template',
  editTemplate: 'Edit template',
  searchWorkflows: 'Search workflows…',
  searchTemplates: 'Search templates…',
  noWorkflows: 'No workflows yet',
  noWorkflowsHint: 'Create one to send fee reminders, attendance nudges and more — automatically.',
  noTemplates: 'No templates yet',
  noTemplatesHint: 'Create a template per channel, then use it in workflows or campaign sends.',
  deleteTitle: 'Delete this record?',
  deleteBody: 'This cannot be undone.',
  delete: 'Delete',
  cancel: 'Cancel',
  deleted: 'Deleted',
  colName: 'Name',
  colTrigger: 'Trigger',
  colActions: 'Actions',
  colChannel: 'Channel',
  colStatus: 'Status',
  active: 'Active',
  paused: 'Paused',
  sendsTitle: 'Campaign sends',
  statsTitle: 'Delivery & engagement',
  refresh: 'Refresh stats',
  sent: 'Sent',
  pending: 'Pending',
  failed: 'Failed',
  opens: 'Opens',
  clicks: 'Clicks',
  openRate: 'Open rate',
  clickRate: 'Click-to-open rate',
  sendFormTitle: 'Send a campaign',
  sendTemplate: 'Template',
  sendChannel: 'Channel override',
  sendChannelHint: 'Blank = use the template channel.',
  sendTo: 'Recipients',
  sendToHint: 'One phone/email per line, or comma-separated (max 500).',
  sendToPlaceholder: '+919800000001\nparent@example.com',
  sendWhen: 'Schedule for (optional)',
  sendVars: 'Variables (JSON, optional)',
  sendNow: 'Send campaign',
  sendQueued: 'Campaign queued',
  needTemplate: 'Pick a template first',
  needRecipients: 'Add at least one recipient',
  badVars: 'Variables are not valid JSON',
  abTitle: 'A/B variant stats',
  abEmpty: 'No variant events yet',
  abEmptyHint: 'The backend reports aggregate opens/clicks only; per-variant counts appear here once sends tag events as variant:<name>:<open|click>.',
  quietTitle: 'Quiet hours',
  quietBody: 'House policy: no promotional sends between 22:00 and 07:00 local time. Transactional messages (OTPs, receipts) are exempt. The queue does not enforce this yet — schedule sends outside the window.',
};

const TABS = [
  { id: 'workflows', label: STRINGS.tabWorkflows, icon: Workflow },
  { id: 'templates', label: STRINGS.tabTemplates, icon: Mail },
  { id: 'sends', label: STRINGS.tabSends, icon: Send },
];

function errOf(err, fallback) {
  return err?.response?.data?.error || fallback;
}

function isFlagOff(err) {
  return err?.response?.data?.code === 'FLAG_DISABLED' || err?.response?.status === 403;
}

export default function CommunicationStudioPage() {
  const [tab, setTab] = useState('workflows');
  const [flagOff, setFlagOff] = useState(false);

  const [workflows, setWorkflows] = useState([]);
  const [wfLoading, setWfLoading] = useState(true);
  const [wfSearch, setWfSearch] = useState('');
  const [wfModal, setWfModal] = useState(null); // null | 'new' | workflow row
  const [wfTesting, setWfTesting] = useState(null);

  const [templates, setTemplates] = useState([]);
  const [tplLoading, setTplLoading] = useState(true);
  const [tplSearch, setTplSearch] = useState('');
  const [tplModal, setTplModal] = useState(null);

  const [confirming, setConfirming] = useState(null); // { kind: 'workflow'|'template', row }
  const [deleting, setDeleting] = useState(false);

  const [stats, setStats] = useState(null);
  const [statsLoading, setStatsLoading] = useState(false);
  const [sendForm, setSendForm] = useState({ templateId: '', channel: '', recipients: '', scheduledAt: '', variables: '' });
  const [sending, setSending] = useState(false);

  const onApiError = useCallback((err, fallback) => {
    if (isFlagOff(err)) { setFlagOff(true); return; }
    toast.error(errOf(err, fallback));
  }, []);

  const loadWorkflows = useCallback(async () => {
    setWfLoading(true);
    try {
      const res = await api.get('/workflows');
      setWorkflows(Array.isArray(res.data.workflows) ? res.data.workflows : []);
    } catch (err) { onApiError(err, 'Could not load workflows'); }
    finally { setWfLoading(false); }
  }, [onApiError]);

  const loadTemplates = useCallback(async () => {
    setTplLoading(true);
    try {
      const res = await api.get('/campaigns/templates');
      setTemplates(Array.isArray(res.data.templates) ? res.data.templates : []);
    } catch (err) { onApiError(err, 'Could not load templates'); }
    finally { setTplLoading(false); }
  }, [onApiError]);

  const loadStats = useCallback(async () => {
    setStatsLoading(true);
    try {
      const res = await api.get('/campaigns/stats');
      setStats(res.data);
    } catch (err) { onApiError(err, 'Could not load stats'); }
    finally { setStatsLoading(false); }
  }, [onApiError]);

  useEffect(() => {
    (async () => {
      await loadWorkflows();
      await loadTemplates();
      await loadStats();
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const filteredWorkflows = useMemo(() => {
    const q = wfSearch.trim().toLowerCase();
    if (!q) return workflows;
    return workflows.filter((w) =>
      [w.name, w.trigger_type].some((v) => String(v || '').toLowerCase().includes(q))
    );
  }, [workflows, wfSearch]);

  const filteredTemplates = useMemo(() => {
    const q = tplSearch.trim().toLowerCase();
    if (!q) return templates;
    return templates.filter((t) =>
      [t.name, t.channel, t.subject].some((v) => String(v || '').toLowerCase().includes(q))
    );
  }, [templates, tplSearch]);

  const rates = useMemo(() => {
    const sent = stats?.sent || 0;
    const opens = stats?.opens || 0;
    const clicks = stats?.clicks || 0;
    return {
      openRate: sent > 0 ? (opens / sent) * 100 : 0,
      clickRate: opens > 0 ? (clicks / opens) * 100 : 0,
    };
  }, [stats]);

  // Backend /campaigns/stats returns aggregate byEvent only; rows tagged
  // variant:<name>:<open|click> surface here as per-variant counts.
  const variants = useMemo(() => {
    const byEvent = stats?.byEvent || {};
    const map = {};
    for (const [key, n] of Object.entries(byEvent)) {
      const m = /^variant:([^:]+):(open|click)$/.exec(key);
      if (!m) continue;
      map[m[1]] = map[m[1]] || { name: m[1], opens: 0, clicks: 0 };
      map[m[1]][m[2] === 'open' ? 'opens' : 'clicks'] = n;
    }
    return Object.values(map);
  }, [stats]);

  const testFireRow = async (row) => {
    setWfTesting(row.id);
    try {
      const res = await api.post(`/workflows/${row.id}/test`, {
        event: { type: row.trigger_type, ...(row.trigger_conditions || {}) },
      });
      toast[res.data?.fires ? 'success' : 'error'](
        res.data?.fires ? `Fired — ${res.data.enqueued ?? 0} enqueued` : 'Did not match the sample event'
      );
    } catch (err) { onApiError(err, 'Test-fire failed'); }
    finally { setWfTesting(null); }
  };

  const doDelete = async () => {
    if (!confirming) return;
    setDeleting(true);
    try {
      if (confirming.kind === 'workflow') {
        await api.delete(`/workflows/${confirming.row.id}`);
        setWorkflows((rows) => rows.filter((r) => r.id !== confirming.row.id));
      } else {
        await api.delete(`/campaigns/templates/${confirming.row.id}`);
        setTemplates((rows) => rows.filter((r) => r.id !== confirming.row.id));
      }
      toast.success(STRINGS.deleted);
      setConfirming(null);
    } catch (err) { onApiError(err, 'Could not delete'); }
    finally { setDeleting(false); }
  };

  const sendCampaign = async (e) => {
    e.preventDefault();
    if (!sendForm.templateId) { toast.error(STRINGS.needTemplate); return; }
    const recipients = sendForm.recipients.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
    if (recipients.length === 0) { toast.error(STRINGS.needRecipients); return; }
    let variables;
    if (sendForm.variables.trim()) {
      try {
        variables = JSON.parse(sendForm.variables);
      } catch {
        toast.error(STRINGS.badVars); return;
      }
    }
    setSending(true);
    try {
      const res = await api.post('/campaigns/send', {
        templateId: Number(sendForm.templateId),
        recipients: recipients.slice(0, 500),
        ...(sendForm.channel ? { channel: sendForm.channel } : {}),
        ...(variables ? { variables } : {}),
        ...(sendForm.scheduledAt ? { scheduledAt: sendForm.scheduledAt } : {}),
      });
      toast.success(`${STRINGS.sendQueued} — ${res.data?.queued ?? 0} queued, ${res.data?.failed ?? 0} failed`);
      setSendForm((f) => ({ ...f, recipients: '' }));
      loadStats();
    } catch (err) { onApiError(err, 'Send failed'); }
    finally { setSending(false); }
  };

  const wfColumns = [
    { key: 'name', header: STRINGS.colName, render: (r) => <span className="font-medium text-ink">{r.name}</span> },
    { key: 'trigger_type', header: STRINGS.colTrigger, render: (r) => <span className="font-mono text-label-sm text-ink-2">{r.trigger_type}</span> },
    {
      key: 'actions', header: STRINGS.colActions, align: 'right',
      render: (r) => <span className="tabular-nums text-label-sm text-ink-3">{Array.isArray(r.actions) ? r.actions.length : 0}</span>,
    },
    {
      key: 'active', header: STRINGS.colStatus,
      render: (r) => (
        <Badge variant={r.active ? 'ok' : 'neutral'} dot={r.active} size="sm">
          {r.active ? STRINGS.active : STRINGS.paused}
        </Badge>
      ),
    },
    {
      key: '__row_actions', header: '', align: 'right',
      render: (r) => (
        <span className="inline-flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            onClick={() => testFireRow(r)}
            disabled={wfTesting === r.id}
            title="Test-fire"
            aria-label={`Test-fire ${r.name}`}
            className="grid h-8 w-8 place-items-center rounded-ctrl text-ink-4 transition-colors hover:bg-acc-tint hover:text-acc-ink disabled:opacity-40"
          >
            <FlaskConical className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setWfModal(r)}
            aria-label={`Edit ${r.name}`}
            className="grid h-8 w-8 place-items-center rounded-ctrl text-ink-4 transition-colors hover:bg-inset hover:text-ink"
          >
            <Pencil className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setConfirming({ kind: 'workflow', row: r })}
            aria-label={`Delete ${r.name}`}
            className="grid h-8 w-8 place-items-center rounded-ctrl text-ink-4 transition-colors hover:bg-bad-tint hover:text-bad-ink"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </span>
      ),
    },
  ];

  const tplColumns = [
    { key: 'name', header: STRINGS.colName, render: (r) => <span className="font-medium text-ink">{r.name}</span> },
    {
      key: 'channel', header: STRINGS.colChannel,
      render: (r) => <Badge variant="info" size="sm">{r.channel}</Badge>,
    },
    {
      key: 'subject', header: 'Subject', hideBelow: 'md',
      render: (r) => <span className="max-w-64 truncate text-label-sm text-ink-3">{r.subject || '—'}</span>,
    },
    {
      key: 'active', header: STRINGS.colStatus,
      render: (r) => (
        <Badge variant={r.active ? 'ok' : 'neutral'} dot={r.active} size="sm">
          {r.active ? STRINGS.active : STRINGS.paused}
        </Badge>
      ),
    },
    {
      key: '__row_actions', header: '', align: 'right',
      render: (r) => (
        <span className="inline-flex items-center gap-1" onClick={(e) => e.stopPropagation()}>
          <button
            type="button"
            onClick={() => setTplModal(r)}
            aria-label={`Edit ${r.name}`}
            className="grid h-8 w-8 place-items-center rounded-ctrl text-ink-4 transition-colors hover:bg-inset hover:text-ink"
          >
            <Pencil className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => setConfirming({ kind: 'template', row: r })}
            aria-label={`Delete ${r.name}`}
            className="grid h-8 w-8 place-items-center rounded-ctrl text-ink-4 transition-colors hover:bg-bad-tint hover:text-bad-ink"
          >
            <Trash2 className="h-4 w-4" />
          </button>
        </span>
      ),
    },
  ];

  const statCards = [
    { label: STRINGS.sent, value: stats?.sent ?? 0 },
    { label: STRINGS.pending, value: stats?.pending ?? 0 },
    { label: STRINGS.failed, value: stats?.failed ?? 0 },
    { label: STRINGS.opens, value: stats?.opens ?? 0 },
    { label: STRINGS.clicks, value: stats?.clicks ?? 0 },
    { label: STRINGS.openRate, value: `${rates.openRate.toFixed(1)}%` },
    { label: STRINGS.clickRate, value: `${rates.clickRate.toFixed(1)}%` },
  ];

  return (
    <DashboardLayout>
      <div className="mx-auto w-full max-w-6xl space-y-5 px-4 py-6 sm:px-6">
        <header>
          <h1 className="text-h3 font-semibold text-ink">{STRINGS.title}</h1>
          <p className="mt-1 text-body-sm text-ink-3">{STRINGS.subtitle}</p>
        </header>

        <div role="tablist" aria-label={STRINGS.title} className="inline-flex items-center gap-1 rounded-full border border-hair bg-card p-1 shadow-e-card">
          {TABS.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={`inline-flex h-9 items-center gap-1.5 rounded-full px-4 text-label-sm font-semibold transition-colors ${
                tab === id ? 'bg-acc text-on-acc shadow-e-pill' : 'text-ink-3 hover:bg-inset hover:text-ink'
              }`}
            >
              <Icon className="h-4 w-4" /> {label}
            </button>
          ))}
        </div>

        {flagOff ? (
          <div className="rounded-card border border-hair bg-card shadow-e-card">
            <EmptyState title={STRINGS.flagOff} helper={STRINGS.flagOffHint} />
          </div>
        ) : (
          <>
            {tab === 'workflows' && (
              <section role="tabpanel" aria-label={STRINGS.tabWorkflows}>
                {wfLoading ? (
                  <LoadingSpinner message="Loading workflows…" />
                ) : (
                  <DataGrid
                    columns={wfColumns}
                    rows={filteredWorkflows}
                    ariaLabel={STRINGS.tabWorkflows}
                    search={wfSearch}
                    onSearch={setWfSearch}
                    searchPlaceholder={STRINGS.searchWorkflows}
                    actions={(
                      <Button size="sm" onClick={() => setWfModal('new')}>
                        <Plus className="h-4 w-4" /> {STRINGS.newWorkflow}
                      </Button>
                    )}
                    empty={<EmptyState icon={Workflow} title={STRINGS.noWorkflows} helper={STRINGS.noWorkflowsHint} />}
                    onRowClick={(row) => setWfModal(row)}
                    mobilePrimary={(r) => <span className="font-medium text-ink">{r.name}</span>}
                    mobileMeta={(r) => (
                      <span className="flex items-center gap-2 text-micro text-ink-4">
                        <span className="font-mono">{r.trigger_type}</span>
                        <Badge variant={r.active ? 'ok' : 'neutral'} size="sm">{r.active ? STRINGS.active : STRINGS.paused}</Badge>
                      </span>
                    )}
                  />
                )}
              </section>
            )}

            {tab === 'templates' && (
              <section role="tabpanel" aria-label={STRINGS.tabTemplates}>
                {tplLoading ? (
                  <LoadingSpinner message="Loading templates…" />
                ) : (
                  <DataGrid
                    columns={tplColumns}
                    rows={filteredTemplates}
                    ariaLabel={STRINGS.tabTemplates}
                    search={tplSearch}
                    onSearch={setTplSearch}
                    searchPlaceholder={STRINGS.searchTemplates}
                    actions={(
                      <Button size="sm" onClick={() => setTplModal('new')}>
                        <Plus className="h-4 w-4" /> {STRINGS.newTemplate}
                      </Button>
                    )}
                    empty={<EmptyState icon={Mail} title={STRINGS.noTemplates} helper={STRINGS.noTemplatesHint} />}
                    onRowClick={(row) => setTplModal(row)}
                    mobilePrimary={(r) => <span className="font-medium text-ink">{r.name}</span>}
                    mobileMeta={(r) => (
                      <span className="flex items-center gap-2">
                        <Badge variant="info" size="sm">{r.channel}</Badge>
                        <Badge variant={r.active ? 'ok' : 'neutral'} size="sm">{r.active ? STRINGS.active : STRINGS.paused}</Badge>
                      </span>
                    )}
                  />
                )}
              </section>
            )}

            {tab === 'sends' && (
              <section role="tabpanel" aria-label={STRINGS.tabSends} className="space-y-5">
                <div className="rounded-card border border-hair bg-card p-4 shadow-e-card sm:p-5">
                  <div className="mb-3 flex items-center justify-between gap-2">
                    <h2 className="inline-flex items-center gap-1.5 text-label font-semibold text-ink">
                      <BarChart3 className="h-4 w-4" /> {STRINGS.statsTitle}
                    </h2>
                    <Button variant="secondary" size="sm" onClick={loadStats} loading={statsLoading}>
                      {STRINGS.refresh}
                    </Button>
                  </div>
                  {statsLoading && !stats ? (
                    <LoadingSpinner message="Loading stats…" />
                  ) : (
                    <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">
                      {statCards.map((s) => (
                        <div key={s.label} className="rounded-inner border border-hair bg-inset/50 px-3 py-2.5">
                          <dt className="text-micro text-ink-4">{s.label}</dt>
                          <dd className="mt-0.5 text-h5 font-semibold tabular-nums text-ink">{s.value}</dd>
                        </div>
                      ))}
                    </dl>
                  )}
                </div>

                <div className="grid gap-5 lg:grid-cols-2">
                  <form onSubmit={sendCampaign} className="space-y-4 rounded-card border border-hair bg-card p-4 shadow-e-card sm:p-5">
                    <h2 className="inline-flex items-center gap-1.5 text-label font-semibold text-ink">
                      <Send className="h-4 w-4" /> {STRINGS.sendFormTitle}
                    </h2>
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Select
                        label={STRINGS.sendTemplate}
                        value={sendForm.templateId}
                        onChange={(e) => setSendForm((f) => ({ ...f, templateId: e.target.value }))}
                        required
                      >
                        <option value="">—</option>
                        {templates.filter((t) => t.active !== false).map((t) => (
                          <option key={t.id} value={t.id}>{t.name} ({t.channel})</option>
                        ))}
                      </Select>
                      <Select
                        label={STRINGS.sendChannel}
                        hint={STRINGS.sendChannelHint}
                        value={sendForm.channel}
                        onChange={(e) => setSendForm((f) => ({ ...f, channel: e.target.value }))}
                      >
                        <option value="">—</option>
                        {['email', 'sms', 'whatsapp', 'push'].map((c) => (
                          <option key={c} value={c}>{c}</option>
                        ))}
                      </Select>
                    </div>
                    <Textarea
                      label={STRINGS.sendTo}
                      hint={STRINGS.sendToHint}
                      value={sendForm.recipients}
                      onChange={(e) => setSendForm((f) => ({ ...f, recipients: e.target.value }))}
                      placeholder={STRINGS.sendToPlaceholder}
                      rows={4}
                      required
                    />
                    <div className="grid gap-4 sm:grid-cols-2">
                      <Input
                        label={STRINGS.sendWhen}
                        type="datetime-local"
                        value={sendForm.scheduledAt}
                        onChange={(e) => setSendForm((f) => ({ ...f, scheduledAt: e.target.value }))}
                      />
                      <Input
                        label={STRINGS.sendVars}
                        value={sendForm.variables}
                        onChange={(e) => setSendForm((f) => ({ ...f, variables: e.target.value }))}
                        placeholder='{"link": "https://…"}'
                        className="font-mono"
                      />
                    </div>
                    <Button type="submit" loading={sending}>
                      <Send className="h-4 w-4" /> {STRINGS.sendNow}
                    </Button>
                  </form>

                  <div className="space-y-5">
                    <div className="rounded-card border border-hair bg-card p-4 shadow-e-card sm:p-5">
                      <h2 className="text-label font-semibold text-ink">{STRINGS.abTitle}</h2>
                      {variants.length === 0 ? (
                        <EmptyState title={STRINGS.abEmpty} helper={STRINGS.abEmptyHint} />
                      ) : (
                        <ul className="mt-3 space-y-2">
                          {variants.map((v) => (
                            <li key={v.name} className="flex items-center justify-between gap-2 rounded-inner border border-hair bg-inset/50 px-3 py-2">
                              <span className="font-mono text-label-sm text-ink-2">{v.name}</span>
                              <span className="flex gap-2 text-micro tabular-nums text-ink-3">
                                <span>{v.opens} opens</span>
                                <span>{v.clicks} clicks</span>
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                    <aside className="flex gap-3 rounded-card border border-lilac-hair bg-lilac-tint p-4" aria-label={STRINGS.quietTitle}>
                      <Moon className="h-5 w-5 shrink-0 text-lilac-ink" />
                      <div>
                        <h2 className="text-label font-semibold text-lilac-ink">{STRINGS.quietTitle}</h2>
                        <p className="mt-1 text-label-sm leading-relaxed text-ink-2">{STRINGS.quietBody}</p>
                      </div>
                    </aside>
                  </div>
                </div>
              </section>
            )}
          </>
        )}

        <Modal
          open={wfModal !== null}
          onClose={() => setWfModal(null)}
          title={wfModal === 'new' ? STRINGS.newWorkflow : STRINGS.editWorkflow}
          size="lg"
        >
          {wfModal !== null && (
            <WorkflowBuilder
              initial={wfModal === 'new' ? null : wfModal}
              onCancel={() => setWfModal(null)}
              onSaved={(saved) => {
                setWorkflows((rows) =>
                  wfModal === 'new' ? [saved, ...rows] : rows.map((r) => (r.id === saved.id ? saved : r))
                );
                setWfModal(null);
              }}
            />
          )}
        </Modal>

        <Modal
          open={tplModal !== null}
          onClose={() => setTplModal(null)}
          title={tplModal === 'new' ? STRINGS.newTemplate : STRINGS.editTemplate}
          size="2xl"
        >
          {tplModal !== null && (
            <TemplateEditor
              initial={tplModal === 'new' ? null : tplModal}
              onCancel={() => setTplModal(null)}
              onSaved={(saved) => {
                setTemplates((rows) =>
                  tplModal === 'new' ? [saved, ...rows] : rows.map((r) => (r.id === saved.id ? saved : r))
                );
                setTplModal(null);
              }}
            />
          )}
        </Modal>

        <Modal open={confirming !== null} onClose={() => setConfirming(null)} title={STRINGS.deleteTitle} size="sm">
          <p className="text-body-sm text-ink-3">
            {confirming?.row?.name} — {STRINGS.deleteBody}
          </p>
          <div className="mt-4 flex gap-2">
            <Button variant="secondary" className="flex-1" onClick={() => setConfirming(null)} data-autofocus>
              {STRINGS.cancel}
            </Button>
            <Button variant="danger" className="flex-1" onClick={doDelete} loading={deleting}>
              {STRINGS.delete}
            </Button>
          </div>
        </Modal>
      </div>
    </DashboardLayout>
  );
}
