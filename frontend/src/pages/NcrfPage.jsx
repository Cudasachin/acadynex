import PageShell from '../components/PageShell';
import { useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import api from '../services/api';
import { useAuthStore } from '../stores/authStore';
import Card from '../components/Card';
import Button from '../components/Button';
import Modal from '../components/Modal';
import LoadingSpinner from '../components/LoadingSpinner';
import EmptyState from '../components/EmptyState';
import Badge from '../components/Badge';

const STRINGS = {
  kicker: 'NCRF credits',
  title: 'Credit Ledger',
  sub: 'Student credit history, accumulation, transfer and institute seal.',
  ledger: 'Ledger',
  total: 'Total credits',
  studentId: 'Student ID',
  load: 'Load',
  acc: 'Accumulate credits',
  credits: 'Credits',
  add: 'Add',
  transfer: 'Transfer credit',
  creditId: 'Credit ID',
  transferTo: 'Transfer to (student ID)',
  move: 'Transfer',
  seal: 'Institute seal',
  editSeal: 'Edit seal',
  save: 'Save seal',
  issuer: 'Issuer name',
  empty: 'No credits yet',
  emptyHelper: 'Load a student ledger or accumulate the first credit entry.',
};

const inputCls = 'w-full rounded-card border border-hair bg-canvas px-3 py-2 text-sm text-ink outline-none focus:border-acc';
const LEVELS = ['1', '2', '3', '4', '5', '6', '7', '8'];

function roleOf(user) {
  return String(user?.role || '').toLowerCase();
}

function parseLedgerPayload(data) {
  if (Array.isArray(data)) {
    const total = data.reduce((s, r) => s + (Number(r.credits) || 0), 0);
    return { rows: data, total: Math.round(total * 100) / 100 };
  }
  const rows = Array.isArray(data?.credits) ? data.credits : (Array.isArray(data?.rows) ? data.rows : []);
  const total = data?.total !== undefined
    ? Number(data.total)
    : rows.reduce((s, r) => s + (Number(r.credits) || 0), 0);
  return { rows, total };
}

/**
 * NcrfPage — NCRF credit/unit ledger (GET/POST /ncrf/credits, transfer, seal).
 * One route, three screens: AdminView (full ledger + filters + accumulate +
 * transfer + seal), TeacherView (own batches/seats + scoped ledger + accumulate),
 * StudentView (own balance + history).
 */
export default function NcrfPage({ embedded = false } = {}) {
  const user = useAuthStore((s) => s.user);
  const role = roleOf(user);
  const isStudent = role === 'student';
  const isTeacher = role === 'teacher';
  const isAdmin = role === 'admin' || role === 'sub_admin';
  const canAccumulate = isAdmin || isTeacher;

  const [studentId, setStudentId] = useState('');
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [levelFilter, setLevelFilter] = useState('');
  const [showTransferredOnly, setShowTransferredOnly] = useState(false);
  const [search, setSearch] = useState('');

  const [acc, setAcc] = useState({ student_id: '', credits: '', level: '', source: '' });
  const [tr, setTr] = useState({ id: '', to: '' });
  const [seal, setSeal] = useState(null);
  const [sealOpen, setSealOpen] = useState(false);
  const [sealForm, setSealForm] = useState({ issuer_name: '', seal_url: '' });
  const [busy, setBusy] = useState(false);

  const [batches, setBatches] = useState([]);
  const [batchesLoading, setBatchesLoading] = useState(false);
  const [batchesError, setBatchesError] = useState('');

  const fetchLedger = async (sid) => {
    setLoading(true);
    setLoadError('');
    try {
      const params = sid ? { student_id: sid } : {};
      const { data } = await api.get('/ncrf/credits', { params });
      const parsed = parseLedgerPayload(data);
      setRows(parsed.rows);
      setTotal(parsed.total);
    } catch (err) {
      const msg = err.response?.data?.error || 'Could not load credits';
      setLoadError(msg);
      setRows([]);
      if (err.response?.status === 403) toast.error('You can only view credits in your scope');
      else toast.error(msg);
    } finally {
      setLoading(false);
    }
  };

  const fetchSeal = async () => {
    try {
      const { data } = await api.get('/ncrf/seal');
      setSeal(data);
      setSealForm({ issuer_name: data?.issuer_name || '', seal_url: data?.seal_url || '' });
    } catch {
      setSeal(null);
    }
  };

  const fetchTeacherBatches = async () => {
    if (!user?.id) return;
    setBatchesLoading(true);
    setBatchesError('');
    try {
      const { data } = await api.get(`/batches/teacher/${user.id}/batches`);
      setBatches(Array.isArray(data) ? data : data?.batches || data?.rows || []);
    } catch (err) {
      setBatchesError(err.response?.data?.error || 'Could not load your batches');
      setBatches([]);
    } finally {
      setBatchesLoading(false);
    }
  };

  // Students auto-load their own ledger (server scopes to self); staff load on demand.
  useEffect(() => {
    if (isStudent) {
      fetchLedger('');
    } else {
      setLoading(false);
    }
    fetchSeal();
    if (isTeacher) fetchTeacherBatches();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const filtered = useMemo(() => rows.filter((r) => {
    if (levelFilter && String(r.level || '') !== levelFilter) return false;
    if (showTransferredOnly && !r.transferred_to) return false;
    if (search) {
      const q = search.toLowerCase();
      const hay = `${r.id} ${r.credits} ${r.level || ''} ${r.source || ''} ${r.transferred_to || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }), [rows, levelFilter, showTransferredOnly, search]);

  const accumulate = async (e) => {
    e.preventDefault();
    if (!acc.student_id || !acc.credits) return toast.error('Enter student ID and credits');
    setBusy(true);
    try {
      const payload = { student_id: Number(acc.student_id), credits: Number(acc.credits) };
      if (acc.level) payload.level = acc.level;
      if (acc.source.trim()) payload.source = acc.source.trim();
      await api.post('/ncrf/credits', payload);
      toast.success('Credits added');
      setAcc({ student_id: '', credits: '', level: '', source: '' });
      fetchLedger(isStudent ? '' : studentId);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not add credits');
    } finally {
      setBusy(false);
    }
  };

  const transfer = async (e) => {
    e.preventDefault();
    if (!tr.id || !tr.to) return toast.error('Enter credit ID and destination');
    setBusy(true);
    try {
      await api.post(`/ncrf/credits/${tr.id}/transfer`, { transferred_to: String(tr.to).trim() });
      toast.success('Credits transferred');
      setTr({ id: '', to: '' });
      fetchLedger(isStudent ? '' : studentId);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not transfer credits');
    } finally {
      setBusy(false);
    }
  };

  const saveSeal = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const { data } = await api.put('/ncrf/seal', sealForm);
      setSeal(data);
      setSealOpen(false);
      toast.success('Seal updated');
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not update seal');
    } finally {
      setBusy(false);
    }
  };

  return (
    <PageShell embedded={embedded}>
      <div className="max-w-7xl mx-auto space-y-6">
        <div className="pb-4 border-b border-hair">
          <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">{STRINGS.kicker}</p>
          <h1 className="text-page-title font-bold tracking-tight text-ink font-display">{STRINGS.title}</h1>
          <p className="text-body-sm text-ink-3 mt-1">
            {isStudent && 'Your credit balance and history.'}
            {isTeacher && 'Your batches, scoped student ledgers, and credit accumulation.'}
            {isAdmin && STRINGS.sub}
          </p>
        </div>
        {isTeacher && (
          <Card className="p-5">
            <h2 className="font-semibold text-ink mb-1">My classes and seats</h2>
            <p className="text-body-sm text-ink-3 mb-3">Batches you teach, with enrolment where reported.</p>
            {batchesLoading ? <LoadingSpinner message="Loading your batches…" /> : batchesError ? (
              <p className="text-sm text-bad font-mono">{batchesError}</p>
            ) : batches.length === 0 ? (
              <EmptyState title="No batches assigned" helper="Batches assigned to you will appear here." />
            ) : (
              <ul className="grid gap-2 sm:grid-cols-2">
                {batches.map((b) => (
                  <li key={b.id || b.batch_id} className="rounded-card border border-hair bg-canvas px-3 py-2 text-sm">
                    <p className="font-medium text-ink truncate">{b.name || b.batch_name || `Batch #${b.batch_id || b.id}`}</p>
                    <p className="text-xs text-ink-3 font-mono mt-0.5">
                      {b.student_count !== undefined ? `${b.student_count} seats filled` : 'Seats as enrolled'}
                      {b.total_classes ? ` · ${b.total_classes} classes` : ''}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        )}
        <div className="grid gap-6 lg:grid-cols-3">
          <Card className="lg:col-span-2 p-5">
            {!isStudent && (
              <div className="flex flex-wrap items-end gap-2 mb-4">
                <label className="text-sm text-ink-3">{STRINGS.studentId}
                  <input className={inputCls} value={studentId} onChange={(e) => setStudentId(e.target.value)} placeholder="e.g. 42" />
                </label>
                <Button size="md" variant="secondary" onClick={() => fetchLedger(studentId)}>{STRINGS.load}</Button>
                <span className="ml-auto font-mono text-sm text-ink">{STRINGS.total}: <b>{total}</b></span>
              </div>
            )}
            {isStudent && (
              <div className="flex items-center justify-between gap-2 mb-4">
                <p className="text-sm text-ink-3">Your balance</p>
                <span className="font-mono text-lg text-ink"><b>{total}</b> credits</span>
              </div>
            )}
            <div className="flex flex-wrap items-end gap-2 mb-4">
              <label className="text-sm text-ink-3">Level
                <select className={inputCls} value={levelFilter} onChange={(e) => setLevelFilter(e.target.value)}>
                  <option value="">All levels</option>
                  {LEVELS.map((l) => <option key={l} value={l}>Level {l}</option>)}
                </select>
              </label>
              <label className="text-sm text-ink-3">Search
                <input className={inputCls} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="ID, source…" />
              </label>
              <label className="text-sm text-ink-3 inline-flex items-center gap-2 pb-2">
                <input type="checkbox" checked={showTransferredOnly} onChange={(e) => setShowTransferredOnly(e.target.checked)} />
                Transferred only
              </label>
            </div>
            {loading ? <LoadingSpinner message="Loading ledger…" /> : loadError ? (
              <EmptyState title="Could not load ledger" helper={loadError} />
            ) : filtered.length === 0 ? (
              <EmptyState
                title={STRINGS.empty}
                helper={rows.length === 0 ? STRINGS.emptyHelper : 'No entries match these filters.'}
              />
            ) : (
              <ul className="divide-y divide-hair text-sm">
                {filtered.map((r) => (
                  <li key={r.id} className="py-2 flex items-center justify-between gap-3 flex-wrap">
                    <span className="font-mono text-ink">#{r.id} · {r.credits} cr{r.level ? ` · L${r.level}` : ''}</span>
                    <span className="flex items-center gap-2">
                      {r.source && <Badge variant="neutral" size="sm">{r.source}</Badge>}
                      {r.transferred_to
                        ? <Badge variant="warn" size="sm">→ {r.transferred_to}</Badge>
                        : <span className="text-xs text-ink-3">{r.at ? new Date(r.at).toLocaleDateString('en-IN') : (r.created_at || '')}</span>}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          <div className="space-y-6">
            {canAccumulate && (
              <Card className="p-5">
                <h2 className="font-semibold text-ink mb-3">{STRINGS.acc}</h2>
                <form onSubmit={accumulate} className="space-y-2">
                  <input className={inputCls} placeholder={STRINGS.studentId} aria-label={STRINGS.studentId} value={acc.student_id} onChange={(e) => setAcc({ ...acc, student_id: e.target.value })} />
                  <input className={inputCls} placeholder={STRINGS.credits} aria-label={STRINGS.credits} type="number" step="0.01" min="0" value={acc.credits} onChange={(e) => setAcc({ ...acc, credits: e.target.value })} />
                  <select className={inputCls} aria-label="Level" value={acc.level} onChange={(e) => setAcc({ ...acc, level: e.target.value })}>
                    <option value="">Level (optional)</option>
                    {LEVELS.map((l) => <option key={l} value={l}>Level {l}</option>)}
                  </select>
                  <input className={inputCls} placeholder="Source (optional)" aria-label="Source" value={acc.source} onChange={(e) => setAcc({ ...acc, source: e.target.value })} />
                  <Button size="md" type="submit" disabled={busy} loading={busy}>{STRINGS.add}</Button>
                </form>
              </Card>
            )}
            {isAdmin && (
              <Card className="p-5">
                <h2 className="font-semibold text-ink mb-3">{STRINGS.transfer}</h2>
                <form onSubmit={transfer} className="space-y-2">
                  <input className={inputCls} placeholder={STRINGS.creditId} aria-label={STRINGS.creditId} value={tr.id} onChange={(e) => setTr({ ...tr, id: e.target.value })} />
                  <input className={inputCls} placeholder={STRINGS.transferTo} aria-label={STRINGS.transferTo} value={tr.to} onChange={(e) => setTr({ ...tr, to: e.target.value })} />
                  <Button size="md" variant="secondary" type="submit" disabled={busy} loading={busy}>{STRINGS.move}</Button>
                </form>
              </Card>
            )}
            {!isStudent && (
              <Card className="p-5">
                <div className="flex items-center justify-between mb-2">
                  <h2 className="font-semibold text-ink">{STRINGS.seal}</h2>
                  {isAdmin && <Button size="xs" variant="secondary" onClick={() => setSealOpen(true)}>{STRINGS.editSeal}</Button>}
                </div>
                <p className="text-sm text-ink">{seal?.issuer_name || '—'}</p>
                <p className="text-xs text-ink-3 font-mono truncate mt-1">{seal?.seal_url || 'No seal configured'}</p>
              </Card>
            )}
          </div>
        </div>
      </div>
      <Modal open={sealOpen} onClose={() => setSealOpen(false)} title={STRINGS.seal}>
        <form onSubmit={saveSeal} className="space-y-3">
          <label className="block text-sm text-ink-3">{STRINGS.issuer}
            <input className={inputCls} value={sealForm.issuer_name} onChange={(e) => setSealForm({ ...sealForm, issuer_name: e.target.value })} />
          </label>
          <label className="block text-sm text-ink-3">Seal URL
            <input className={inputCls} value={sealForm.seal_url} onChange={(e) => setSealForm({ ...sealForm, seal_url: e.target.value })} />
          </label>
          <Button size="md" type="submit" disabled={busy} loading={busy}>{STRINGS.save}</Button>
        </form>
      </Modal>
    </PageShell>
  );
}
