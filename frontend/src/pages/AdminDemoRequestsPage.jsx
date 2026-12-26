import { useState, useEffect } from 'react';
import toast from 'react-hot-toast';
import { ArrowRight, Plus } from 'lucide-react';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import StatBand from '../components/StatBand';
import Button from '../components/Button';
import Badge from '../components/Badge';
import Modal from '../components/Modal';
import EmptyState from '../components/EmptyState';
import Segmented from '../components/Segmented';
import { SkeletonLine, SkeletonListPage } from '../components/Skeleton';
import Input from '../components/Input';
import Select from '../components/ui/Select';
import Textarea from '../components/ui/Textarea';
import Tooltip from '../components/ui/Tooltip';
import { CheckCircleIcon, CalendarIcon, NoteIcon, DevicePhoneIcon, PinIcon } from '../components/Icon';
import { useAuthStore } from '../stores/authStore';
import api from '../services/api';
import DataGrid from '../components/data/DataGrid';
import { IdentityCell, StatusCell, DateCell } from '../components/data/cells';
import { usePermissions } from '../hooks/usePermissions';
import { useConfirm } from '../hooks/useConfirm';
import { LEAD_SOURCES, leadSourceLabel } from '../utils/attribution';

function fmtDate(d) {
  if (!d) return '—';
  return new Date(d).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true
  }) + ' IST';
}

