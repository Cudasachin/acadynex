import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import api from '../services/api';
import DashboardLayout from '../layouts/DashboardLayout';
import Button from '../components/Button';
import Input from '../components/Input';
import Modal from '../components/Modal';
import LoadingSpinner from '../components/LoadingSpinner';
import EmptyState from '../components/EmptyState';
import Badge from '../components/Badge';
import { useAuthStore } from '../stores/authStore';

const STRINGS = {
  title: 'DRM policies', sub: 'Per-course playback limits: device cap, watermark and web block.',
  studentSub: 'Your playback entitlements: device usage against the course cap, and watermark rules.',
  teacherSub: 'Playback verification for your courses: run the same gate the player hits.',
  loading: 'Loading policies…', loadFailed: 'Could not load policies.',
  policiesDenied: 'Policy administration is limited to institute admins. Verification tools below still run as you.',
  add: 'New policy', edit: 'Edit policy', save: 'Save policy', cancel: 'Cancel',
  course: 'Course ID (blank = all courses)', maxDevices: 'Max devices (1–10)',
  watermark: 'Watermark overlay', blockWeb: 'Block web playback',
  saved: 'Policy saved.', saveFailed: 'Could not save the policy.',
  delete: 'Delete', deleted: 'Policy deleted.', deleteFailed: 'Could not delete the policy.',
  deleteConfirm: 'Delete this policy? Playback falls back to defaults.',
  empty: 'No policies yet', emptyHelper: 'Create the first policy, or leave empty for defaults (2 devices).',
  allCourses: 'All courses', devices: 'devices',
  tester: 'Playback check tester', testerSub: 'Runs POST /drm/check as you; the user comes from your session.',
  courseId: 'Course ID', webClient: 'Web client', run: 'Run check', checkFailed: 'Check failed.',
  allowed: 'Allowed', denied: 'Denied',
  signTitle: 'Signed-URL tester', signSub: 'Runs POST /drm/sign. Only paths you may read are signed.',
  signPath: 'Storage path', signPathPlaceholder: 'e.g. /class-recordings/abc.mp4',
  signTtl: 'Expiry (seconds, blank = default)', signRun: 'Sign URL', signFailed: 'Could not sign URL.',
  signNote: 'Policies attach per course, not per file: the gate resolves the course policy, or the institute default when none exists.',
  watermarkOn: 'watermark on', watermarkOff: 'watermark off',
};

function errMsg(err, fallback) {
  return err?.response?.data?.error || fallback;
}

const EMPTY = { course_id: '', max_devices: '2', watermark: true, block_web: false };

export default function DrmPoliciesPage() {
  const role = useAuthStore((s) => s.user?.role);
  const isStaff = role === 'admin' || role === 'sub_admin';

  return (
    <DashboardLayout>
      <div className="mx-auto max-w-4xl space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-hair pb-4">
          <div>
            <h1 className="font-display text-page-title font-bold tracking-tight text-ink">{STRINGS.title}</h1>
            <p className="mt-1 text-body-sm text-ink-3">
              {isStaff ? STRINGS.sub : role === 'teacher' ? STRINGS.teacherSub : STRINGS.studentSub}
            </p>
          </div>
          <Badge variant="neutral" dot>{role === 'teacher' ? 'teacher' : isStaff ? 'admin' : 'student'}</Badge>
        </div>
        {isStaff ? <AdminDrmView /> : <VerifyPanel allowSign={role === 'teacher'} />}
      </div>
    </DashboardLayout>
  );
}

