import { useCallback, useEffect, useState } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import DashboardLayout from '../layouts/DashboardLayout';
import AdminDoubtQueue from '../components/AdminDoubtQueue';
import BatchDoubtBoard from '../components/BatchDoubtBoard';
import Button from '../components/Button';
import Card from '../components/Card';
import EmptyState from '../components/EmptyState';
import Segmented from '../components/Segmented';
import Modal from '../components/Modal';
import LoadingSpinner from '../components/LoadingSpinner';
import Select from '../components/ui/Select';
import { CircleHelp, MessagesSquare, Video } from 'lucide-react';
import { SkeletonListPage } from '../components/Skeleton';
import { useAuthStore } from '../stores/authStore';
import api from '../services/api';
import { useFileUrl } from '../utils/fileUrl';

/**
 * Doubts — board + live doubt-clearing sessions in one page.
 *
 * Two tabs, decided by `?tab=` (`board` by default, `sessions` for the
 * scheduled doubt-clearing sessions and their recordings):
 *   board    — the cohort Q&A. Admins without a deep link see the
 *              institute-wide backlog (AdminDoubtQueue); anyone carrying
 *              `?doubt=<id>` lands on that thread; everyone else picks one
 *              of their batches and gets its board.
 *   sessions — scheduled live doubt sessions + recording handoff, with
 *              scheduling gated to teaching staff.
 *
 * The board still needs a batch id, which a bare link does not carry, so the
 * thread endpoint resolves it for `?doubt=` links. Access control stays on
 * the board's own endpoints; this page only hands over.
 */