function exportToCSV(requests, label) {
  // Source is in the export because the question it answers — "which channel
  // produced these" — is the first thing a director asks about a lead list,
  // and it used to be impossible to answer from the export at all.
  const headers = ['Name','Email','Phone','Course','Source','Status','Batch','Demo Date','Notes','Assigned Teacher','Created Date'];
  const rows = requests.map(r => [
    r.full_name || '',
    r.email || '',
    r.phone || '',
    r.language_manual || r.language || '',
    leadSourceLabel(r.source),
    r.status || '',
    r.demo_batch_name || '',
    r.scheduled_at ? new Date(r.scheduled_at).toLocaleString() : '',
    (r.notes || '').replace(/,/g, ';').replace(/\n/g, ' '),
    r.teacher_name || '',
    r.created_at ? new Date(r.created_at).toLocaleString() : '',
  ]);
  const csv = [headers, ...rows].map(row => row.map(v => `"${v}"`).join(',')).join('\n');
  const blob = new Blob([csv], { type: 'text/csv' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  const istDate = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Kolkata' });
  const safeName = label ? `-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}` : '';
  a.download = `demo-requests${safeName}-${istDate}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

function generateDemoPassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  let suffix = '';
  for (let i = 0; i < 5; i += 1) {
    suffix += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return `Edu${suffix}`;
}

// ─── Manual Demo Entry Modal ──────────────────────────────────────────────────
function ManualDemoModal({ teachers, batches, onClose, onDone }) {
  const getToday = () => new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Kolkata' }).slice(0, 10);
  const getTomorrow = () => {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    return tomorrow.toLocaleString('sv-SE', { timeZone: 'Asia/Kolkata' }).slice(0, 16).replace(' ', 'T');
  };

  const [step, setStep] = useState(1);
  const [loading, setLoading] = useState(false);
  const [approvedData, setApprovedData] = useState(null);

  const [form, setForm] = useState({
    fullName: '', email: '', phone: '',
    language: '', current_level: '', preferred_timing: '', message: '',
    // Where this lead came from. A lead entered by staff at the front desk
    // has no campaign — it is a walk-in, and saying so is what makes the
    // funnel report honest about which channels actually work.
    source: 'walk_in',
  });
  const [approveForm, setApproveForm] = useState(() => ({
    password: generateDemoPassword(), teacherId: '',
    batchMode: 'new', batchId: '',
    batchName: '', startDate: getToday(), maxStudents: 5,
  }));
  const [schedForm, setSchedForm] = useState({
    scheduled_at: getTomorrow(), notes: '',
  });

  const f  = (k, v) => setForm(p => ({ ...p, [k]: v }));
  const af = (k, v) => setApproveForm(p => ({ ...p, [k]: v }));
  const sf = (k, v) => setSchedForm(p => ({ ...p, [k]: v }));

  const handleCreate = async (e) => {
    e.preventDefault();
    if (loading) return;
    if (!form.fullName || !form.email || !form.phone || !form.language) {
      toast.error('Name, email, phone and course are required'); return;
    }
    setLoading(true);
    try {
      // A manually-entered lead keeps ONLY its own source. The campaign
      // parameters are deliberately not attached: they describe the referring
      // staff member's browsing, not this lead, and attaching them would
      // corrupt the very attribution this field exists to produce.
      const res = await api.post('/demo-requests/manual', {
        ...form,
        source: form.source,
      });
      const req = res.data.request || res.data;
      setApprovedData(req);
      setApproveForm(p => ({ ...p, batchName: `Demo - ${form.fullName}` }));
      setStep(2);
      toast.success('Demo request created!');
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to create request');
    } finally { setLoading(false); }
  };

  const handleApprove = async (e) => {
    e.preventDefault();
    if (loading) return;
    if (!approveForm.teacherId) { toast.error('Please assign a teacher'); return; }
    if (approveForm.batchMode === 'existing' && !approveForm.batchId) { toast.error('Please select a batch'); return; }
    setLoading(true);
    try {
      const payload = {
        password: approveForm.password,
        teacherId: approveForm.teacherId,
        ...(approveForm.batchMode === 'new'
          ? { createNewBatch: true, batchName: approveForm.batchName, startDate: approveForm.startDate, maxStudents: approveForm.maxStudents }
          : { batchId: approveForm.batchId })
      };
      const res = await api.post(`/demo-requests/${approvedData.id}/approve`, payload);
      setApprovedData(res.data.demoUser || approvedData);
      setStep(3);
      toast.success('Demo account created!');
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to approve');
    } finally { setLoading(false); }
  };

  const handleSchedule = async (e) => {
    e.preventDefault();
    if (loading) return;
    setLoading(true);
    try {
      await api.post(`/demo-requests/${approvedData.id}/schedule-with-batch`, {
        scheduled_at: schedForm.scheduled_at,
        notes: schedForm.notes,
      });
      toast.success('Demo scheduled!');
      onDone();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to schedule');
    } finally { setLoading(false); }
  };



  return (
    <Modal
      open={true}
      onClose={onClose}
      title={step === 1 ? 'Add Manual Demo' : step === 2 ? 'Assign Teacher & Cohort' : 'Schedule Demo Class'}
      subtitle={`Step ${step} of 3`}
      size="md"
    >
      {step === 1 && (
        <form onSubmit={handleCreate} className="space-y-3">
          <Input label="Full Name" required value={form.fullName} onChange={e => f('fullName', e.target.value)} placeholder="Student name" />
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <Input label="Email" type="email" required value={form.email} onChange={e => f('email', e.target.value)} placeholder="student@example.com" />
            <Input label="Phone" type="tel" required value={form.phone} onChange={e => f('phone', e.target.value)} placeholder="+91 98765 43210" />
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <Input label="Course" required value={form.language} onChange={e => f('language', e.target.value)} placeholder="e.g. Data Science, French, Calculus" />
            <Input label="Sub-Course" value={form.current_level} onChange={e => f('current_level', e.target.value)} placeholder="e.g. Module 1, A1, Beginner" />
          </div>
          <Select
            label="How did they find us?"
            required
            hint="Tagged against this lead so the funnel report shows which channels actually convert."
            value={form.source}
            onChange={e => f('source', e.target.value)}
            options={LEAD_SOURCES}
          />
          <div className="flex gap-2.5 pt-2">
            <Button type="submit" size="sm" className="flex-1" loading={loading}>
              Next
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Button>
            <Button type="button" size="sm" variant="secondary" className="flex-1" onClick={onClose}>Cancel</Button>
          </div>
        </form>
      )}

      {step === 2 && (
        <form onSubmit={handleApprove} className="space-y-3">
          <Select
            label="Assign Teacher"
            required
            value={approveForm.teacherId}
            onChange={e => af('teacherId', e.target.value)}
          >
            <option value="">Select teacher…</option>
            {teachers.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
          </Select>
          <div>
            <p className="mb-1.5 text-label-sm font-semibold text-ink-2">Cohort Setup</p>
            <div className="mb-2 flex flex-wrap gap-2">
              {[{ key: 'new', label: 'Create New Demo Batch' }, { key: 'existing', label: 'Use Existing Batch' }].map(m => (
                <button
                  key={m.key}
                  type="button"
                  onClick={() => af('batchMode', m.key)}
                  aria-pressed={approveForm.batchMode === m.key}
                  className={`min-w-36 flex-1 rounded-inner border py-1.5 text-body-sm font-semibold transition-colors duration-150 cursor-pointer active:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 ${
                    approveForm.batchMode === m.key
                      ? 'border-acc bg-acc-tint text-acc-ink'
                      : 'border-hairS text-ink-2 hover:bg-inset'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
            {approveForm.batchMode === 'existing' ? (
              <Select
                required
                aria-label="Existing demo batch"
                value={approveForm.batchId}
                onChange={e => af('batchId', e.target.value)}
              >
                <option value="">Choose a batch…</option>
                {batches.filter(b => b.is_demo_batch && b.is_active).map(b => (
                  <option key={b.id} value={b.id}>{b.name} ({b.language} {b.level})</option>
                ))}
              </Select>
            ) : (
              <div className="space-y-2.5">
                <Input aria-label="Demo batch name" value={approveForm.batchName} onChange={e => af('batchName', e.target.value)} placeholder="Batch name" />
                <Input label="Start date" type="date" required value={approveForm.startDate} onChange={e => af('startDate', e.target.value)} />
              </div>
            )}
          </div>
          <div className="flex gap-2.5 pt-2">
            <Button type="submit" size="sm" className="flex-1" loading={loading}>
              Create Demo Account
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Button>
            <Button type="button" size="sm" variant="secondary" className="flex-1" onClick={onClose}>Cancel</Button>
          </div>
        </form>
      )}

      {step === 3 && (
        <form onSubmit={handleSchedule} className="space-y-3">
          {approvedData && (
            <div className="p-3 bg-ok-tint border border-ok-hair rounded-inner text-xs space-y-1">
              <p className="font-bold text-ok-ink flex items-center gap-1.5"><CheckCircleIcon className="w-4 h-4" /> Demo credentials generated</p>
              <p>Email: <strong>{approvedData.email}</strong></p>
              <p>Password: <strong>{approvedData.password || 'demo123'}</strong></p>
            </div>
          )}
          <Input
            label="Demo Date & Time (IST)"
            type="datetime-local"
            required
            value={schedForm.scheduled_at}
            onChange={e => sf('scheduled_at', e.target.value)}
          />
          <div className="flex gap-2.5 pt-2">
            <Button type="submit" size="sm" className="flex-1" loading={loading}>Confirm Schedule</Button>
            <Button type="button" size="sm" variant="secondary" className="flex-1" onClick={onDone}>Close</Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

// ─── Approve Modal ────────────────────────────────────────────────────────────
function ApproveModal({ request, batches, teachers, fetchTeachersForLanguage, onClose, onDone }) {
  const getToday = () => new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Kolkata' }).slice(0, 10);
  const [mode, setMode] = useState('existing');
  const [form, setForm] = useState(() => ({
    password: generateDemoPassword(), batchId: '', teacherId: '',
    batchName: `Demo - ${request.full_name}`,
    startDate: getToday(), maxStudents: 5,
    languageId: request.language_id || '',
    levelId: request.level_id || '',
  }));
  const [approved, setApproved] = useState(null);
  const [loading, setLoading] = useState(false);
  const [modalTeachers, setModalTeachers] = useState(teachers);

  // `fetchTeachersForLanguage` is a prop that the parent re-creates on every
  // render, so listing it would re-run this on every render and loop. Re-filter
  // when the admin changes the language or level selection.
  useEffect(() => {
    const loadFilteredTeachers = async () => {
      const filtered = await fetchTeachersForLanguage(request.language, form.languageId, form.levelId);
      setModalTeachers(filtered);
    };
    loadFilteredTeachers();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.languageId, form.levelId]);

  const handleApprove = async () => {
    // Approving mints an account and, for a new batch, creates the cohort: a
    // double press makes two demo users for one lead.
    if (loading) return;
    if (!form.teacherId) { toast.error('Please assign a teacher'); return; }
    if (mode === 'existing' && !form.batchId) { toast.error('Please select a batch'); return; }
    setLoading(true);
    try {
      const payload = {
        password: form.password,
        teacherId: form.teacherId,
        languageId: form.languageId,
        levelId: form.levelId,
        ...(mode === 'new' 
          ? { createNewBatch: true, batchName: form.batchName, startDate: form.startDate, maxStudents: form.maxStudents }
          : { batchId: form.batchId }
        )
      };
      const res = await api.post(`/demo-requests/${request.id}/approve`, payload);
      setApproved(res.data.demoUser);
      toast.success('Demo account created!');
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to approve');
    } finally { setLoading(false); }
  };

  return (
    <Modal
      open={true}
      onClose={onClose}
      title="Approve Demo Request"
      subtitle={`${request.full_name} • ${request.language}`}
      size="md"
      footer={!approved ? (
        <div className="flex gap-2.5">
          <Button size="sm" className="flex-1" onClick={handleApprove} loading={loading}>
            Confirm Approval
          </Button>
          <Button size="sm" variant="secondary" className="flex-1" onClick={onClose}>Cancel</Button>
        </div>
      ) : (
        <Button size="sm" className="w-full" onClick={() => { onDone(); onClose(); }}>
          Close & Refresh
        </Button>
      )}
    >
      {!approved ? (
        <div className="space-y-3">
          <Select
            label="Assign Teacher"
            required
            value={form.teacherId}
            onChange={e => setForm({ ...form, teacherId: e.target.value, batchId: '' })}
            error={modalTeachers.length === 0 ? 'No teachers assigned to this course' : undefined}
          >
            <option value="">Select teacher…</option>
            {modalTeachers.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
          </Select>
          <div>
            <p className="mb-1.5 text-label-sm font-semibold text-ink-2">Demo Password</p>
            <div className="flex flex-wrap items-center gap-2">
              <div className="min-w-0 flex-1">
                <Input
                  aria-label="Demo password"
                  className="font-mono"
                  value={form.password}
                  onChange={e => setForm({ ...form, password: e.target.value })}
                  placeholder="Auto-generated password"
                />
              </div>
              <Button type="button" size="sm" variant="secondary" className="shrink-0" onClick={() => setForm(f => ({ ...f, password: generateDemoPassword() }))}>
                Regenerate
              </Button>
            </div>
          </div>
          <div>
            <p className="mb-2 text-label-sm font-semibold text-ink-2">Batch</p>
            <div className="mb-2 flex flex-wrap gap-2">
              {[{ key: 'existing', label: 'Use Existing Batch' }, { key: 'new', label: 'Create New Demo Batch' }].map(m => (
                <button
                  key={m.key}
                  type="button"
                  onClick={() => setMode(m.key)}
                  aria-pressed={mode === m.key}
                  className={`min-w-36 flex-1 rounded-inner border py-1.5 text-body-sm font-semibold transition-colors duration-150 cursor-pointer active:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 ${
                    mode === m.key
                      ? 'border-acc bg-acc-tint text-acc-ink'
                      : 'border-hairS text-ink-2 hover:bg-inset'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
            {mode === 'existing' ? (
              <Select
                aria-label="Existing demo batch"
                value={form.batchId}
                onChange={e => setForm({ ...form, batchId: e.target.value })}
              >
                <option value="">{form.teacherId ? 'Choose a batch…' : 'Select a teacher first'}</option>
                {batches.filter(b => b.is_demo_batch && b.is_active).map(b => (
                  <option key={b.id} value={b.id}>{b.name} ({b.student_count || 0}/{b.max_students || 30})</option>
                ))}
              </Select>
            ) : (
              <div className="space-y-2.5">
                <Input aria-label="Demo batch name" value={form.batchName} onChange={e => setForm({ ...form, batchName: e.target.value })} placeholder="Batch name" />
                <Input label="Start date" type="date" required value={form.startDate} onChange={e => setForm({ ...form, startDate: e.target.value })} />
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="p-3 bg-ok-tint border border-ok-hair rounded-inner text-xs text-left space-y-1">
            <p className="font-bold text-ok-ink flex items-center gap-1.5"><CheckCircleIcon className="w-4 h-4" /> Demo Account Created</p>
            <p>Email: <strong>{approved.email}</strong></p>
            <p>Password: <strong className="font-mono">{approved.password || form.password}</strong></p>
          </div>
        </div>
      )}
    </Modal>
  );
}

// ─── Lead History (timeline) ──────────────────────────────────────────────────
const EVENT_LABEL = {
  created: 'Enquiry received',
  approved: 'Demo approved',
  rejected: 'Rejected',
  scheduled: 'Demo scheduled',
  rescheduled: 'Rescheduled',
  attended: 'Demo conducted',
  feedback: 'Feedback submitted',
  converted: 'Enrolled as a student',
  note: 'Note added',
  assigned: 'Lead assigned',
  contacted: 'Contacted',
  cancelled: 'Cancelled',
  deleted: 'Deleted',
};

const EVENT_TONE = {
  converted: 'text-ok',
  rejected: 'text-bad',
  deleted: 'text-bad',
  contacted: 'text-acc',
};

/**
 * The history of one lead.
 *
 * Before this, a lead's entire history was ONE `notes` column that every new
 * note overwrote — so the record of what was actually said to a prospect, and
 * when, simply did not exist. This reads the append-only event timeline.
 */
// ─── Lead Detail (timeline + ownership + notes + schedule + feedback) ─────────
/**
 * The working view for one lead: who it is, what happened (append-only
 * timeline), who owns it and when to chase it, the current note, the demo
 * schedule, and what the prospect said afterwards. Everything writes through
 * real endpoints; every mutation refreshes the timeline and the list behind it.
 */
function LeadDetailModal({ request: initial, teachers, canManage = false, onClose, onChanged, onApprove, onMarkTaken, onEnroll, onReject }) {
  const [req, setReq] = useState(initial);
  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [assignTo, setAssignTo] = useState(initial.assigned_to ? String(initial.assigned_to) : '');
  const [followUpAt, setFollowUpAt] = useState('');
  const [contacted, setContacted] = useState(false);
  const [savingAssign, setSavingAssign] = useState(false);
  const [notes, setNotes] = useState(initial.notes || '');
  const [savingNotes, setSavingNotes] = useState(false);
  const [reschedAt, setReschedAt] = useState('');
  const [savingResched, setSavingResched] = useState(false);

  // The modal is mounted fresh each time it is opened, so the initial state IS
  // the loading state — no synchronous setState inside the effect.
  useEffect(() => {
    let cancelled = false;
    api.get(`/demo-requests/${initial.id}/timeline`)
      .then((res) => {
        if (cancelled) return;
        setEvents(res.data.events || []);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err.response?.data?.error || 'Could not load the history for this lead.');
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [initial.id]);

  const reloadTimeline = async () => {
    try {
      const res = await api.get(`/demo-requests/${req.id}/timeline`);
      setEvents(res.data.events || []);
    } catch { /* the last good timeline stays on screen */ }
  };

  const afterMutation = (updated) => {
    if (updated) setReq(updated);
    reloadTimeline();
    onChanged?.();
  };

  const handleAssign = async () => {
    if (savingAssign) return;
    if (!assignTo && !followUpAt && !contacted) {
      toast.error('Pick an owner, a follow-up time, or mark contacted');
      return;
    }
    setSavingAssign(true);
    try {
      const res = await api.post(`/demo-requests/${req.id}/assign`, {
        assigned_to: assignTo ? Number(assignTo) : null,
        follow_up_at: followUpAt || null,
        contacted,
      });
      toast.success('Lead updated');
      afterMutation(res.data.request);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to update lead');
    } finally { setSavingAssign(false); }
  };

  const handleNotes = async () => {
    if (savingNotes) return;
    setSavingNotes(true);
    try {
      const res = await api.put(`/demo-requests/${req.id}/notes`, { notes });
      toast.success('Notes saved');
      afterMutation(res.data.request);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to save notes');
    } finally { setSavingNotes(false); }
  };

  const handleReschedule = async () => {
    if (savingResched) return;
    if (!reschedAt) { toast.error('Pick a new demo date and time'); return; }
    setSavingResched(true);
    try {
      const res = await api.post(`/demo-requests/${req.id}/reschedule`, { scheduled_at: reschedAt });
      toast.success('Demo rescheduled');
      setReschedAt('');
      afterMutation(res.data.request);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to reschedule');
    } finally { setSavingResched(false); }
  };

  const hasFeedback = req.feedback_rating != null || req.feedback_notes || req.feedback_submitted_at;

  return (
    <Modal
      open
      onClose={onClose}
      title={`${req.full_name}`}
      subtitle={`${req.email} · ${req.language_manual || req.language || 'No course'}`}
      size="lg"
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {canManage && !req.converted_to_user && req.status === 'pending' && (
            <Button size="sm" onClick={() => onApprove?.(req)}>Approve</Button>
          )}
          {canManage && req.status === 'scheduled' && (
            <Button size="sm" onClick={() => onMarkTaken?.(req)}>Conducted</Button>
          )}
          {canManage && req.status === 'demo_taken' && !req.converted_to_user && (
            <Button size="sm" variant="success" onClick={() => onEnroll?.(req)}>Enroll</Button>
          )}
          {canManage && !req.converted_to_user && req.status !== 'rejected' && req.status !== 'cancelled' && (
            <Button size="sm" variant="outline" onClick={() => onReject?.(req)}>Reject</Button>
          )}
          <Button size="sm" variant="secondary" onClick={onClose}>Close</Button>
        </div>
      }
    >
      <div className="space-y-4">
        {/* Summary strip */}
        <div className="flex flex-wrap items-center gap-2 text-micro">
          <span className="px-2 py-0.5 rounded bg-inset border border-hair font-mono uppercase tracking-wider text-ink-3">
            {leadSourceLabel(req.source)}
          </span>
          {req.teacher_name && (
            <span className="px-2 py-0.5 rounded bg-inset border border-hair text-ink-2">Teacher: {req.teacher_name}</span>
          )}
          {req.demo_batch_name && (
            <span className="px-2 py-0.5 rounded bg-inset border border-hair text-ink-2">Batch: {req.demo_batch_name}</span>
          )}
          {req.scheduled_at && (
            <span className="px-2 py-0.5 rounded bg-acc-tint text-acc-ink font-mono">Demo: {fmtDate(req.scheduled_at)}</span>
          )}
          {req.assigned_to_name && (
            <span className="px-2 py-0.5 rounded bg-inset border border-hair text-ink-2">Owner: {req.assigned_to_name}</span>
          )}
          {req.follow_up_at && (
            <span className={`px-2 py-0.5 rounded font-mono ${new Date(req.follow_up_at) < new Date() ? 'bg-bad-tint text-bad-ink' : 'bg-inset border border-hair text-ink-2'}`}>
              Follow up: {fmtDate(req.follow_up_at)}
            </span>
          )}
          {req.converted_to_user && <Badge variant="ok">Enrolled</Badge>}
        </div>

        {/* Timeline */}
        <section aria-label="Lead history">
          <p className="mb-1.5 text-label-sm font-semibold text-ink-2">History</p>
          {loading ? (
            <div className="space-y-4 py-2">
              <SkeletonLine width="w-2/5" height="h-3" />
              <SkeletonLine width="w-3/4" height="h-4" />
              <SkeletonLine width="w-1/2" height="h-3" />
            </div>
          ) : error ? (
            <p className="text-xs text-bad py-4 text-center">{error}</p>
          ) : events.length === 0 ? (
            <EmptyState
              icon={NoteIcon}
              title="No history yet"
              helper="Events appear here as this lead moves through the funnel."
            />
          ) : (
            <ol className="relative space-y-3 pl-5 max-h-56 overflow-y-auto pr-1">
              <span className="absolute left-[7px] top-2 bottom-2 w-px bg-hair" aria-hidden="true" />
              {events.map(ev => (
                <li key={ev.id} className="relative">
                  <span
                    className="absolute -left-5 top-1 w-3 h-3 rounded-full border-2 border-card bg-acc"
                    aria-hidden="true"
                  />
                  <div className="flex items-baseline justify-between gap-2 flex-wrap">
                    <span className={`text-xs font-bold ${EVENT_TONE[ev.event_type] || 'text-ink'}`}>
                      {EVENT_LABEL[ev.event_type] || ev.event_type}
                    </span>
                    <span className="text-micro font-mono text-ink-4">{fmtDate(ev.created_at)}</span>
                  </div>
                  {ev.actor_name && (
                    <p className="text-micro text-ink-3 mt-0.5">by {ev.actor_name}</p>
                  )}
                  {ev.detail?.notes && (
                    <p className="text-micro text-ink-2 mt-1 bg-slab border border-hair rounded-ctrl px-2 py-1.5 whitespace-pre-wrap">
                      {ev.detail.notes}
                    </p>
                  )}
                  {ev.detail?.follow_up_at && (
                    <p className="text-micro text-ink-3 mt-1">Follow-up set for {fmtDate(ev.detail.follow_up_at)}</p>
                  )}
                </li>
              ))}
            </ol>
          )}
        </section>

        {/* Ownership + follow-up */}
        {canManage ? (
          <section aria-label="Assign and follow up" className="rounded-card border border-hair bg-inset/60 p-3 space-y-2.5">
            <p className="text-label-sm font-semibold text-ink-2">Owner & follow-up</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <Select
                label="Assign owner"
                value={assignTo}
                onChange={e => setAssignTo(e.target.value)}
              >
                <option value="">Unassigned</option>
                {teachers.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
              </Select>
              <Input
                label="Next follow-up (IST)"
                type="datetime-local"
                value={followUpAt}
                onChange={e => setFollowUpAt(e.target.value)}
              />
            </div>
            <label className="flex items-center gap-2 text-body-sm text-ink-2 cursor-pointer">
              <input
                type="checkbox"
                checked={contacted}
                onChange={e => setContacted(e.target.checked)}
                className="h-4 w-4 accent-[var(--acc)]"
              />
              Mark as contacted now
            </label>
            <Button size="sm" variant="secondary" onClick={handleAssign} loading={savingAssign}>
              Save owner / follow-up
            </Button>
          </section>
        ) : null}

        {/* Notes */}
        {canManage ? (
          <section aria-label="Lead notes" className="space-y-2">
            <Textarea
              label="Internal notes"
              value={notes}
              onChange={e => setNotes(e.target.value)}
              placeholder="What was said, what was promised, what is next…"
              rows={3}
            />
            <Button size="sm" variant="secondary" onClick={handleNotes} loading={savingNotes}>
              Save notes
            </Button>
          </section>
        ) : req.notes ? (
          <section aria-label="Lead notes">
            <p className="mb-1.5 text-label-sm font-semibold text-ink-2">Notes</p>
            <p className="text-body-sm text-ink-2 bg-slab border border-hair rounded-ctrl px-3 py-2 whitespace-pre-wrap">{req.notes}</p>
          </section>
        ) : null}

        {/* Reschedule */}
        {canManage && ['approved', 'scheduled', 'demo_taken'].includes(req.status) && (
          <section aria-label="Reschedule demo" className="rounded-card border border-hair bg-inset/60 p-3 space-y-2.5">
            <p className="text-label-sm font-semibold text-ink-2">Reschedule demo</p>
            <div className="flex flex-col sm:flex-row gap-2.5">
              <div className="flex-1">
                <Input
                  aria-label="New demo date and time"
                  type="datetime-local"
                  value={reschedAt}
                  onChange={e => setReschedAt(e.target.value)}
                />
              </div>
              <Button size="sm" variant="secondary" onClick={handleReschedule} loading={savingResched} className="shrink-0">
                Reschedule
              </Button>
            </div>
          </section>
        )}

        {/* Prospect feedback */}
        <section aria-label="Demo feedback">
          <p className="mb-1.5 text-label-sm font-semibold text-ink-2">Demo feedback</p>
          {!hasFeedback ? (
            <p className="text-micro text-ink-4">No feedback submitted yet — it appears here after the demo.</p>
          ) : (
            <div className="rounded-card border border-hair bg-card p-3 text-body-sm text-ink-2 space-y-1">
              {req.feedback_rating != null && (
                <p>Rating: <strong className="text-ink font-mono">{req.feedback_rating}/5</strong></p>
              )}
              {req.feedback_ready_to_join != null && (
                <p>Ready to join: <strong className="text-ink">{req.feedback_ready_to_join ? 'Yes' : 'No'}</strong></p>
              )}
              {req.feedback_need_different_teacher != null && (
                <p>Wants a different teacher: <strong className="text-ink">{req.feedback_need_different_teacher ? 'Yes' : 'No'}</strong></p>
              )}
              {req.feedback_notes && (
                <p className="whitespace-pre-wrap">Notes: {req.feedback_notes}</p>
              )}
              {req.feedback_submitted_at && (
                <p className="text-micro text-ink-4 font-mono">Submitted {fmtDate(req.feedback_submitted_at)}</p>
              )}
            </div>
          )}
        </section>
      </div>
    </Modal>
  );
}

// ─── Main Page ────────────────────────────────────────────────────────────────
const FILTERS = [
  { key: 'pending', label: 'Inquiries' },
  { key: 'approved', label: 'Approved' },
  { key: 'scheduled', label: 'Scheduled' },
  { key: 'demo_taken', label: 'Conducted' },
  { key: 'rejected', label: 'Rejected' },
  { key: 'all', label: 'All' },
];

// The full pipeline, including the terminal stages the old 4-column board
// dropped: conversion is a flag on the row (there is no `converted` status),
// and rejected leads are an off-ramp rather than a missing column. Each lead
// is assigned to exactly one column, so the counts add up to the board total.
const KANBAN_COLUMNS = [
  { key: 'pending', title: 'Inquiries', dot: 'bg-ink-4', bar: 'bg-ink-4', rail: 'bg-ink-4' },
  { key: 'approved', title: 'Approved', dot: 'bg-ok', bar: 'bg-ok', rail: 'bg-ok' },
  { key: 'scheduled', title: 'Scheduled Demos', dot: 'bg-info', bar: 'bg-info', rail: 'bg-info' },
  { key: 'demo_taken', title: 'Conducted / Ready', dot: 'bg-lilac', bar: 'bg-lilac', rail: 'bg-lilac' },
  { key: 'converted', title: 'Converted', dot: 'bg-ok', bar: 'bg-ok', rail: 'bg-ok' },
  { key: 'rejected', title: 'Rejected', dot: 'bg-bad', bar: 'bg-bad', rail: 'bg-bad' },
];

function kanbanStageOf(request) {
  if (request.converted_to_user) return 'converted';
  if (request.status === 'rejected' || request.status === 'cancelled') return 'rejected';
  return request.status;
}

/** A pulse bar the height of the text it stands in for, so a skeleton never
 *  changes the height of the row it occupies. */
function Pulse({ className = 'w-full' }) {
  return <div className={`animate-pulse rounded bg-tile ${className}`} aria-hidden="true" />;
}

/**
 * The pipeline before the data.
 *
 * The board and the table are different shapes, and the loading state used to
 * draw neither: a generic list skeleton sat under a StatBand that was showing
 * zeros, so the arrival of data replaced the numbers, the funnel card and the
 * whole working area at once.
 */
function LeadsLoadingArea({ viewMode }) {
  if (viewMode === 'kanban') {
    return (
      <div className="flex items-start gap-4 overflow-x-auto pb-3">
        {KANBAN_COLUMNS.map((col) => (
          <section key={col.key} aria-label={`Loading ${col.title}`} className="w-[286px] shrink-0 rounded-card border border-hair bg-inset/70 sm:w-[300px]">
            <div className="space-y-2 border-b border-hair px-3 pb-2.5 pt-3">
              <div className="flex items-center justify-between gap-2">
                <Pulse className="h-3 w-24" />
                <Pulse className="h-3 w-6" />
              </div>
              <Pulse className="h-1 w-full" />
            </div>
            <div className="space-y-2.5 p-2.5">
              {[0, 1, 2].map((i) => (
                <div key={i} className="space-y-2 rounded-card border border-hair bg-card p-3.5 pl-4">
                  <Pulse className="h-3.5 w-2/3" />
                  <Pulse className="h-4 w-20 rounded-chip" />
                  <Pulse className="h-3 w-1/2" />
                </div>
              ))}
            </div>
          </section>
        ))}
      </div>
    );
  }

  return (
    <div className="space-y-2.5">
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className="flex items-center gap-3 border-t border-hair px-4 py-4 first:border-t-0">
          <Pulse className="h-9 w-9 shrink-0 rounded-full" />
          <div className="min-w-0 flex-1 space-y-2">
            <Pulse className="h-4 w-1/3" />
            <Pulse className="h-3 w-1/4" />
          </div>
          <Pulse className="hidden h-6 w-20 rounded-pill sm:block" />
          <Pulse className="hidden h-4 w-24 lg:block" />
          <Pulse className="h-8 w-28 rounded-pill" />
        </div>
      ))}
    </div>
  );
}

function FunnelLoadingCard() {
  return (
    <Card className="space-y-3 p-4">
      <div className="flex items-baseline justify-between gap-3">
        <div className="min-w-0 space-y-2">
          <Pulse className="h-3.5 w-40" />
          <Pulse className="h-3 w-64" />
        </div>
        <Pulse className="h-6 w-14" />
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        {[0, 1, 2, 3, 4].map((i) => (
          <div key={i} className="space-y-1.5">
            <Pulse className="h-3 w-full" />
            <Pulse className="h-1.5 w-full" />
          </div>
        ))}
      </div>
    </Card>
  );
}

export default function AdminDemoRequestsPage() {
  const confirm = useConfirm();
  const [requests, setRequests] = useState([]);
  const [allRequests, setAllRequests] = useState([]);
  const [batches, setBatches] = useState([]);
  const [teachers, setTeachers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState('pending');
  const [viewMode, setViewMode] = useState('list');
  const [searchQuery, setSearchQuery] = useState('');
  const [courseFilter, setCourseFilter] = useState('');
  const [sourceFilter, setSourceFilter] = useState('');
  const [funnel, setFunnel] = useState(null);
  const [timelineFor, setTimelineFor] = useState(null);
  const [selectedRequest, setSelectedRequest] = useState(null);
  const [showApproveModal, setShowApproveModal] = useState(false);
  const [showManualModal, setShowManualModal] = useState(false);
  const [dueCrm, setDueCrm] = useState([]);
  const [teacherBatches, setTeacherBatches] = useState([]);
  const [teacherLoading, setTeacherLoading] = useState(false);
  const [teacherError, setTeacherError] = useState(null);
  const user = useAuthStore((s) => s.user);
  const role = user?.role;
  const isTeacher = role === 'teacher';
  const { canWrite } = usePermissions();
  // Action buttons are staff-only. usePermissions passes every non-sub-admin
  // role through, so the role check has to be explicit — otherwise a teacher
  // or partner sees buttons whose endpoints answer 403.
  const canManage = (role === 'admin' || role === 'sub_admin') && canWrite('demo_requests');

  const fetchTeachersForLanguage = async (language, languageId = null, levelId = null) => {
    try {
      let url = '/demo-requests/available-teachers';
      const params = new URLSearchParams();
      if (languageId) params.append('language_id', languageId);
      if (levelId) params.append('level_id', levelId);
      if (!languageId && language) params.append('language', language);
      const res = await api.get(`${url}?${params.toString()}`);
      return res.data.teachers || [];
    } catch { return teachers; }
  };

  /**
   * Pure loader — the three requests, no state. Shared by the mount/filter
   * effect (which awaits it behind a cancellation guard) and by `fetchAll`,
   * which every mutation handler calls to refresh.
   *
   * The `?all=true` language list this used to fetch had no consumer
   * (ApproveModal takes `request.language_id` directly), so it was a wasted
   * request — and one that 403s for sub-admins, since `?all=true` is
   * admin-only, silently degrading to an empty array via the .catch.
   */
  const loadAll = async () => {
    const [reqRes, batchRes, teacherRes, funnelRes, dueRes] = await Promise.all([
      api.get('/demo-requests'),
      api.get('/batches'),
      api.get('/demo-requests/available-teachers').catch(() => ({ data: { teachers: [] } })),
      // The funnel is a separate aggregate and it is ADMIN/SUB-ADMIN only, so
      // it is allowed to fail without taking the whole page down.
      api.get('/demo-requests/funnel').catch(() => ({ data: null })),
      // CRM follow-ups are a different permission key and may 403 — the demo
      // overdue list below still works without them.
      api.get('/crm/followups/due').catch(() => ({ data: [] })),
    ]);
    return {
      all: reqRes.data.requests || [],
      batches: batchRes.data.batches || [],
      teachers: teacherRes.data.teachers || [],
      funnel: funnelRes.data || null,
      due: Array.isArray(dueRes.data) ? dueRes.data : [],
    };
  };

  const applyLoaded = (loaded, activeFilter, activeSource) => {
    const { all, batches: bs, teachers: ts, funnel: fn, due } = loaded;
    setAllRequests(all);
    // The source facet is applied on the client, not as a query parameter:
    // the list endpoint is already loaded, and re-fetching on every facet
    // change would be a round trip to filter data we are holding.
    const bySource = activeSource ? all.filter(r => r.source === activeSource) : all;
    setRequests(activeFilter === 'all' ? bySource : bySource.filter(r => r.status === activeFilter));
    setBatches(bs);
    setTeachers(ts);
    setFunnel(fn);
    setDueCrm(due || []);
  };

  // Teachers never touch the institute-wide list — they only see the demo
  // batches they teach, with the demo students in each.
  const loadTeacherView = async () => {
    setTeacherLoading(true);
    setTeacherError(null);
    try {
      const res = await api.get('/demo-requests/teacher-demo-batches');
      setTeacherBatches(res.data.demoBatches || []);
    } catch (err) {
      setTeacherError(err.response?.data?.error || 'Failed to load your demo batches.');
    } finally { setTeacherLoading(false); }
  };

  const fetchAll = async () => {
    if (isTeacher) { await loadTeacherView(); return; }
    setLoading(true);
    try {
      applyLoaded(await loadAll(), filter, sourceFilter);
    } catch { toast.error('Failed to load data'); }
    finally { setLoading(false); }
  };

  useEffect(() => {
    let cancelled = false;
    if (isTeacher) {
      loadTeacherView();
      return () => { cancelled = true; };
    }
    loadAll()
      .then((data) => { if (!cancelled) applyLoaded(data, filter, sourceFilter); })
      .catch(() => { if (!cancelled) toast.error('Failed to load data'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    const onBranchChange = () => {
      loadAll().then((data) => { if (!cancelled) applyLoaded(data, filter, sourceFilter); }).catch(() => {});
    };
    window.addEventListener('branchChanged', onBranchChange);
    return () => {
      cancelled = true;
      window.removeEventListener('branchChanged', onBranchChange);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter, sourceFilter, isTeacher]);

  const handleAction = async (id, action) => {
    if (action === 'reject' && !(await confirm({
      title: 'Reject this demo request?',
      message: 'The lead is marked rejected and drops out of the pending queue.',
      confirmLabel: 'Reject request',
      tone: 'primary',
    }))) return;
    try {
      await api.post(`/demo-requests/${id}/${action}`);
      toast.success('Action completed');
      fetchAll();
    } catch { toast.error('Action failed'); }
  };

  const convertToUser = async (req) => {
    try {
      const userId = req.demo_user_id || 'by-email';
      await api.post(`/admin/users/${userId}/convert-to-student`, { email: req.email });
      await api.post(`/demo-requests/${req.id}/mark-converted`);
      toast.success('User converted to student');
      fetchAll();
    } catch { toast.error('Conversion failed'); }
  };

  const availableCourses = [...new Set(
    allRequests.map(r => (r.language_manual || r.language || '').trim()).filter(Boolean)
  )].sort();

  const matchesCourseAndSearch = (r) => {
    if (courseFilter && (r.language_manual || r.language || '').trim() !== courseFilter) return false;
    if (searchQuery.trim() && !JSON.stringify(r).toLowerCase().includes(searchQuery.toLowerCase())) return false;
    return true;
  };

  const filteredAll = allRequests.filter(matchesCourseAndSearch);

  const displayList = searchQuery.trim()
    ? filteredAll
    : requests.filter(matchesCourseAndSearch);

  const pendingCount = allRequests.filter(r => r.status === 'pending').length;
  const scheduledCount = allRequests.filter(r => r.status === 'scheduled').length;
  const convertedCount = allRequests.filter(r => r.converted_to_user).length;

  // Pipeline health replaces the leads half of the deleted Analytics page:
  // stage counts and conversion come from the funnel aggregate, staleness is
  // computed from the rows themselves.
  // Rendered per data change, so a lazy initializer is enough and keeps the
  // render function pure (react-compiler rule).
  const [nowTs] = useState(() => Date.now());
  const HOUR = 3600 * 1000;
  const pendingLeads = allRequests.filter(r => r.status === 'pending');
  const stale24 = pendingLeads.filter(r => nowTs - new Date(r.created_at).getTime() > 24 * HOUR);
  const stale72 = pendingLeads.filter(r => nowTs - new Date(r.created_at).getTime() > 72 * HOUR);
  const overdueDemoFollowups = allRequests.filter(r => r.follow_up_at && new Date(r.follow_up_at).getTime() < nowTs && !r.converted_to_user);
  const totalOverdueFollowups = overdueDemoFollowups.length + dueCrm.length;

  // "Loading" is only true before the first paint of data, so a background
  // refresh after a mutation does not blank the numbers the user is reading.
  const isLoading = loading && allRequests.length === 0;

  const STAGE_LABEL = Object.fromEntries(FILTERS.map((f) => [f.key, f.label]));

  const leadStatusTone = (status) => ({
    approved: 'ok', scheduled: 'info', demo_taken: 'lilac', rejected: 'warn', pending: 'neutral',
  }[status] || 'neutral');

  const demoColumns = [
    {
      key: 'full_name',
      header: 'Lead',
      sortable: true,
      render: (r) => (
        <IdentityCell
          name={r.full_name}
          secondary={r.email}
          seed={r.id}
          badge={r.source && r.source !== 'website'
            ? <span className="text-micro font-mono uppercase tracking-wider px-1.5 py-0.5 rounded bg-inset text-ink-3">{leadSourceLabel(r.source)}</span>
            : null}
        />
      ),
    },
    {
      key: 'status',
      header: 'Stage',
      width: 130,
      render: (r) => <StatusCell label={STAGE_LABEL[r.status] || r.status} toneName={leadStatusTone(r.status)} />,
    },
    {
      key: 'language',
      header: 'Course',
      width: 170,
      render: (r) => (
        <div className="min-w-0">
          <p className="text-fine text-ink-2 truncate">{r.language || '—'}</p>
          {r.current_level && <p className="text-micro text-ink-4 truncate">{r.current_level}</p>}
        </div>
      ),
    },
    {
      key: 'phone',
      header: 'Phone',
      width: 130,
      hideBelow: '2xl',
      render: (r) => <span className="text-fine font-mono text-ink-2">{r.phone || '—'}</span>,
    },
    {
      key: 'scheduled_at',
      header: 'Scheduled',
      width: 120,
      render: (r) => (r.scheduled_at ? <DateCell value={r.scheduled_at} /> : <span className="text-fine text-ink-4">—</span>),
    },
    {
      key: 'actions',
      header: '',
      align: 'right',
      width: 210,
      render: (r) => (
        <div className="inline-flex items-center justify-end gap-1.5" onClick={(e) => e.stopPropagation()}>
          {r.status === 'pending' && canManage && !r.converted_to_user && (
            <Button size="xs" onClick={() => { setSelectedRequest(r); setShowApproveModal(true); }}>Approve</Button>
          )}
          {r.status === 'scheduled' && canManage && (
            <Button size="xs" onClick={() => handleAction(r.id, 'mark-taken')}>Conducted</Button>
          )}
          {r.status === 'demo_taken' && canManage && !r.converted_to_user && (
            <Button size="xs" variant="success" onClick={() => convertToUser(r)}>Enroll</Button>
          )}
          <Button size="xs" variant="ghost" onClick={() => setTimelineFor(r)}>Details</Button>
        </div>
      ),
    },
  ];
  // ── Teacher view: assigned demos + upcoming schedule ───────────────────────
  // Teachers never see the institute-wide list; this is built only from
  // /demo-requests/teacher-demo-batches, which the backend already scopes.
  const teacherStudents = teacherBatches.flatMap(b =>
    (Array.isArray(b.demo_students) ? b.demo_students : [])
      .filter(Boolean)
      .map(s => ({ ...s, _batchName: b.name }))
  );
  const upcomingDemos = teacherStudents
    .filter(s => s.scheduled_at && new Date(s.scheduled_at).getTime() >= nowTs)
    .sort((a, b) => new Date(a.scheduled_at) - new Date(b.scheduled_at));

  const teacherBody = (
    <>
      <StatBand
        stats={[
          { label: 'My Demo Batches', value: teacherBatches.length },
          { label: 'Assigned Demos', value: teacherStudents.length },
          { label: 'Upcoming', value: upcomingDemos.length },
        ]}
        items={[
          { label: 'My Demo Batches', value: teacherBatches.length },
          { label: 'Assigned Demos', value: teacherStudents.length },
          { label: 'Upcoming', value: upcomingDemos.length },
        ]}
      />
      {teacherLoading ? (
        <SkeletonListPage rows={5} />
      ) : teacherError ? (
        <Card className="p-6 text-center space-y-3">
          <p className="text-body-sm text-bad">{teacherError}</p>
          <Button size="sm" variant="secondary" onClick={loadTeacherView}>Try again</Button>
        </Card>
      ) : teacherBatches.length === 0 ? (
        <Card>
          <EmptyState
            icon={CalendarIcon}
            title="No demo batches assigned"
            helper="Demo batches assigned to you appear here with their students and schedules."
          />
        </Card>
      ) : (
        <>
          <Card className="p-4 space-y-3">
            <div>
              <h3 className="text-fine font-bold uppercase tracking-wider text-ink-2 font-mono">Upcoming demos</h3>
              <p className="text-micro text-ink-3 mt-0.5">Your scheduled trial sessions, soonest first</p>
            </div>
            {upcomingDemos.length === 0 ? (
              <p className="text-micro text-ink-4">Nothing scheduled — new demos appear here once office staff schedule them.</p>
            ) : (
              <ul className="divide-y divide-hair border-t border-b border-hair">
                {upcomingDemos.map(s => (
                  <li key={s.id} className="flex items-center justify-between gap-3 py-2.5">
                    <div className="min-w-0">
                      <p className="text-fine font-semibold text-ink truncate">{s.full_name}</p>
                      <p className="text-micro text-ink-4 truncate">{s._batchName}{s.language ? ` · ${s.language}` : ''}</p>
                    </div>
                    <span className="text-micro font-mono text-acc-ink shrink-0">{fmtDate(s.scheduled_at)}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          {teacherBatches.map(b => (
            <Card key={b.id} className="p-4 space-y-2.5">
              <div className="flex items-baseline justify-between gap-2 flex-wrap">
                <div className="min-w-0">
                  <h3 className="text-fine font-bold text-ink truncate">{b.name}</h3>
                  <p className="text-micro text-ink-4 mt-0.5">
                    {b.course_title || b.language || 'Demo batch'} · {b.student_count ?? 0} students
                  </p>
                </div>
                <Badge variant="info">Demo batch</Badge>
              </div>
              {teacherStudents.filter(s => s._batchName === b.name).length === 0 ? (
                <p className="text-micro text-ink-4">No demo students enrolled yet.</p>
              ) : (
                <ul className="divide-y divide-hair border-t border-b border-hair">
                  {teacherStudents.filter(s => s._batchName === b.name).map(s => (
                    <li key={s.id} className="flex items-center justify-between gap-3 py-2">
                      <div className="min-w-0">
                        <p className="text-body-sm font-semibold text-ink truncate">{s.full_name}</p>
                        <p className="text-micro text-ink-4 truncate">{s.email}{s.phone ? ` · ${s.phone}` : ''}</p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {s.scheduled_at && <span className="text-micro font-mono text-ink-3">{fmtDate(s.scheduled_at)}</span>}
                        <StatusCell label={STAGE_LABEL[s.status] || s.status || '—'} toneName={leadStatusTone(s.status)} />
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          ))}
        </>
      )}
    </>
  );

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Header (§4.7 rhythm) */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div className="min-w-0">
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">Lead Pipeline</p>
            <h1 className="text-page-title font-bold text-ink font-display break-words">Demo Leads & Inquiries</h1>
            <p className="text-body-sm text-ink-3 mt-1">Track prospective students, schedule trial sessions, and convert leads</p>
          </div>
          {!isTeacher && (
          <div className="flex flex-wrap items-center gap-2 sm:justify-end shrink-0">
            <Segmented
              ariaLabel="Switch between list and board view"
              size="sm"
              value={viewMode}
              onChange={setViewMode}
              options={[
                { value: 'list', label: 'List View' },
                { value: 'kanban', label: 'Kanban Board' },
              ]}
            />
            <Button
              size="sm"
              onClick={() => setShowManualModal(true)}
              disabled={!canManage}
              title={canManage ? undefined : 'You do not have permission to create demo leads'}
            >
              + Add Demo Lead
            </Button>
            <Button variant="secondary" size="sm" onClick={() => exportToCSV(requests)}>
              Export CSV
            </Button>
          </div>
          )}
        </div>

        {isTeacher ? teacherBody : (
        <>
        {/* StatBand */}
        <StatBand
          stats={[
            { label: 'Total Inquiries', value: allRequests.length },
            { label: 'Pending Contact', value: pendingCount, tone: pendingCount > 0 ? 'text-warn' : 'text-ink' },
            { label: 'Scheduled Demos', value: scheduledCount },
            { label: 'Converted', value: convertedCount, tone: 'text-ok' },
          ]}
          items={[
            { label: 'Total Inquiries', value: allRequests.length },
            { label: 'Pending Contact', value: pendingCount, tone: pendingCount > 0 ? 'text-warn' : 'text-ink' },
            { label: 'Scheduled Demos', value: scheduledCount },
            { label: 'Converted', value: convertedCount, tone: 'text-ok' },
          ]}
        />

        {/* Filter Segmented Pill Bar (shown in List View) */}
        {viewMode === 'list' && (
          <Segmented
            ariaLabel="Filter demo leads by stage"
            value={filter}
            onChange={setFilter}
            className="flex-wrap max-w-full"
            options={FILTERS.map((f) => ({
              value: f.key,
              label: f.label,
              count: f.key === 'all' ? allRequests.length : allRequests.filter((r) => r.status === f.key).length,
            }))}
          />
        )}

        {/* Course / Source Filter & Search */}
        <Card className="p-3">
          <div className="grid grid-cols-1 sm:grid-cols-4 gap-2.5">
            <Select
              size="sm"
              value={courseFilter}
              onChange={e => setCourseFilter(e.target.value)}
              aria-label="Filter by Course"
            >
              <option value="">All Courses</option>
              {availableCourses.map(c => (
                <option key={c} value={c}>{c}</option>
              ))}
            </Select>
            <Select
              size="sm"
              value={sourceFilter}
              onChange={e => setSourceFilter(e.target.value)}
              aria-label="Filter by lead source"
            >
              <option value="">All Sources</option>
              {LEAD_SOURCES.map(s => (
                <option key={s.value} value={s.value}>{s.label}</option>
              ))}
            </Select>
            <div className="relative sm:col-span-2">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-3">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
              </span>
              <input
                type="text"
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                placeholder="Search leads by name, email, or course…"
                aria-label="Search demo leads by name, email, or course"
                className="w-full h-9 pl-9 pr-3 text-xs rounded-ctrl border border-hair bg-card text-ink placeholder:text-ink-4 focus:outline-none focus:border-acc focus:ring-2 focus:ring-acc/30"
              />
            </div>
          </div>
        </Card>

        {/* Funnel — where the leads came from and how far they got */}
        {funnel && (
          <Card className="p-4 space-y-3">
            <div className="flex items-baseline justify-between gap-3 flex-wrap">
              <div>
                <h3 className="text-fine font-bold uppercase tracking-wider text-ink-2 font-mono">Admissions funnel</h3>
                <p className="text-micro text-ink-3 mt-0.5">
                  Last {funnel.window_days} days · {funnel.totals.leads} enquiries → {funnel.totals.converted} enrolled
                  {funnel.totals.stale_pending > 0 && (
                    <span className="text-warn"> · {funnel.totals.stale_pending} not contacted in 24h</span>
                  )}
                </p>
              </div>
              <span className="text-lg font-bold font-mono text-ink">
                {funnel.totals.conversion_rate_percent}%
                <span className="text-micro font-normal text-ink-4 ml-1">enquiry → enrolled</span>
              </span>
            </div>

            {/* Stage bars */}
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
              {funnel.stages.map((s) => {
                const max = funnel.stages[0]?.count || 1;
                const pct = max > 0 ? Math.round((s.count / max) * 100) : 0;
                return (
                  <div key={s.key} className="space-y-1">
                    <div className="flex items-baseline justify-between gap-1">
                      <span className="text-micro uppercase font-bold text-ink-4 truncate">{s.label}</span>
                      <span className="text-xs font-bold font-mono text-ink">{s.count}</span>
                    </div>
                    <div className="h-1.5 bg-tile rounded-full overflow-hidden border border-hair">
                      <div className="h-full bg-acc rounded-full" style={{ width: `${pct}%` }} />
                    </div>
                    {s.rate_percent !== undefined && (
                      <p className="text-micro font-mono text-ink-4">{s.rate_percent}% of previous stage</p>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Source breakdown */}
            {funnel.by_source?.length > 0 && (
              <div className="border-t border-hair pt-3">
                <p className="text-micro uppercase font-bold text-ink-4 mb-2">By source</p>
                <div className="space-y-1.5">
                  {funnel.by_source.map((s) => (
                    <div key={s.source} className="flex items-center gap-2 text-micro">
                      <span className="w-24 shrink-0 text-ink-2 font-semibold truncate">{leadSourceLabel(s.source)}</span>
                      <div className="flex-1 h-1.5 bg-tile rounded-full overflow-hidden border border-hair">
                        <div
                          className="h-full bg-ok rounded-full"
                          style={{ width: `${s.leads ? Math.round((s.converted / s.leads) * 100) : 0}%` }}
                        />
                      </div>
                      <span className="font-mono text-ink-3 w-20 text-right shrink-0">
                        {s.converted}/{s.leads} · {s.conversion_rate_percent}%
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </Card>
        )}

        {/* Pipeline health — the leads half of the deleted Analytics page:
            stage counts, conversion, and ageing computed from the live set. */}
        <Card className="p-4 space-y-3">
          <div className="flex items-baseline justify-between gap-3 flex-wrap">
            <div>
              <h3 className="text-fine font-bold uppercase tracking-wider text-ink-2 font-mono">Pipeline health</h3>
              <p className="text-micro text-ink-3 mt-0.5">Stage counts, conversion and ageing for the current lead set</p>
            </div>
            <span className="text-lg font-bold font-mono text-ink">
              {allRequests.length ? Math.round((convertedCount / allRequests.length) * 100) : 0}%
              <span className="text-micro font-normal text-ink-4 ml-1">enquiry → enrolled</span>
            </span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
            {[
              { label: 'Pending', value: pendingCount },
              { label: 'Stale > 24h', value: stale24.length, tone: stale24.length > 0 ? 'text-warn' : 'text-ink', sub: 'not contacted' },
              { label: 'Stale > 72h', value: stale72.length, tone: stale72.length > 0 ? 'text-bad' : 'text-ink', sub: 'needs action' },
              { label: 'Overdue follow-ups', value: totalOverdueFollowups, tone: totalOverdueFollowups > 0 ? 'text-warn' : 'text-ink' },
              { label: 'Avg feedback', value: funnel?.totals?.avg_feedback_rating != null ? Number(funnel.totals.avg_feedback_rating).toFixed(1) : '—', sub: `${funnel?.totals?.feedback_responses ?? 0} responses` },
              { label: 'Rejected', value: allRequests.filter(r => r.status === 'rejected').length },
            ].map(c => (
              <div key={c.label} className="rounded-inner border border-hair bg-inset/60 px-3 py-2">
                <p className="text-micro font-medium uppercase tracking-[0.12em] text-ink-4 font-mono">{c.label}</p>
                <p className={`text-lg font-bold font-mono ${c.tone || 'text-ink'}`}>{c.value}</p>
                {c.sub && <p className="text-micro text-ink-4">{c.sub}</p>}
              </div>
            ))}
          </div>
        </Card>

        {/* Follow-ups due — demo rows open the lead; CRM rows are read-only
            context (their pipeline lives in /crm and is not duplicated here). */}
        <Card className="p-4 space-y-3">
          <div className="flex items-baseline justify-between gap-3 flex-wrap">
            <div>
              <h3 className="text-fine font-bold uppercase tracking-wider text-ink-2 font-mono">Follow-ups due</h3>
              <p className="text-micro text-ink-3 mt-0.5">Overdue first — open a demo lead to act on it</p>
            </div>
            <span className={`text-lg font-bold font-mono ${totalOverdueFollowups > 0 ? 'text-warn' : 'text-ink'}`}>
              {totalOverdueFollowups}
            </span>
          </div>
          {totalOverdueFollowups === 0 ? (
            <p className="text-micro text-ink-4">Nothing is overdue. New follow-ups appear here automatically.</p>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
              <div className="space-y-2">
                <p className="text-micro uppercase font-bold text-ink-4">Demo leads ({overdueDemoFollowups.length})</p>
                {overdueDemoFollowups.length === 0 ? (
                  <p className="text-micro text-ink-4">No demo follow-ups overdue.</p>
                ) : (
                  <ul className="divide-y divide-hair border-t border-b border-hair max-h-56 overflow-y-auto">
                    {overdueDemoFollowups.map(r => (
                      <li key={r.id}>
                        <button
                          type="button"
                          onClick={() => setTimelineFor(r)}
                          className="w-full text-left py-2 flex items-center justify-between gap-2 cursor-pointer hover:bg-tile px-1 rounded"
                        >
                          <span className="min-w-0">
                            <span className="block text-body-sm font-semibold text-ink truncate">{r.full_name}</span>
                            <span className="block text-micro text-ink-4 truncate">
                              {r.assigned_to_name ? `Owner: ${r.assigned_to_name} · ` : ''}{r.language_manual || r.language || 'No course'}
                            </span>
                          </span>
                          <span className="text-micro font-mono text-bad shrink-0">{fmtDate(r.follow_up_at)}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
              <div className="space-y-2">
                <p className="text-micro uppercase font-bold text-ink-4">CRM pipeline ({dueCrm.length})</p>
                {dueCrm.length === 0 ? (
                  <p className="text-micro text-ink-4">No CRM follow-ups due.</p>
                ) : (
                  <ul className="divide-y divide-hair border-t border-b border-hair max-h-56 overflow-y-auto">
                    {dueCrm.map(l => (
                      <li key={l.id} className="py-2 px-1 flex items-center justify-between gap-2">
                        <span className="min-w-0">
                          <span className="block text-body-sm font-semibold text-ink truncate">
                            {l.name || l.phone || l.email || `Lead #${l.id}`}
                          </span>
                          <span className="block text-micro text-ink-4 truncate">
                            {[l.stage, l.counsellor_name ? `Owner: ${l.counsellor_name}` : null, l.phone || l.email].filter(Boolean).join(' · ')}
                          </span>
                        </span>
                        <span className="text-micro font-mono text-bad shrink-0">
                          {l.next_followup_at ? fmtDate(l.next_followup_at) : 'Due'}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
        </Card>

        {/* Leads View */}
        {isLoading ? (
          <SkeletonListPage rows={5} />
        ) : viewMode === 'kanban' ? (
          <div className="-mx-1 px-1 overflow-x-auto pb-3 snap-x snap-mandatory">
            <div className="flex items-start gap-4 min-w-max">
              {KANBAN_COLUMNS.map((col) => {
                const colItems = filteredAll.filter((r) => kanbanStageOf(r) === col.key);
                const sharePct = filteredAll.length
                  ? Math.round((colItems.length / filteredAll.length) * 100)
                  : 0;
                return (
                  <section
                    key={col.key}
                    aria-label={`${col.title} stage`}
                    className="snap-start shrink-0 w-[286px] sm:w-[300px] bg-inset/70 border border-hair rounded-card overflow-hidden"
                  >
                    {/* Stage header: tone dot, label, count, share of the board */}
                    <div className="px-3 pt-3 pb-2.5 border-b border-hair space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${col.dot}`} aria-hidden="true" />
                          <span className="text-micro font-bold uppercase tracking-[0.12em] text-ink-2 font-mono truncate">
                            {col.title}
                          </span>
                        </div>
                        <span className="text-micro font-mono tabular-nums text-ink-3 shrink-0">
                          {colItems.length}
                        </span>
                      </div>
                      <div className="h-1 rounded-full bg-tile overflow-hidden" aria-hidden="true">
                        <div className={`h-full rounded-full ${col.bar}`} style={{ width: `${sharePct}%` }} />
                      </div>
                    </div>

                    <div className="p-2.5 space-y-2.5 max-h-[45dvh] overflow-y-auto">
                      {colItems.length === 0 ? (
                        <div className="py-8 text-center text-xs text-ink-4 font-mono">
                          No leads in stage
                        </div>
                      ) : (
                        colItems.map((req) => (
                          <article
                            key={req.id}
                            className="relative overflow-hidden bg-card border border-hair rounded-card shadow-e-card hover:-translate-y-0.5 hover:shadow-e-float transition-all duration-200 motion-reduce:hover:translate-y-0 p-3.5 pl-4 space-y-2.5"
                          >
                            <span className={`absolute inset-y-0 left-0 w-1 ${col.rail}`} aria-hidden="true" />

                            <div className="flex items-start justify-between gap-2">
                              <p className="text-fine font-semibold text-ink truncate">{req.full_name}</p>
                              {req.converted_to_user && <Badge variant="ok">Enrolled</Badge>}
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-micro font-mono uppercase tracking-wider px-1.5 py-0.5 rounded bg-inset text-ink-3 border border-hair">
                                {leadSourceLabel(req.source) || 'Website'}
                              </span>
                              {req.scheduled_at && (
                                <span className="text-micro font-mono px-1.5 py-0.5 rounded bg-acc-tint text-acc-ink">
                                  {fmtDate(req.scheduled_at)}
                                </span>
                              )}
                            </div>

                            <div className="min-w-0">
                              <p className="text-micro font-semibold text-acc-ink truncate">
                                {req.language || req.language_manual || 'No course'}
                                {req.current_level ? ` · ${req.current_level}` : ''}
                              </p>
                              <p className="text-micro text-ink-4 truncate">{req.email}</p>
                            </div>

                            {canManage && !req.converted_to_user
                              && req.status !== 'rejected' && req.status !== 'cancelled' && (
                              <div className="pt-2 border-t border-hair flex flex-wrap gap-1.5">
                                {req.status === 'pending' && (
                                  <Button size="xs" onClick={() => { setSelectedRequest(req); setShowApproveModal(true); }}>
                                    Approve
                                  </Button>
                                )}
                                {req.status === 'scheduled' && (
                                  <Button size="xs" onClick={() => handleAction(req.id, 'mark-taken')}>
                                    Mark Conducted
                                  </Button>
                                )}
                                {req.status === 'demo_taken' && (
                                  <Button size="xs" variant="success" onClick={() => convertToUser(req)}>
                                    Enroll
                                  </Button>
                                )}
                                <Button size="xs" variant="secondary" onClick={() => handleAction(req.id, 'reject')}>
                                  Reject
                                </Button>
                              </div>
                            )}
                          </article>
                        ))
                      )}
                    </div>
                  </section>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            <DataGrid
              ariaLabel="Demo leads"
              columns={demoColumns}
              rows={displayList}
              rowKey="id"
              onRowClick={(r) => setTimelineFor(r)}
              mobilePrimary={(r) => (
                <div className="flex items-center justify-between gap-3">
                  <IdentityCell name={r.full_name} secondary={r.email} seed={r.id} />
                  <StatusCell label={STAGE_LABEL[r.status] || r.status} toneName={leadStatusTone(r.status)} />
                </div>
              )}
              mobileMeta={(r) => (
                <div className="flex items-center justify-between text-micro text-ink-3">
                  <span className="truncate">{r.language || 'No course'}{r.current_level ? ` · ${r.current_level}` : ''}</span>
                  {r.scheduled_at && <DateCell value={r.scheduled_at} />}
                </div>
              )}
              empty={
                <EmptyState icon={DevicePhoneIcon} title="No demo leads" helper="No demo requests in this status category." />
              }
            />
          </div>
        )}
        </>
        )}
      </div>

      {showApproveModal && selectedRequest && (
        <ApproveModal
          request={selectedRequest}
          batches={batches}
          teachers={teachers}
          fetchTeachersForLanguage={fetchTeachersForLanguage}
          onClose={() => setShowApproveModal(false)}
          onDone={() => { fetchAll(); setShowApproveModal(false); }}
        />
      )}

      {showManualModal && (
        <ManualDemoModal
          teachers={teachers}
          batches={batches}
          onClose={() => setShowManualModal(false)}
          onDone={() => { fetchAll(); setShowManualModal(false); }}
        />
      )}

      {timelineFor && (
        <LeadDetailModal
          request={timelineFor}
          teachers={teachers}
          onClose={() => setTimelineFor(null)}
          canManage={canManage}
          onChanged={fetchAll}
          onApprove={(r) => { setTimelineFor(null); setSelectedRequest(r); setShowApproveModal(true); }}
          onMarkTaken={(r) => { setTimelineFor(null); handleAction(r.id, 'mark-taken'); }}
          onEnroll={(r) => { setTimelineFor(null); convertToUser(r); }}
          onReject={(r) => { setTimelineFor(null); handleAction(r.id, 'reject'); }}
        />
      )}
    </DashboardLayout>
  );
}
