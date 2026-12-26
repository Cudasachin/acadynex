import { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import Button from '../components/Button';
import Input from '../components/Input';
import Badge from '../components/Badge';
import EmptyState from '../components/EmptyState';
import LoadingSpinner from '../components/LoadingSpinner';
import DataGrid from '../components/data/DataGrid';
import Select from '../components/ui/Select';
import { useAuthStore } from '../stores/authStore';

/**
 * VisaTrackingPage — VISA slice (flag: visa.tracking), route /dashboard/visa.
 * One route, three role views (admin / teacher / student). API is inline
 * fetch (this slice must not touch services/api.js).
 */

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

const STATUS_VARIANT = { open: 'warn', in_progress: 'info', submitted: 'accent', approved: 'ok', rejected: 'bad', cancelled: 'neutral' };
const CASE_STATUSES = ['open', 'in_progress', 'submitted', 'approved', 'rejected', 'cancelled'];
const ADMIN_ROLES = ['admin', 'sub_admin'];
const STAFF_ROLES = ['admin', 'sub_admin', 'teacher', 'channel_partner'];

const fmtDate = (v) => (v ? new Date(v).toLocaleDateString('en-IN') : '—');

function roleOf(user) {
  return String(user?.role || '').toLowerCase();
}

/** Activity timeline derived from real case rows (backend has no notes table). */
function buildActivity(c) {
  const items = [];
  (c.milestones || []).forEach((m) => {
    if (m.completed_at) items.push({ at: m.completed_at, text: `Milestone #${m.id} "${m.title}" completed` });
  });
  (c.documents || []).forEach((d) => {
    if (d.status === 'verified' && d.verified_at) items.push({ at: d.verified_at, text: `Document #${d.id} verified` });
    else if (d.status === 'rejected') items.push({ at: d.verified_at || null, text: `Document #${d.id} rejected — needs resubmission` });
  });
  return items.sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0));
}

function ProgressBar({ progress }) {
  const pct = progress?.pct ?? 0;
  return (
    <div className="mt-3">
      <div className="flex items-center justify-between text-fine text-ink-3">
        <span>{progress?.done ?? 0} of {progress?.total ?? 0} milestones</span>
        <span>{pct}%</span>
      </div>
      <div className="mt-1 h-2 rounded-full bg-tile" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
        <div className="h-2 rounded-full bg-acc transition-all" style={{ width: `${pct}%` }} />
      </div>
    </div>
  );
}