// ─── Board tab ────────────────────────────────────────────────────────────────
function BoardPanel() {
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const doubtId = searchParams.get('doubt');
  const isOffice = user?.role === 'admin' || user?.role === 'sub_admin';

  const [batchId, setBatchId] = useState(null);
  const [loading, setLoading] = useState(!!doubtId);
  const [failed, setFailed] = useState(false);
  const [batches, setBatches] = useState([]);
  const [batchesLoading, setBatchesLoading] = useState(false);
  const [batchesFailed, setBatchesFailed] = useState(false);
  const [picked, setPicked] = useState('');

  // Reset/prime the shell when the deep-link id changes, during render via
  // the previous-value comparison — the old effect set this state
  // synchronously right after render, which is what set-state-in-effect
  // flags. On first mount the useState initialisers already cover it, since
  // the comparison does not fire when prev === current.
  const [prevDoubtId, setPrevDoubtId] = useState(doubtId);
  if (doubtId !== prevDoubtId) {
    setPrevDoubtId(doubtId);
    if (!doubtId) {
      setBatchId(null);
      setLoading(false);
      setFailed(false);
    } else {
      setLoading(true);
      setFailed(false);
    }
  }

  useEffect(() => {
    if (!doubtId) return undefined;

    let cancelled = false;

    api.get(`/doubts/${doubtId}`)
      .then((res) => {
        if (!cancelled) setBatchId(res.data?.doubt?.batch_id || null);
      })
      .catch((error) => {
        if (cancelled) return;
        setFailed(true);
        toast.error(error.response?.data?.error || 'Failed to open doubt');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => { cancelled = true; };
  }, [doubtId]);

  // Everyone who is not office staff (and has no deep link) picks one of
  // their own batches. GET /batches is role-scoped server-side — a student
  // only ever sees enrolled batches here.
  useEffect(() => {
    if (isOffice || doubtId) return undefined;
    let cancelled = false;
    setBatchesLoading(true);
    setBatchesFailed(false);
    api.get('/batches')
      .then((res) => {
        if (cancelled) return;
        const list = res.data?.batches || [];
        setBatches(list);
        if (list.length > 0) setPicked((p) => p || String(list[0].id));
      })
      .catch(() => { if (!cancelled) setBatchesFailed(true); })
      .finally(() => { if (!cancelled) setBatchesLoading(false); });
    return () => { cancelled = true; };
  }, [isOffice, doubtId]);

  // No deep link and an office role: show the backlog instead of an empty shell.
  if (isOffice && !doubtId) {
    return <AdminDoubtQueue />;
  }

  if (doubtId) {
    if (loading) {
      /* The board it is replaced by is a full-height panel, so the
         skeleton is given the same frame — a short 3-row list collapsed
         the page and the layout jumped when the thread arrived. */
      return (
        <Card padded={false} className="p-5">
          <SkeletonListPage rows={6} />
        </Card>
      );
    }
    if (failed || !batchId) {
      return (
        <Card>
          <EmptyState
            icon={CircleHelp}
            title="Doubt not found"
            helper="It may have been removed, or you no longer have access to its batch."
            action={
              <Button size="sm" variant="secondary" onClick={() => navigate('/dashboard')}>
                Back to dashboard
              </Button>
            }
          />
        </Card>
      );
    }
    return <BatchDoubtBoard batchId={batchId} focusDoubtId={doubtId} />;
  }

  if (batchesLoading) {
    return (
      <Card padded={false} className="p-5">
        <SkeletonListPage rows={6} />
      </Card>
    );
  }

  if (batchesFailed) {
    return (
      <Card>
        <EmptyState
          icon={CircleHelp}
          title="Could not load your batches"
          helper="Check your connection and try again."
          action={
            <Button size="sm" variant="secondary" onClick={() => window.location.reload()}>
              Retry
            </Button>
          }
        />
      </Card>
    );
  }

  if (batches.length === 0) {
    return (
      <Card>
        <EmptyState
          icon={MessagesSquare}
          title="No batches yet"
          helper="Once you join a batch, its doubt board appears here. Open a doubt from a batch chat message to read its thread."
          action={
            <Button size="sm" variant="secondary" onClick={() => navigate('/dashboard')}>
              Back to dashboard
            </Button>
          }
        />
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      <Card className="p-3">
        <Select
          size="sm"
          label="Batch board"
          value={picked}
          onChange={(e) => setPicked(e.target.value)}
          aria-label="Choose a batch board"
        >
          {batches.map((b) => (
            <option key={b.id} value={String(b.id)}>
              {b.name || `Batch #${b.id}`}
            </option>
          ))}
        </Select>
      </Card>
      {picked ? (
        <BatchDoubtBoard key={picked} batchId={picked} />
      ) : (
        <Card>
          <EmptyState
            icon={MessagesSquare}
            title="No batch selected"
            helper="Choose one of your batches above to open its doubt board."
          />
        </Card>
      )}
    </div>
  );
}

// ─── Sessions tab ─────────────────────────────────────────────────────────────
function asArray(v) {
  if (Array.isArray(v)) return v;
  return v?.rows || v?.sessions || v?.items || [];
}

const EMPTY_SESSION_FORM = { batch: '', topic: '', startsAt: '', autoRecord: true };

function SessionsPanel() {
  const user = useAuthStore((s) => s.user);
  const canSchedule = ['teacher', 'admin', 'sub_admin'].includes(user?.role);
  const [batchId, setBatchId] = useState('');
  const [batches, setBatches] = useState([]);
  const [sessions, setSessions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [activeId, setActiveId] = useState(null);
  const [detail, setDetail] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [showSchedule, setShowSchedule] = useState(false);
  const [form, setForm] = useState(EMPTY_SESSION_FORM);
  const [saving, setSaving] = useState(false);
  const [recordingUrl, setRecordingUrl] = useState('');
  const [savingRec, setSavingRec] = useState(false);

  useEffect(() => {
    let cancelled = false;
    api.get('/batches')
      .then((res) => { if (!cancelled) setBatches(res.data?.batches || res.data || []); })
      .catch(() => { if (!cancelled) setBatches([]); });
    return () => { cancelled = true; };
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = batchId ? { batch_id: batchId } : {};
      const res = await api.get('/doubt-sessions', { params });
      const list = asArray(res.data);
      setSessions(list);
      if (list.length === 0) {
        setActiveId(null);
        setDetail(null);
      } else {
        setActiveId((prev) => {
          if (prev != null && list.some((s) => String(s?.id) === String(prev))) return prev;
          setDetailLoading(true);
          return list[0]?.id ?? null;
        });
      }
    } catch (e) {
      toast.error(e.response?.data?.error || 'Failed to load doubt sessions');
    } finally {
      setLoading(false);
    }
  }, [batchId]);

  useEffect(() => {
    const t = setTimeout(() => { load(); }, 0);
    return () => clearTimeout(t);
  }, [load]);

  const selectSession = (id) => {
    setDetail(null);
    setDetailLoading(true);
    setActiveId(id);
  };

  useEffect(() => {
    if (activeId == null) return undefined;
    let off = false;
    api.get(`/doubt-sessions/${activeId}`)
      .then((res) => { if (!off) { setDetail(res.data); setRecordingUrl(res.data?.recording_url || ''); } })
      .catch((e) => { if (!off) toast.error(e.response?.data?.error || 'Failed to load session'); })
      .finally(() => { if (!off) setDetailLoading(false); });
    return () => { off = true; };
  }, [activeId]);

  const schedule = async () => {
    if (!form.topic.trim() || !form.startsAt) return;
    setSaving(true);
    try {
      const payload = { topic: form.topic.trim(), starts_at: form.startsAt, auto_record: form.autoRecord };
      if (form.batch.trim()) payload.batch_id = form.batch.trim();
      const res = await api.post('/doubt-sessions', payload);
      setSessions((p) => [res.data, ...p]);
      setActiveId(res.data?.id ?? null);
      setForm(EMPTY_SESSION_FORM);
      setShowSchedule(false);
      toast.success('Doubt session scheduled');
    } catch (e) {
      toast.error(e.response?.data?.error || 'Failed to schedule session');
    } finally {
      setSaving(false);
    }
  };

  const saveRecording = async () => {
    if (!recordingUrl.trim() || activeId == null) return;
    setSavingRec(true);
    try {
      const res = await api.patch(`/doubt-sessions/${activeId}/recording`, { recording_url: recordingUrl.trim() });
      setDetail(res.data);
      toast.success('Recording saved');
    } catch (e) {
      toast.error(e.response?.data?.error || 'Failed to save recording');
    } finally {
      setSavingRec(false);
    }
  };

  const rec = detail?.recording_url;
  const resolvedRec = useFileUrl(rec && /^\/(uploads|class-recordings)\//.test(rec) ? rec : '');
  const safeRecHref = rec && (/^https?:\/\//i.test(rec) || /^\/(uploads|class-recordings)\//.test(rec))
    ? (resolvedRec || rec)
    : null;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-h4 font-bold tracking-tight text-ink font-display">Live doubt sessions</h2>
          <p className="text-xs text-ink-3 mt-1">Scheduled doubt-clearing sessions and their recordings</p>
        </div>
        {canSchedule && (
          <Button size="sm" onClick={() => setShowSchedule(true)}>Schedule session</Button>
        )}
      </div>
      <div className="flex flex-wrap gap-2 items-center">
        <Select
          aria-label="Filter by cohort"
          value={batchId}
          onChange={(e) => setBatchId(e.target.value)}
          className="w-full sm:w-64"
        >
          <option value="">All cohorts</option>
          {batches.map((b) => (
            <option key={b.id} value={String(b.id)}>{b.name}</option>
          ))}
        </Select>
        <Button size="sm" variant="secondary" onClick={load} disabled={loading}>Refresh</Button>
      </div>
      {loading ? <LoadingSpinner message="Loading sessions..." /> : (
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(280px,340px)_minmax(0,1fr)] gap-4">
          <div className="rounded-card border border-hair bg-card shadow-e-card overflow-hidden">
            {sessions.length === 0 ? <EmptyState icon={Video} title="No upcoming sessions" helper="The next scheduled live doubt session appears here." /> : (
              <ul className="divide-y divide-hair max-h-[60vh] overflow-y-auto">
                {sessions.map((s, i) => {
                  const on = String(s?.id) === String(activeId);
                  return (
                    <li key={s?.id ?? `session-${i}`}>
                      <button type="button" onClick={() => selectSession(s?.id)} aria-current={on ? 'true' : undefined} className={`w-full text-left px-4 py-3 cursor-pointer ${on ? 'bg-acc-tint font-semibold text-ink' : 'text-ink-2 hover:bg-tile'}`}>
                        <span className="block truncate text-sm">{s?.topic || 'Untitled session'}</span>
                        <span className="block text-micro text-ink-3 mt-0.5">{s?.starts_at || s?.startsAt || ''}{s?.batch_id ? ` · Batch ${s.batch_id}` : ''}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
          <div className="rounded-card border border-hair bg-card shadow-e-card p-4">
            <h3 className="text-label-sm font-bold text-ink">Session detail</h3>
            {activeId == null ? <EmptyState icon={Video} title="Select a session to see details" />
              : detailLoading ? <LoadingSpinner message="Loading detail..." /> : detail && (
              <div className="mt-2">
                <p className="text-sm font-semibold text-ink">{detail?.topic || 'Untitled session'}</p>
                <p className="text-xs text-ink-3 mt-1">{detail?.starts_at || detail?.startsAt || ''}{detail?.batch_id ? ` · Batch ${detail.batch_id}` : ''}{detail?.auto_record ? ' · Auto-record on' : ''}</p>
                <div className="mt-4 border-t border-hair pt-3">
                  <p className="text-micro font-semibold text-ink-3">Recording</p>
                  {safeRecHref ? <a href={safeRecHref} target="_blank" rel="noreferrer" className="text-sm text-acc underline break-all">Open recording</a>
                    : rec ? <p className="text-xs text-bad-ink mt-1">Unsupported recording link</p>
                    : <p className="text-xs text-ink-3 mt-1">No recording linked yet.</p>}
                  {canSchedule && (
                    <div className="mt-2 flex gap-2">
                      <input value={recordingUrl} onChange={(e) => setRecordingUrl(e.target.value)} placeholder="Paste recording URL…" aria-label="Recording" className="h-9 flex-1 rounded-inner border border-hair bg-card px-3 text-sm text-ink" />
                      <Button size="sm" onClick={saveRecording} disabled={savingRec || !recordingUrl.trim()}>Save recording</Button>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      <Modal open={showSchedule} onClose={() => setShowSchedule(false)} title="Schedule session">
        <div className="grid gap-3">
          <label className="grid gap-1 text-sm text-ink-2">
            Cohort (optional)
            <select value={form.batch} onChange={(e) => setForm((f) => ({ ...f, batch: e.target.value }))} className="h-9 rounded-inner border border-hair bg-card px-3 text-sm text-ink">
              <option value="">All institute students</option>
              {batches.map((b) => (
                <option key={b.id} value={String(b.id)}>{b.name}</option>
              ))}
            </select>
          </label>
          <label className="grid gap-1 text-sm text-ink-2">Topic<input value={form.topic} onChange={(e) => setForm((f) => ({ ...f, topic: e.target.value }))} placeholder="e.g. Rotational mechanics Q&A" className="h-9 rounded-inner border border-hair bg-card px-3 text-sm text-ink" /></label>
          <label className="grid gap-1 text-sm text-ink-2">Start time<input type="datetime-local" value={form.startsAt} onChange={(e) => setForm((f) => ({ ...f, startsAt: e.target.value }))} className="h-9 rounded-inner border border-hair bg-card px-3 text-sm text-ink" /></label>
          <label className="flex items-center gap-2 text-sm text-ink-2"><input type="checkbox" checked={form.autoRecord} onChange={(e) => setForm((f) => ({ ...f, autoRecord: e.target.checked }))} className="h-4 w-4 accent-[var(--acc)]" />Auto-record this session</label>
          <div className="flex justify-end gap-2 pt-1">
            <Button size="sm" variant="secondary" onClick={() => setShowSchedule(false)}>Cancel</Button>
            <Button size="sm" onClick={schedule} disabled={saving || !form.topic.trim() || !form.startsAt} loading={saving}>Schedule</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

// ─── Page shell with tabs ─────────────────────────────────────────────────────
export default function DoubtsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const tab = searchParams.get('tab') === 'sessions' ? 'sessions' : 'board';

  const setTab = (next) => {
    setSearchParams((prev) => {
      const p = new URLSearchParams(prev);
      if (next === 'sessions') p.set('tab', 'sessions');
      else p.delete('tab');
      return p;
    }, { replace: true });
  };

  return (
    <DashboardLayout>
      <div className="mx-auto max-w-7xl space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-3 pb-4 border-b border-hair">
          <div className="min-w-0">
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">Help & Discussion</p>
            <h1 className="text-page-title font-bold text-ink font-display break-words">Doubts</h1>
            <p className="text-body-sm text-ink-3 mt-1">Ask questions, get answers, and join live doubt-clearing sessions</p>
          </div>
          <Segmented
            ariaLabel="Switch between doubt board and live sessions"
            size="sm"
            value={tab}
            onChange={setTab}
            options={[
              { value: 'board', label: 'Board' },
              { value: 'sessions', label: 'Sessions' },
            ]}
          />
        </div>
        {tab === 'sessions' ? <SessionsPanel /> : <BoardPanel />}
      </div>
    </DashboardLayout>
  );
}
