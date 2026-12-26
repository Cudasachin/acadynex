import { useState, useEffect } from 'react';
import toast from 'react-hot-toast';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import StatBand from '../components/StatBand';
import Button from '../components/Button';
import EmptyState from '../components/EmptyState';
import Select from '../components/ui/Select';
import { SkeletonListPage } from '../components/Skeleton';
import { CalendarIcon, ClockFilledIcon, DiskIcon, ChevronDownIcon, PlayCircleIcon, DocumentIcon } from '../components/Icon';
import api from '../services/api';
import { usePermissions } from '../hooks/usePermissions';
import { useConfirm } from '../hooks/useConfirm';
import { useAuthStore } from '../stores/authStore';
import SignedRecordingPlayer, { SignedRecordingDownload } from '../components/SignedRecordingPlayer';

function fmt(d) {
  if (!d) return '—';
  return new Date(d).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short',
    year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true,
  }) + ' IST';
}

function fmtDuration(seconds) {
  if (!seconds) return '—';
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return `${m}m ${s}s`;
}

// ─── Batch Accordion Row ──────────────────────────────────────────────────────
function BatchGroup({ batchKey, group, onDelete, canWrite, canDownload }) {
  void batchKey; // grouped-by key is not needed per row
  const [open, setOpen] = useState(false);
  const [playing, setPlaying] = useState(null);
  // Engagement reports (Phase 8 #3). Keyed by class, not by recording row:
  // plugNmeet exports one report per SESSION, so a class shows all of its
  // reports here and the teacher matches them to the sessions by date.
  const [reports, setReports] = useState(null);

  const fmtSize = (bytes) => {
    if (!bytes) return '—';
    if (bytes > 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
    return `${Math.round(bytes / (1024 * 1024))} MB`;
  };

  const toggleReports = async (classId) => {
    if (reports?.classId === classId) {
      setReports(null);
      return;
    }
    setReports({ classId, items: [], loading: true, error: null });
    try {
      const res = await api.get(`/recordings/class/${classId}/artifacts`);
      setReports({ classId, items: res.data.artifacts || [], loading: false, error: null });
    } catch (err) {
      setReports({
        classId,
        items: [],
        loading: false,
        error: err?.response?.data?.error || 'Could not load reports',
      });
    }
  };

  const downloadReport = async (artifact) => {
    try {
      const res = await api.get(`/recordings/artifacts/${artifact.artifactId}/download`, {
        responseType: 'blob',
      });
      const url = URL.createObjectURL(res.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = artifact.fileName || 'engagement-report.json';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error('[recordings] report download failed:', err);
      toast.error('This report could not be downloaded.');
    }
  };

  return (
    <Card className="p-0 overflow-hidden mb-2.5">
      <button
        onClick={() => setOpen(o => !o)}
        className="w-full flex items-center justify-between gap-3 p-4 hover:bg-inset transition-colors text-left cursor-pointer"
      >
        <div className="flex items-center gap-2.5 flex-wrap min-w-0">
          <span className="font-bold text-xs sm:text-sm text-ink truncate">{group.label}</span>
          {group.is_demo_batch && (
            <span className="text-micro font-semibold px-2 py-0.5 rounded-full bg-acc-tint text-acc-ink shrink-0">Demo</span>
          )}
          {group.language && (
            <span className="text-micro bg-acc-tint text-acc-ink px-2 py-0.5 rounded-full font-semibold shrink-0" title="Course & Sub-Course">
              {group.language}{group.level ? ` • ${group.level}` : ''}
            </span>
          )}
          <span className="text-micro text-ink-3 bg-tile px-2 py-0.5 rounded-full shrink-0 font-medium">
            {group.items.length} recording{group.items.length !== 1 ? 's' : ''}
          </span>
        </div>
        <span className={`text-ink-4 shrink-0 transition-transform duration-200 ${open ? 'rotate-180' : ''}`}>
          <ChevronDownIcon className="w-4 h-4" />
        </span>
      </button>

      {open && (
        <div className="divide-y divide-hair border-t border-hair bg-inset/50">
          {group.items.map(rec => (
            <div key={rec.id} className="p-4">
              <div className="flex items-start justify-between gap-4 flex-wrap">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap mb-1">
                    <h3 className="font-bold text-fine sm:text-sm text-ink truncate">{rec.class_title || 'Untitled Session'}</h3>
                    {rec.status === 'recording' && (
                      <span className="text-micro font-semibold px-2 py-0.5 rounded-full bg-bad-tint text-bad-ink animate-pulse">
                        Live Recording
                      </span>
                    )}
                    {rec.status === 'processing' && (
                      <span className="text-micro font-semibold px-2 py-0.5 rounded-full bg-warn-tint text-warn-ink">
                        Processing…
                      </span>
                    )}
                    {rec.status === 'interrupted' && (
                      <span className="text-micro font-semibold px-2 py-0.5 rounded-full bg-warn-tint text-warn-ink">
                        Interrupted — sync to recover
                      </span>
                    )}
                    {rec.status === 'failed' && (
                      <span className="text-micro font-semibold px-2 py-0.5 rounded-full bg-bad-tint text-bad">
                        Failed
                      </span>
                    )}
                    {/* The important one: a recording can be `completed` and still
                        have nothing to play if plugNmeet's file-path webhook was
                        dropped. Saying so beats a silent dead row. */}
                    {rec.status === 'completed' && !rec.stream_url && (
                      <span className="text-micro font-semibold px-2 py-0.5 rounded-full bg-warn-tint text-warn-ink">
                        File not found — use “Sync with Server”
                      </span>
                    )}
                    {rec.status === 'completed' && rec.stream_url && (
                      <span className="text-micro font-semibold px-2 py-0.5 rounded-full bg-ok-tint text-ok-ink">
                        Ready
                      </span>
                    )}
                    {rec.status === 'completed' && rec.stream_url && rec.file_exists === false && (
                      <span className="text-micro font-semibold px-2 py-0.5 rounded-full bg-warn-tint text-warn-ink">
                        File missing on disk
                      </span>
                    )}
                  </div>
                    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-ink-3">
                      <span className="flex items-center gap-1"><CalendarIcon className="w-3.5 h-3.5" /> {fmt(rec.scheduled_at)}</span>
                      {rec.duration && <span className="flex items-center gap-1"><ClockFilledIcon className="w-3.5 h-3.5" /> {fmtDuration(rec.duration)}</span>}
                      {rec.file_size && <span className="flex items-center gap-1"><DiskIcon className="w-3.5 h-3.5" /> {fmtSize(rec.file_size)}</span>}
                    </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  {rec.stream_url && (
                    <Button
                      size="xs"
                      onClick={() => setPlaying(playing === rec.id ? null : rec.id)}
                    >
                      {playing === rec.id ? 'Close' : (
                        <span className="flex items-center gap-1.5">
                          <PlayCircleIcon className="w-4 h-4" /> Play
                        </span>
                      )}
                    </Button>
                  )}
                  {rec.stream_url && canDownload && (
                    <SignedRecordingDownload
                      recording={rec}
                      className="px-2.5 py-1 text-xs font-semibold rounded-ctrl bg-tile text-ink-2 hover:bg-tiledeep transition-colors"
                    >
                      Download
                    </SignedRecordingDownload>
                  )}
                  {canDownload && (
                    <Button
                      size="xs"
                      onClick={() => toggleReports(rec.class_id)}
                      title="Per-session engagement report (joins, talk time, poll results)"
                    >
                      <span className="flex items-center gap-1.5">
                        <DocumentIcon className="w-4 h-4" />
                        {reports?.classId === rec.class_id ? 'Close' : 'Report'}
                      </span>
                    </Button>
                  )}
                  {canWrite && (
                    <button
                      onClick={() => onDelete(rec)}
                      className="p-1.5 text-bad hover:bg-bad-tint rounded-ctrl transition-colors cursor-pointer"
                      title="Delete recording"
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                        <path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                      </svg>
                    </button>
                  )}
                </div>
              </div>

              {playing === rec.id && rec.stream_url && (
                <div className="mt-3">
                  <SignedRecordingPlayer
                    recording={rec}
                    recordingId={rec.id}
                    title={rec.title || rec.class_title}
                    enableWatermark={true}
                  />
                </div>
              )}

              {reports?.classId === rec.class_id && (
                <div className="mt-3 rounded-ctrl border border-hair bg-card p-3">
                  <div className="flex items-center justify-between gap-3 flex-wrap mb-2">
                    <span className="text-xs font-bold text-ink flex items-center gap-1.5">
                      <DocumentIcon className="w-3.5 h-3.5" /> Engagement reports
                    </span>
                    <span className="text-micro text-ink-4">
                      One per session — generated when the class ends
                    </span>
                  </div>
                  {reports.loading && <p className="text-xs text-ink-3">Loading…</p>}
                  {!reports.loading && reports.error && (
                    <p className="text-xs text-bad">{reports.error}</p>
                  )}
                  {!reports.loading && !reports.error && reports.items.length === 0 && (
                    <p className="text-xs text-ink-3">
                      No reports for this class yet. A report is written when a recorded session ends.
                    </p>
                  )}
                  {!reports.loading && !reports.error && reports.items.map(a => (
                    <div
                      key={a.artifactId}
                      className="flex items-center justify-between gap-3 py-2 border-t border-hair first:border-t-0"
                    >
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-ink truncate">
                          {a.fileName || 'engagement-report.json'}
                        </p>
                        <p className="text-micro text-ink-4">
                          {fmt(a.created)}{a.fileSize ? ` · ${fmtSize(a.fileSize)}` : ''}
                        </p>
                      </div>
                      <Button size="xs" onClick={() => downloadReport(a)}>Download</Button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

// ─── Main Page ────────────────────────────────────────────────────────────────
export default function AdminRecordingsPage() {
  const confirm = useConfirm();
  const [recordings, setRecordings] = useState([]);
  const [loading, setLoading] = useState(true);
  const [purging, setPurging] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [totalMb, setTotalMb] = useState(0);
  const [batchTypeFilter, setBatchTypeFilter] = useState('all');
  const [filters, setFilters] = useState({ language: '', level: '', search: '' });
  const { canWrite } = usePermissions();
  const { user } = useAuthStore();

  /** Pure loader — no state, so the mount effect can await it safely. */
  const loadRecordings = async () => {
    const res = await api.get('/recordings/all');
    return { recordings: res.data.recordings || [], totalMb: res.data.total_mb || 0 };
  };

  const fetchRecordings = async () => {
    setLoading(true);
    try {
      const { recordings, totalMb } = await loadRecordings();
      setRecordings(recordings);
      setTotalMb(totalMb);
    } catch {
      toast.error('Failed to load recordings');
    } finally {
      setLoading(false);
    }
  };

  // Mount-only load with a cancellation guard, so a slow response cannot set
  // state after the admin has navigated away. `fetchRecordings` above is the
  // manual "Refresh" path.
  useEffect(() => {
    let cancelled = false;
    loadRecordings()
      .then(({ recordings, totalMb }) => {
        if (cancelled) return;
        setRecordings(recordings);
        setTotalMb(totalMb);
      })
      .catch(() => { if (!cancelled) toast.error('Failed to load recordings'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  /**
   * Reconcile against the meeting server.
   *
   * plugNmeet's `recording_transcoding_finished` webhook — the only event that
   * marks a recording complete — carries no file path; that arrives on the
   * earlier `recording_proceeded`. If that webhook was ever dropped, the row sits
   * as "completed" with nothing playable, and students see nothing at all. The
   * backend repairs those rows from plugNmeet's own API (and every 15 minutes
   * via cron); this button just triggers it on demand.
   */
  const handleSync = async () => {
    setSyncing(true);
    try {
      const res = await api.post('/recordings/sync', {});
      toast.success(res.data?.message || 'Recordings synced with the meeting server');
      fetchRecordings();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Sync failed');
    } finally {
      setSyncing(false);
    }
  };

  const handleDelete = async (rec) => {
    if (!(await confirm({
      title: 'Delete this recording?',
      message: 'Students lose access to it immediately and the file cannot be recovered.',
      detail: rec.class_title,
      confirmLabel: 'Delete recording',
    }))) return;
    try {
      await api.delete(`/recordings/${rec.id}`);
      toast.success('Recording deleted');
      setRecordings(prev => prev.filter(r => r.id !== rec.id));
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to delete');
    }
  };

  const handlePurgeExpired = async () => {
    if (!(await confirm({
      title: 'Purge expired recordings?',
      message: 'Every recording older than 48 hours is deleted for all batches. This cannot be undone.',
      confirmLabel: 'Purge now',
    }))) return;
    setPurging(true);
    try {
      const res = await api.post('/recordings/purge-expired');
      toast.success(res.data.message || 'Cleanup complete');
      fetchRecordings();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Purge failed');
    } finally {
      setPurging(false);
    }
  };

  const filterLanguages = [...new Set(recordings.map(r => r.language).filter(Boolean))].sort();
  const filterLevels = [...new Set(
    recordings
      .filter(r => !filters.language || r.language === filters.language)
      .map(r => r.level).filter(Boolean)
  )].sort();

  const filtered = recordings.filter(r => {
    if (batchTypeFilter === 'regular' && r.is_demo_batch) return false;
    if (batchTypeFilter === 'demo' && !r.is_demo_batch) return false;
    if (filters.language && r.language !== filters.language) return false;
    if (filters.level && r.level !== filters.level) return false;
    if (filters.search) {
      const q = filters.search.toLowerCase();
      if (
        !r.class_title?.toLowerCase().includes(q) &&
        !r.batch_name?.toLowerCase().includes(q) &&
        !r.language?.toLowerCase().includes(q) &&
        !r.level?.toLowerCase().includes(q)
      ) return false;
    }
    return true;
  });

  const byBatch = filtered.reduce((acc, r) => {
    const key = r.batch_id || 'no-batch';
    const label = r.batch_name || 'No Batch';
    if (!acc[key]) acc[key] = { label, language: r.language, level: r.level, is_demo_batch: r.is_demo_batch, items: [] };
    acc[key].items.push(r);
    return acc;
  }, {});

  const batchGroups = Object.entries(byBatch);

  const readyCount = recordings.filter(r => r.status === 'completed' && r.stream_url).length;
  const processingCount = recordings.filter(r => r.status === 'processing' || r.status === 'interrupted' || r.status === 'recording').length;

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Header (§4.7 rhythm) */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">Media Archive</p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">Class Recordings</h1>
            <p className="text-body-sm text-ink-3 mt-1">
              {recordings.length} recordings stored • {totalMb} MB total disk utilization
            </p>
          </div>
          {canWrite('recordings') && user?.role !== 'channel_partner' && (
            <div className="flex items-center gap-2 self-start sm:self-auto">
              <button
                onClick={handleSync}
                disabled={syncing}
                title="Re-check every unfinished recording against the meeting server"
                className="h-9 px-3.5 rounded-ctrl text-xs font-semibold text-ink-2 bg-card hover:bg-tile border border-hair shadow-e-card transition-all active:scale-[0.98] cursor-pointer disabled:opacity-50"
              >
                {syncing ? 'Syncing…' : 'Sync with Server'}
              </button>
              <button
                onClick={handlePurgeExpired}
                disabled={purging}
                className="h-9 px-3.5 rounded-ctrl text-xs font-semibold text-bad-ink bg-bad-tint hover:bg-bad-ink hover:text-white border border-bad-hair transition-all active:scale-[0.98] cursor-pointer disabled:opacity-50"
              >
                {purging ? 'Purging…' : 'Purge Expired'}
              </button>
            </div>
          )}
        </div>

        {/* StatBand */}
        <StatBand
          stats={[
            { label: 'Total Recordings', value: recordings.length },
            { label: 'Ready to Stream', value: readyCount, tone: 'text-ok' },
            { label: 'Processing / Interrupted', value: processingCount, tone: processingCount > 0 ? 'text-warn' : 'text-ink' },
            { label: 'Total Size', value: `${totalMb} MB` },
          ]}
          items={[
            { label: 'Total Recordings', value: recordings.length },
            { label: 'Ready to Stream', value: readyCount, tone: 'text-ok' },
            { label: 'Processing / Interrupted', value: processingCount, tone: processingCount > 0 ? 'text-warn' : 'text-ink' },
            { label: 'Total Size', value: `${totalMb} MB` },
          ]}
        />

        {/* Filters Row */}
        <div className="flex gap-1.5 p-1 rounded-full bg-slab border border-hair w-fit">
          {[
            { key: 'all', label: 'All Recordings' },
            { key: 'regular', label: 'Regular Batches' },
            { key: 'demo', label: 'Demo Batches' },
          ].map(t => (
            <button
              key={t.key}
              onClick={() => setBatchTypeFilter(t.key)}
              className={`h-8 px-3.5 rounded-full font-semibold text-xs transition-colors duration-[120ms] cursor-pointer ${
                batchTypeFilter === t.key
                  ? 'bg-card text-ink shadow-e-pill'
                  : 'text-ink-2 hover:text-ink hover:bg-tile'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {/* Filter Controls */}
        <Card className="p-3">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <Select
              size="sm"
              value={filters.language}
              onChange={e => setFilters({ ...filters, language: e.target.value, level: '' })}
              aria-label="Filter by Course"
            >
              <option value="">All Courses</option>
              {filterLanguages.map(l => <option key={l} value={l}>{l}</option>)}
            </Select>
            <Select
              size="sm"
              value={filters.level}
              onChange={e => setFilters({ ...filters, level: e.target.value })}
              aria-label="Filter by Sub-Course"
            >
              <option value="">All Sub-Courses</option>
              {filterLevels.map(l => <option key={l} value={l}>{l}</option>)}
            </Select>
            <div className="relative">
              <input
                value={filters.search}
                onChange={e => setFilters({ ...filters, search: e.target.value })}
                placeholder="Search recordings by class, batch, or course…"
                className="w-full h-9 pl-8 pr-3 text-xs rounded-ctrl border border-hair bg-card text-ink placeholder:text-ink-4 focus:outline-none focus:ring-2 focus:ring-acc-tint focus:border-acc"
              />
              <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-4">
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2.5">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
              </span>
            </div>
          </div>
        </Card>

        {/* Content */}
        {loading ? (
          <SkeletonListPage rows={5} />
        ) : recordings.length === 0 ? (
          <Card>
            <EmptyState icon={PlayCircleIcon} title="No recordings found" helper="Recordings are automatically saved when class sessions conclude." />
          </Card>
        ) : batchGroups.length === 0 ? (
          <Card>
            <EmptyState icon={DiskIcon} title="No recordings match" helper="No recordings match the selected filter criteria." />
          </Card>
        ) : (
          <div>
            {batchGroups.map(([key, group]) => (
              <BatchGroup
                key={key}
                batchKey={key}
                group={group}
                onDelete={handleDelete}
                canWrite={canWrite('recordings') && user?.role !== 'channel_partner'}
                canDownload={user?.role !== 'channel_partner'}
              />
            ))}
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