export default function VisaTrackingPage() {
  const user = useAuthStore((s) => s.user);
  const role = roleOf(user);
  const isAdmin = ADMIN_ROLES.includes(role);
  const isStaff = STAFF_ROLES.includes(role);

  const [flagOff, setFlagOff] = useState(false);
  const [booting, setBooting] = useState(true);
  const [cases, setCases] = useState([]);
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState('');
  const [selected, setSelected] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [filters, setFilters] = useState({ status: '', student_id: '', counselor_id: '', mine: false });
  const [showCreate, setShowCreate] = useState(false);
  const [createForm, setCreateForm] = useState({ student_id: '', country: '', visa_type: '', counselor_id: '' });
  const [msForm, setMsForm] = useState({ title: '', due_at: '' });
  const [docForm, setDocForm] = useState({ file_path: '', milestone_id: '' });
  const [statusDraft, setStatusDraft] = useState('');

  const loadDetail = useCallback(async (id) => {
    setDetailLoading(true);
    setDetailError('');
    try {
      const data = await api(`/visa/cases/${id}`);
      setSelected(data);
      setStatusDraft(data.status || '');
    } catch (err) {
      if (err && err.code === 'FLAG_DISABLED') { setFlagOff(true); return; }
      setDetailError(err.message || 'Could not load the case');
    } finally { setDetailLoading(false); }
  }, []);

  const loadCases = useCallback(async (f) => {
    const q = f || {};
    setLoading(true);
    setListError('');
    try {
      const params = new URLSearchParams();
      if (q.status) params.set('status', q.status);
      if (q.student_id) params.set('student_id', q.student_id);
      if (q.counselor_id) params.set('counselor_id', q.counselor_id);
      if (q.mine) params.set('mine', 'true');
      const qs = params.toString() ? `?${params.toString()}` : '';
      const data = await api(`/visa/cases${qs}`);
      setCases(Array.isArray(data) ? data : []);
    } catch (err) {
      if (err && err.code === 'FLAG_DISABLED') { setFlagOff(true); return; }
      setListError(err.message || 'Could not load visa cases');
    } finally { setLoading(false); }
  }, []);

  const onApiError = useCallback((err, fallback) => {
    if (err && err.code === 'FLAG_DISABLED') { setFlagOff(true); return; }
    toast.error((err && err.message) || fallback);
  }, []);

  useEffect(() => {
    (async () => {
      setBooting(true);
      const r = roleOf(user);
      const staffOnly = STAFF_ROLES.includes(r) && !ADMIN_ROLES.includes(r);
      const initial = { status: '', student_id: '', counselor_id: '', mine: staffOnly };
      setFilters(initial);
      await loadCases(initial);
      setBooting(false);
    })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // StudentView: auto-open the student's own case for a progress-first view.
  useEffect(() => {
    if (!isStaff && !loading && cases.length > 0 && !selected && !detailLoading) {
      loadDetail(cases[0].id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cases, loading]);

  const createCase = async (e) => {
    e.preventDefault();
    if (!createForm.student_id.trim()) { toast.error('Student id is required'); return; }
    try {
      const c = await api('/visa/cases', {
        method: 'POST',
        body: {
          student_id: Number(createForm.student_id),
          country: createForm.country || undefined,
          visa_type: createForm.visa_type || undefined,
          counselor_id: createForm.counselor_id ? Number(createForm.counselor_id) : undefined,
        },
      });
      toast.success(`Case #${c.id} opened`);
      setCreateForm({ student_id: '', country: '', visa_type: '', counselor_id: '' });
      setShowCreate(false);
      loadCases(filters);
    } catch (err) { onApiError(err, 'Could not open the case'); }
  };

  const updateStatus = async (e) => {
    e.preventDefault();
    if (!selected || !statusDraft || statusDraft === selected.status) return;
    try {
      const u = await api(`/visa/cases/${selected.id}`, { method: 'PATCH', body: { status: statusDraft } });
      toast.success(`Case #${u.id} moved to ${u.status}`);
      loadDetail(selected.id);
      loadCases(filters);
    } catch (err) { onApiError(err, 'Could not update the status'); }
  };

  const addMilestone = async (e) => {
    e.preventDefault();
    if (!selected || !msForm.title.trim()) { toast.error('Milestone title is required'); return; }
    try {
      await api(`/visa/cases/${selected.id}/milestones`, { method: 'POST', body: { title: msForm.title, due_at: msForm.due_at || undefined } });
      toast.success('Milestone added');
      setMsForm({ title: '', due_at: '' });
      loadDetail(selected.id);
    } catch (err) { onApiError(err, 'Could not add the milestone'); }
  };

  const advance = async (m, completed) => {
    try {
      const r = await api(`/visa/cases/${selected.id}/milestones/${m.id}`, { method: 'PATCH', body: { completed } });
      toast.success(completed ? `Done — ${r.progress.pct}% complete` : 'Milestone reopened');
      loadDetail(selected.id);
    } catch (err) { onApiError(err, 'Could not move that milestone'); }
  };

  const submitDoc = async (e) => {
    e.preventDefault();
    if (!selected || !docForm.file_path.trim()) { toast.error('File path is required'); return; }
    try {
      await api(`/visa/cases/${selected.id}/documents`, {
        method: 'POST',
        body: { file_path: docForm.file_path, milestone_id: docForm.milestone_id ? Number(docForm.milestone_id) : undefined },
      });
      toast.success('Document submitted');
      setDocForm({ file_path: '', milestone_id: '' });
      loadDetail(selected.id);
    } catch (err) { onApiError(err, 'Could not submit the document'); }
  };

  const verifyDoc = async (d, action) => {
    try {
      await api(`/visa/cases/${selected.id}/documents/${d.id}`, { method: 'PATCH', body: { action } });
      toast.success(action === 'pending' ? 'Document resubmitted' : `Document ${action}`);
      loadDetail(selected.id);
    } catch (err) { onApiError(err, `Could not ${action} the document`); }
  };

  const caseColumns = useMemo(() => [
    {
      key: 'student_name', header: isStaff ? 'Case' : 'My case',
      render: (c) => (
        <div className="min-w-0">
          <p className="truncate font-medium text-ink">#{c.id} · {c.student_name || `Student #${c.student_id}`}</p>
          <p className="truncate text-fine text-ink-3">{c.country || '—'} · {c.visa_type || '—'}</p>
        </div>
      ),
    },
    {
      key: 'status', header: 'Status',
      render: (c) => <Badge variant={STATUS_VARIANT[c.status] || 'neutral'} size="sm">{c.status}</Badge>,
    },
    {
      key: 'actions', header: '',
      render: (c) => <Button size="xs" variant="secondary" onClick={() => loadDetail(c.id)}>Open</Button>,
    },
  ], [loadDetail, isStaff]);

  if (booting) {
    return (
      <DashboardLayout>
        <div className="flex min-h-[40vh] items-center justify-center"><LoadingSpinner /></div>
      </DashboardLayout>
    );
  }

  if (flagOff) {
    return (
      <DashboardLayout>
        <div className="mx-auto max-w-2xl px-4 py-10">
          <Card><EmptyState title="Visa tracking is off" helper="This institute has not enabled visa tracking yet (flag visa.tracking)." /></Card>
        </div>
      </DashboardLayout>
    );
  }

  const applyFilters = (e) => { e.preventDefault(); loadCases(filters); };
  const clearFilters = () => { const f = { status: '', student_id: '', counselor_id: '', mine: false }; setFilters(f); loadCases(f); };
  const activity = selected ? buildActivity(selected) : [];

  const subtitle = isAdmin
    ? 'All cases with filters, status transitions, milestones and document verification.'
    : isStaff
      ? 'Your counselled students’ cases, milestones and document verification.'
      : 'Your visa case progress, milestones and documents.';

  return (
    <DashboardLayout>
      <div className="mx-auto max-w-6xl space-y-4 px-4 py-6">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div>
            <h1 className="text-h2 font-bold tracking-tight text-ink">Visa tracking</h1>
            <p className="mt-1 text-body-sm text-ink-3">{subtitle}</p>
          </div>
          {isAdmin && (
            <Button size="sm" onClick={() => setShowCreate((v) => !v)}>{showCreate ? 'Close' : 'Open case'}</Button>
          )}
        </div>

        {isAdmin && showCreate && (
          <Card>
            <h2 className="text-h3 text-ink">Open a case</h2>
            <form onSubmit={createCase} className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-4">
              <Input label="Student id" type="number" value={createForm.student_id} onChange={(e) => setCreateForm({ ...createForm, student_id: e.target.value })} required />
              <Input label="Country" value={createForm.country} onChange={(e) => setCreateForm({ ...createForm, country: e.target.value })} />
              <Input label="Visa type" value={createForm.visa_type} onChange={(e) => setCreateForm({ ...createForm, visa_type: e.target.value })} />
              <Input label="Counselor id" type="number" value={createForm.counselor_id} onChange={(e) => setCreateForm({ ...createForm, counselor_id: e.target.value })} />
              <div className="sm:col-span-4"><Button size="sm" type="submit">Create case</Button></div>
            </form>
          </Card>
        )}

        {isStaff && (
          <Card>
            <form onSubmit={applyFilters} className="grid grid-cols-1 gap-3 sm:grid-cols-5">
              <Select label="Status" value={filters.status} onChange={(e) => setFilters({ ...filters, status: e.target.value })}>
                <option value="">All statuses</option>
                {CASE_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
              </Select>
              <Input label="Student id" type="number" value={filters.student_id} onChange={(e) => setFilters({ ...filters, student_id: e.target.value })} />
              {isAdmin && (
                <Input label="Counselor id" type="number" value={filters.counselor_id} onChange={(e) => setFilters({ ...filters, counselor_id: e.target.value })} />
              )}
              <label className="flex items-end gap-2 pb-2 text-body-sm text-ink">
                <input type="checkbox" checked={!!filters.mine} onChange={(e) => setFilters({ ...filters, mine: e.target.checked })} />
                Only mine
              </label>
              <div className="flex items-end gap-2">
                <Button size="sm" type="submit">Apply</Button>
                <Button size="sm" variant="secondary" type="button" onClick={clearFilters}>Clear</Button>
              </div>
            </form>
          </Card>
        )}

        <Card>
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-h3 text-ink">{isStaff ? 'Cases' : 'My cases'}</h2>
            <Button size="sm" variant="secondary" onClick={() => loadCases(filters)}>Refresh</Button>
          </div>
          {listError && (
            <div className="mt-3 flex items-center justify-between gap-2 rounded-lg bg-tile px-3 py-2">
              <p className="text-body-sm text-ink">{listError}</p>
              <Button size="xs" variant="secondary" onClick={() => loadCases(filters)}>Retry</Button>
            </div>
          )}
          <div className="mt-3">
            <DataGrid ariaLabel="Visa cases" columns={caseColumns} rows={cases} rowKey="id" loading={loading}
              empty={<EmptyState title={isStaff ? 'No cases' : 'No visa case yet'} helper={isStaff ? 'Staff open a visa case per student.' : 'Your counselor will open a visa case for you.'} />} />
          </div>
        </Card>

        {detailLoading && <Card><p className="text-body-sm text-ink-3">Loading case…</p></Card>}
        {detailError && !detailLoading && (
          <Card>
            <div className="flex items-center justify-between gap-2">
              <p className="text-body-sm text-ink">{detailError}</p>
              {selected && <Button size="xs" variant="secondary" onClick={() => loadDetail(selected.id)}>Retry</Button>}
            </div>
          </Card>
        )}

        {selected && !detailLoading && !detailError && (
          <>
            <Card>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-h3 text-ink">Case #{selected.id}</h2>
                <Badge variant={STATUS_VARIANT[selected.status] || 'neutral'} size="sm">{selected.status}</Badge>
                <span className="text-body-sm text-ink-3">{selected.country || '—'} · {selected.visa_type || '—'}</span>
                {selected.counselor_name && <span className="text-fine text-ink-3">Counselor: {selected.counselor_name}</span>}
              </div>
              <ProgressBar progress={selected.progress} />
              {isStaff && (
                <form onSubmit={updateStatus} className="mt-3 flex flex-wrap items-end gap-3">
                  <Select label="Status transition" value={statusDraft} onChange={(e) => setStatusDraft(e.target.value)}>
                    {CASE_STATUSES.map((s) => <option key={s} value={s}>{s}</option>)}
                  </Select>
                  <Button size="sm" type="submit" disabled={!statusDraft || statusDraft === selected.status}>Update status</Button>
                </form>
              )}
              <ul className="mt-3 divide-y divide-hair">
                {(selected.milestones || []).map((m) => (
                  <li key={m.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                    <div className="min-w-0">
                      <p className="truncate font-medium text-ink">#{m.id} {m.title}</p>
                      <p className="text-fine text-ink-3">
                        {m.completed_at ? `done ${fmtDate(m.completed_at)}` : (m.due_at ? `due ${fmtDate(m.due_at)}` : 'no due date')}
                        {selected.progress?.next_id === m.id && !m.completed_at ? ' · next up' : ''}
                      </p>
                    </div>
                    {isStaff ? (m.completed_at
                      ? <Button size="xs" variant="secondary" onClick={() => advance(m, false)}>Reopen</Button>
                      : <Button size="xs" onClick={() => advance(m, true)} disabled={selected.progress?.next_id !== m.id}>Complete</Button>) : (
                      <Badge variant={m.completed_at ? 'ok' : 'neutral'} size="sm">{m.completed_at ? 'done' : 'pending'}</Badge>
                    )}
                  </li>
                ))}
                {(selected.milestones || []).length === 0 && (
                  <li className="py-2 text-body-sm text-ink-3">No milestones yet{isStaff ? ' — add the first one below.' : '.'}</li>
                )}
              </ul>
              {isStaff && (
                <form onSubmit={addMilestone} className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
                  <Input label="New milestone" value={msForm.title} onChange={(e) => setMsForm({ ...msForm, title: e.target.value })} />
                  <Input label="Due at" type="datetime-local" value={msForm.due_at} onChange={(e) => setMsForm({ ...msForm, due_at: e.target.value })} />
                  <div className="flex items-end"><Button size="sm" type="submit">Add</Button></div>
                </form>
              )}
            </Card>

            <Card>
              <h2 className="text-h3 text-ink">Documents</h2>
              <form onSubmit={submitDoc} className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
                <Input label="File path" value={docForm.file_path} onChange={(e) => setDocForm({ ...docForm, file_path: e.target.value })} required />
                <Input label="Milestone id (optional)" type="number" value={docForm.milestone_id} onChange={(e) => setDocForm({ ...docForm, milestone_id: e.target.value })} />
                <div className="flex items-end"><Button size="sm" type="submit">Submit</Button></div>
              </form>
              <ul className="mt-3 divide-y divide-hair">
                {(selected.documents || []).map((d) => (
                  <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                    <div className="min-w-0">
                      <p className="truncate font-medium text-ink">#{d.id} {d.file_path}</p>
                      <p className="text-fine text-ink-3">{d.status}{d.milestone_id ? ` · milestone #${d.milestone_id}` : ''}{d.verified_at ? ` · ${fmtDate(d.verified_at)}` : ''}</p>
                    </div>
                    <div className="flex gap-2">
                      {isStaff && d.status === 'pending' && (
                        <>
                          <Button size="xs" onClick={() => verifyDoc(d, 'verified')}>Verify</Button>
                          <Button size="xs" variant="secondary" onClick={() => verifyDoc(d, 'rejected')}>Reject</Button>
                        </>
                      )}
                      {d.status === 'rejected' && <Button size="xs" variant="secondary" onClick={() => verifyDoc(d, 'pending')}>Resubmit</Button>}
                      {!isStaff && d.status !== 'rejected' && (
                        <Badge variant={d.status === 'verified' ? 'ok' : 'neutral'} size="sm">{d.status}</Badge>
                      )}
                    </div>
                  </li>
                ))}
                {(selected.documents || []).length === 0 && (
                  <li className="py-2 text-body-sm text-ink-3">No documents submitted yet.</li>
                )}
              </ul>
            </Card>

            {isAdmin && (
              <Card>
                <h2 className="text-h3 text-ink">Notes and activity</h2>
                {activity.length === 0 && (
                  <p className="mt-2 text-body-sm text-ink-3">No activity recorded on this case yet.</p>
                )}
                <ul className="mt-2 divide-y divide-hair">
                  {activity.map((a, i) => (
                    <li key={i} className="py-2">
                      <p className="text-body-sm text-ink">{a.text}</p>
                      <p className="text-fine text-ink-3">{a.at ? fmtDate(a.at) : 'date unavailable'}</p>
                    </li>
                  ))}
                </ul>
              </Card>
            )}
          </>
        )}
      </div>
    </DashboardLayout>
  );
}