function AdminDrmView() {
  const [policies, setPolicies] = useState([]);
  const [loading, setLoading] = useState(true);
  const [denied, setDenied] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(EMPTY);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(null);

  useEffect(() => {
    let cancelled = false;
    api.get('/drm/policies')
      .then(({ data }) => { if (!cancelled) { setPolicies(data?.policies || []); setDenied(''); } })
      .catch((err) => {
        if (cancelled) return;
        if (err?.response?.status === 403) setDenied(STRINGS.policiesDenied);
        else toast.error(STRINGS.loadFailed);
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  const refresh = async () => {
    try {
      const { data } = await api.get('/drm/policies');
      setPolicies(data?.policies || []);
      setDenied('');
    } catch (err) {
      if (err?.response?.status === 403) setDenied(STRINGS.policiesDenied);
      else toast.error(STRINGS.loadFailed);
    }
  };

  const openCreate = () => { setEditing(null); setForm(EMPTY); setModalOpen(true); };
  const openEdit = (p) => {
    setEditing(p);
    setForm({
      course_id: p.course_id ?? '',
      max_devices: String(p.max_devices ?? 2),
      watermark: p.watermark !== false,
      block_web: p.block_web === true,
    });
    setModalOpen(true);
  };

  const save = async () => {
    setSaving(true);
    try {
      await api.post('/drm/policies', {
        course_id: form.course_id === '' ? null : Number(form.course_id),
        max_devices: Number(form.max_devices),
        watermark: form.watermark,
        block_web: form.block_web,
      });
      toast.success(STRINGS.saved);
      setModalOpen(false);
      refresh();
    } catch (err) {
      toast.error(err?.response?.data?.error || STRINGS.saveFailed);
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!deleting) return;
    try {
      await api.delete(`/drm/policies/${deleting.id}`);
      toast.success(STRINGS.deleted);
      setDeleting(null);
      refresh();
    } catch {
      toast.error(STRINGS.deleteFailed);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex justify-end">
        <Button variant="primary" size="sm" onClick={openCreate}>
          <Plus className="h-4 w-4" aria-hidden="true" /> {STRINGS.add}
        </Button>
      </div>
      {denied && <p className="rounded-card border border-bad/30 bg-bad/10 p-3 text-body-sm text-bad" role="alert">{denied}</p>}

      {loading ? (
          <LoadingSpinner message={STRINGS.loading} />
        ) : policies.length === 0 ? (
          <EmptyState
            title={STRINGS.empty}
            helper={STRINGS.emptyHelper}
            action={<Button variant="primary" size="sm" onClick={openCreate}>{STRINGS.add}</Button>}
          />
        ) : (
          <ul className="divide-y divide-hair rounded-card border border-hair bg-card">
            {policies.map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-3 px-4 py-3">
                <div className="min-w-0">
                  <div className="truncate font-medium text-ink">
                    {p.course_id ? `Course #${p.course_id}` : STRINGS.allCourses}
                  </div>
                  <div className="text-body-sm text-ink-3">
                    {p.max_devices} {STRINGS.devices}
                    {p.watermark !== false ? ' · watermark' : ''}
                    {p.block_web ? ' · web blocked' : ''}
                  </div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button variant="ghost" size="sm" onClick={() => openEdit(p)} aria-label={`${STRINGS.edit}: ${p.id}`}>
                    <Pencil className="h-4 w-4" aria-hidden="true" />
                  </Button>
                  <Button variant="ghost" size="sm" onClick={() => setDeleting(p)} aria-label={`${STRINGS.delete}: ${p.id}`}>
                    <Trash2 className="h-4 w-4 text-bad" aria-hidden="true" />
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}

      <VerifyPanel allowSign />

        <Modal open={modalOpen} onClose={() => setModalOpen(false)} title={editing ? STRINGS.edit : STRINGS.add} size="sm">
          <div className="grid gap-4">
            <Input label={STRINGS.course} type="number" min="1" value={form.course_id} onChange={(e) => setForm({ ...form, course_id: e.target.value })} />
            <Input label={STRINGS.maxDevices} type="number" min="1" max="10" value={form.max_devices} onChange={(e) => setForm({ ...form, max_devices: e.target.value })} />
            <label className="flex items-center gap-2 text-body-sm text-ink-2">
              <input type="checkbox" checked={form.watermark} onChange={(e) => setForm({ ...form, watermark: e.target.checked })} className="h-4 w-4 accent-[var(--acc)]" />
              {STRINGS.watermark}
            </label>
            <label className="flex items-center gap-2 text-body-sm text-ink-2">
              <input type="checkbox" checked={form.block_web} onChange={(e) => setForm({ ...form, block_web: e.target.checked })} className="h-4 w-4 accent-[var(--acc)]" />
              {STRINGS.blockWeb}
            </label>
          </div>
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setModalOpen(false)}>{STRINGS.cancel}</Button>
            <Button variant="primary" loading={saving} onClick={save}>{STRINGS.save}</Button>
          </div>
        </Modal>

        <Modal open={!!deleting} onClose={() => setDeleting(null)} title={STRINGS.delete} size="sm">
          <p className="text-body text-ink-2">{STRINGS.deleteConfirm}</p>
          <div className="mt-5 flex justify-end gap-2">
            <Button variant="secondary" onClick={() => setDeleting(null)}>{STRINGS.cancel}</Button>
            <Button variant="danger" onClick={remove}>{STRINGS.delete}</Button>
          </div>
        </Modal>
    </div>
  );
}

function VerifyPanel({ allowSign }) {
  const [check, setCheck] = useState({ course_id: '', isWeb: true });
  const [result, setResult] = useState(null);
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState('');
  const [sign, setSign] = useState({ path: '', ttl: '' });
  const [signResult, setSignResult] = useState(null);
  const [signing, setSigning] = useState(false);
  const [signError, setSignError] = useState('');

  const runCheck = async (e) => {
    e.preventDefault();
    setChecking(true);
    setCheckError('');
    try {
      const { data } = await api.post('/drm/check', {
        course_id: check.course_id === '' ? null : Number(check.course_id),
        isWeb: check.isWeb,
      });
      setResult(data);
    } catch (err) {
      setResult(err?.response?.data || null);
      setCheckError(errMsg(err, STRINGS.checkFailed));
    } finally {
      setChecking(false);
    }
  };

  const runSign = async (e) => {
    e.preventDefault();
    if (!sign.path.trim()) { toast.error(STRINGS.signPath); return; }
    setSigning(true);
    setSignError('');
    try {
      const body = { path: sign.path.trim() };
      if (sign.ttl !== '') body.ttlSec = Number(sign.ttl);
      const { data } = await api.post('/drm/sign', body);
      setSignResult(data);
    } catch (err) {
      setSignResult(err?.response?.data || null);
      setSignError(errMsg(err, STRINGS.signFailed));
    } finally {
      setSigning(false);
    }
  };

  return (
    <div className="space-y-6">
      <section className="rounded-card border border-hair bg-card p-5">
        <h2 className="text-h5 font-semibold text-ink">{STRINGS.tester}</h2>
        <p className="text-body-sm text-ink-3">{STRINGS.testerSub}</p>
        <form onSubmit={runCheck} className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-end">
          <Input label={STRINGS.courseId} type="number" min="1" value={check.course_id} onChange={(e) => setCheck({ ...check, course_id: e.target.value })} />
          <label className="flex items-center gap-2 text-body-sm text-ink-2">
            <input type="checkbox" checked={check.isWeb} onChange={(e) => setCheck({ ...check, isWeb: e.target.checked })} className="h-4 w-4 accent-[var(--acc)]" />
            {STRINGS.webClient}
          </label>
          <Button type="submit" loading={checking}>{STRINGS.run}</Button>
        </form>
        {checkError && <p className="mt-3 text-body-sm text-bad" role="alert">{checkError}</p>}
        {result && (
          <p className="mt-3 text-body-sm text-ink-2" role="status">
            <Badge variant={result.ok ? 'ok' : 'bad'} dot>{result.ok ? STRINGS.allowed : `${STRINGS.denied}: ${result.reason || ''}`}</Badge>
            {` · ${result.devices ?? 0}/${result.policy?.max_devices ?? 2} ${STRINGS.devices}`}
            {` · ${result.watermark !== false ? STRINGS.watermarkOn : STRINGS.watermarkOff}`}
          </p>
        )}
        <p className="mt-2 text-body-sm text-ink-3">{STRINGS.signNote}</p>
      </section>

      {allowSign && (
        <section className="rounded-card border border-hair bg-card p-5">
          <h2 className="text-h5 font-semibold text-ink">{STRINGS.signTitle}</h2>
          <p className="text-body-sm text-ink-3">{STRINGS.signSub}</p>
          <form onSubmit={runSign} className="mt-3 flex flex-col gap-3 sm:flex-row sm:items-end">
            <div className="flex-1">
              <Input label={STRINGS.signPath} value={sign.path} onChange={(e) => setSign({ ...sign, path: e.target.value })} placeholder={STRINGS.signPathPlaceholder} />
            </div>
            <Input label={STRINGS.signTtl} type="number" min="1" value={sign.ttl} onChange={(e) => setSign({ ...sign, ttl: e.target.value })} />
            <Button type="submit" loading={signing}>{STRINGS.signRun}</Button>
          </form>
          {signError && <p className="mt-3 text-body-sm text-bad" role="alert">{signError}</p>}
          {signResult?.ok && signResult?.url && (
            <p className="mt-3 break-all font-mono text-micro text-ink-2" role="status">{signResult.url}</p>
          )}
        </section>
      )}
    </div>
  );
}
