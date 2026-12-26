import { useState, useEffect } from 'react';
import toast from 'react-hot-toast';
import { Phone, CreditCard } from 'lucide-react';
import api from '../services/api';
import Badge from './Badge';
import Button from './Button';
import Modal from './Modal';
import Select from './ui/Select';
import { useAuthStore } from '../stores/authStore';
import { usePermissions } from '../hooks/usePermissions';
import { useConfirm } from '../hooks/useConfirm';
import Student360ProgressCard from './Student360ProgressCard';
import SendEmailButton from './SendEmailButton';
import StudentIDCardModal from './StudentIDCardModal';

// ── Password reveal icons ─────────────────────────────────────────────────────
// Same glyphs as the login form's PasswordInput (DashboardLayout.jsx), kept local
// so this modal does not have to import a component from a layout module.
function EyeIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M2.036 12.322a1.012 1.012 0 010-.639C3.423 7.51 7.36 4.5 12 4.5c4.638 0 8.573 3.007 9.963 7.178.07.207.07.431 0 .639C20.577 16.49 16.64 19.5 12 19.5c-4.638 0-8.573-3.007-9.964-7.178z" />
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
    </svg>
  );
}

function EyeOffIcon() {
  return (
    <svg xmlns="http://www.w3.org/2000/svg" className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13.875 18.825A10.05 10.05 0 0112 19c-4.478 0-8.268-2.943-9.543-7a9.97 9.97 0 011.563-3.029m5.858.908a3 3 0 114.243 4.243M9.878 9.878l4.242 4.242M9.88 9.88l-3.29-3.29m7.532 7.532l3.29 3.29M3 3l3.59 3.59m0 0A9.953 9.953 0 0112 5c4.478 0 8.268 2.943 9.543 7a10.025 10.025 0 01-4.132 4.411m0 0L21 21" />
    </svg>
  );
}

export default function StudentProfileModal({ userId, onClose }) {
  const confirm = useConfirm();
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState('enrollments');
  const [actionLoading, setActionLoading] = useState(false);
  const [showAssignBatch, setShowAssignBatch] = useState(false);
  const [assignBatches, setAssignBatches] = useState([]);
  const [assignBatchesLoading, setAssignBatchesLoading] = useState(false);
  const [showSuspendModal, setShowSuspendModal] = useState(false);
  const [showPasswordModal, setShowPasswordModal] = useState(false);
  const [showPhoneModal, setShowPhoneModal] = useState(false);
  const [showPwd1, setShowPwd1] = useState(false);
  const [showPwd2, setShowPwd2] = useState(false);
  const [selectedBatch, setSelectedBatch] = useState('');
  const [suspensionForm, setSuspensionForm] = useState({ days: '7', reason: '' });
  const [passwordForm, setPasswordForm] = useState({ password: '', confirmPassword: '' });
  const [phoneForm, setPhoneForm] = useState('');
  const [lastSetPassword, setLastSetPassword] = useState(null);
  const [showIdCardModal, setShowIdCardModal] = useState(false);

  useEffect(() => {
    api.get(`/admin/users/${userId}/profile`)
      .then(r => setData(r.data))
      .catch((err) => {
        console.error('Profile fetch error:', err);
        toast.error('Failed to load profile');
      })
      .finally(() => setLoading(false));
  }, [userId]);

  const fmt = (d) => d ? new Date(d).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric' }) : '—';
  const fmtTime = (d) => d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) : '—';

  const handleAssignToBatch = async () => {
    if (!selectedBatch) return toast.error('Select a batch');
    setActionLoading(true);
    try {
      const endpoint = data.user.role === 'teacher'
        ? `/batches/${selectedBatch}/teachers`
        : `/batches/${selectedBatch}/students`;
      const payload = data.user.role === 'teacher'
        ? { teacher_id: data.user.id }
        : { student_id: data.user.id };
      await api.post(endpoint, payload);
      toast.success(`${data.user.role === 'teacher' ? 'Teacher' : 'Student'} assigned to batch`);
      setShowAssignBatch(false);
      setSelectedBatch('');
      const refresh = await api.get(`/admin/users/${userId}/profile`);
      setData(refresh.data);
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to assign');
    } finally {
      setActionLoading(false);
    }
  };

  /**
   * Open the "assign to batch" picker.
   *
   * The handler above was written and wired to nothing: this modal replaced the
   * assign flow that used to live inline on AdminUsersPage, and the button that
   * opened it was not carried over. An admin could see which batches a user
   * belonged to but had no way to add them to another one from here.
   *
   * The batch list is fetched lazily, only when the button is pressed, and
   * batches the user is already in are filtered out so the API is not asked to
   * perform a no-op (and so the UI cannot show a choice that would fail).
   */
  const openAssignBatch = async () => {
    setShowAssignBatch(true);
    setSelectedBatch('');
    if (assignBatches.length > 0) return;
    setAssignBatchesLoading(true);
    try {
      // `batches-for-assignment` is the purpose-built list (active, not deleted,
      // with language/level for the label). It matches the authorization of the
      // POST that follows, so sub-admins with batches.write can use it too.
      const res = await api.get('/admin/batches-for-assignment');
      const all = res.data.batches || [];
      const mine = new Set(
        (isTeacher ? data?.teacherBatches : data?.paidEnrollments)
          ?.map(b => b.batch_id ?? b.id)
          .filter(Boolean)
          .map(String)
      );
      setAssignBatches(all.filter(b => !mine.has(String(b.id))));
    } catch (error) {
      console.error('Error loading batches for assignment:', error);
      toast.error('Could not load batches');
      setShowAssignBatch(false);
    } finally {
      setAssignBatchesLoading(false);
    }
  };

  const handleSuspend = async () => {
    if (!suspensionForm.reason) return toast.error('Enter suspension reason');
    setActionLoading(true);
    try {
      await api.post(`/admin/users/${data.user.id}/suspend`, suspensionForm);
      toast.success('User suspended');
      setShowSuspendModal(false);
      const refresh = await api.get(`/admin/users/${userId}/profile`);
      setData(refresh.data);
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to suspend');
    } finally {
      setActionLoading(false);
    }
  };

  const handleUnsuspend = async () => {
    if (!(await confirm({
      title: 'Lift this suspension?',
      message: 'Sign-in and classroom access are restored straight away.',
      detail: data?.user?.name,
      confirmLabel: 'Remove suspension',
      tone: 'primary',
    }))) return;
    setActionLoading(true);
    try {
      await api.post(`/admin/users/${data.user.id}/unsuspend`);
      toast.success('User unsuspended');
      const refresh = await api.get(`/admin/users/${userId}/profile`);
      setData(refresh.data);
    } catch {
      toast.error('Failed to unsuspend');
    } finally {
      setActionLoading(false);
    }
  };

  const handleDelete = async () => {
    if (!(await confirm({
      title: 'Delete this user?',
      message: 'The account, its enrolments and its payment history are removed permanently. This cannot be undone.',
      detail: data?.user?.name,
      confirmLabel: 'Delete user',
    }))) return;
    setActionLoading(true);
    try {
      await api.delete(`/admin/users/${data.user.id}`);
      toast.success('User deleted');
      onClose();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to delete user');
    } finally {
      setActionLoading(false);
    }
  };

  const handlePasswordChange = async () => {
    if (!passwordForm.password) return toast.error('Enter a new password');
    if (passwordForm.password.length < 8) return toast.error('Password must be at least 8 characters');
    if (!/[A-Za-z]/.test(passwordForm.password) || !/[0-9]/.test(passwordForm.password)) return toast.error('Password must include both letters and numbers');
    if (passwordForm.password !== passwordForm.confirmPassword) return toast.error('Passwords do not match');
    setActionLoading(true);
    try {
      const plain = passwordForm.password;
      await api.put(`/admin/users/${data.user.id}/password`, { password: plain });
      toast.success('Password updated successfully');
      setLastSetPassword({ password: plain, changedAt: new Date().toISOString() });
      setShowPasswordModal(false);
      setPasswordForm({ password: '', confirmPassword: '' });
      const refresh = await api.get(`/admin/users/${userId}/profile`);
      setData(refresh.data);
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to update password');
    } finally {
      setActionLoading(false);
    }
  };

  const handlePhoneChange = async () => {
    setActionLoading(true);
    try {
      await api.put(`/admin/users/${data.user.id}`, { phone: phoneForm.trim() || null });
      toast.success('Phone number updated');
      setShowPhoneModal(false);
      const refresh = await api.get(`/admin/users/${userId}/profile`);
      setData(refresh.data);
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to update phone number');
    } finally {
      setActionLoading(false);
    }
  };

  const isTeacher = data?.user?.role === 'teacher';
  const currentUser = useAuthStore(s => s.user);
  const isPartner = currentUser?.role === 'channel_partner';
  const isSubAdmin = currentUser?.role === 'sub_admin';
  const isAdmin = currentUser?.role === 'admin';
  // The assign endpoints (POST /batches/:id/students and /teachers) require
  // batches.write, so the picker is gated on the same permission rather than
  // letting a read-only manager open a dialog that can only 403.
  const { canWrite } = usePermissions();

  const canModifyTarget = isAdmin || (isSubAdmin && data?.user?.role !== 'admin' && data?.user?.role !== 'sub_admin' && data?.user?.role !== 'channel_partner');

  return (
    <>
      <Modal
        open={true}
        onClose={onClose}
        size="lg"
        title={data?.user?.name || 'User profile'}
        subtitle={data?.user?.email || (loading ? 'Loading user profile…' : 'Account details')}
        footer={
          <div className="flex justify-end">
            <Button size="sm" variant="secondary" onClick={onClose}>Close</Button>
          </div>
        }
      >
        {loading || !data ? (
          <div className="py-12 text-center text-xs font-semibold text-ink-3">
            Loading user profile...
          </div>
        ) : (
          <div className="space-y-4">
            {/* Identity strip — title and email are supplied by the modal header. */}
            <div className="flex items-center gap-3.5 min-w-0">
              <div className="w-12 h-12 rounded-card bg-acc-tint text-acc border border-hair flex items-center justify-center font-bold text-lg shrink-0 shadow-e-card font-display">
                {data.user.name?.charAt(0).toUpperCase()}
              </div>
              <div className="min-w-0 space-y-1.5">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <Badge variant={
                    data.user.role === 'admin' ? 'bad' :
                    data.user.role === 'teacher' ? 'accent' :
                    'ok'
                  }>
                    {data.user.role === 'sub_admin' ? 'Manager' : data.user.role === 'channel_partner' ? 'Partner' : data.user.role}
                  </Badge>
                  {data.user.is_suspended && (
                    <Badge variant="warn">Suspended</Badge>
                  )}
                  {data.user.is_demo && (
                    <Badge variant="accent">Demo</Badge>
                  )}
                  <span className="text-micro text-ink-4 font-mono">Joined {fmt(data.user.created_at)}</span>
                </div>
                {data.user.phone && (
                  <p className="text-xs text-ink-3 font-mono flex items-center gap-1.5">
                    <Phone className="w-3 h-3 text-ink-4" />
                    <span>{data.user.phone}</span>
                  </p>
                )}
              </div>
            </div>

            {/* Quick Actions */}
            <div className="flex flex-wrap items-center gap-2 rounded-card border border-hair bg-slab p-3">
              {canModifyTarget && !isPartner && canWrite('batches') && (data.user.role === 'teacher' || data.user.role === 'student') && (
                <Button
                  size="xs"
                  variant="secondary"
                  onClick={openAssignBatch}
                  disabled={actionLoading || assignBatchesLoading}
                >
                  {assignBatchesLoading ? 'Loading batches…' : 'Assign to Batch'}
                </Button>
              )}
              <SendEmailButton userId={data.user.id} title="Email this person in one click" />
              {canModifyTarget && data.user.role === 'teacher' && !data.user.is_suspended && !isPartner && (
                <Button size="xs" variant="secondary" onClick={() => setShowSuspendModal(true)} disabled={actionLoading}>
                  Suspend
                </Button>
              )}
              {canModifyTarget && data.user.is_suspended && !isPartner && (
                <Button size="xs" variant="secondary" onClick={handleUnsuspend} disabled={actionLoading}>
                  Unsuspend
                </Button>
              )}
              {canModifyTarget && !isPartner && (
                <Button size="xs" variant="secondary" onClick={() => { setPhoneForm(data.user.phone || ''); setShowPhoneModal(true); }} disabled={actionLoading}>
                  Edit Phone
                </Button>
              )}
              {canModifyTarget && !isPartner && (
                <Button size="xs" variant="secondary" onClick={() => setShowPasswordModal(true)} disabled={actionLoading}>
                  Change Password
                </Button>
              )}
              {data.user.role === 'student' && (
                <Button size="xs" variant="primary" onClick={() => setShowIdCardModal(true)} className="flex items-center gap-1.5">
                  <CreditCard className="w-3.5 h-3.5" /> ID Card
                </Button>
              )}
              {canModifyTarget && !isPartner && (
                <Button size="xs" variant="danger" onClick={handleDelete} disabled={actionLoading}>
                  Delete User
                </Button>
              )}
            </div>

            {/* Password set by admin indicator */}
            {lastSetPassword && (
              <div className="p-3.5 rounded-card bg-ok-tint border border-ok/30 text-ok-ink">
                <p className="text-xs font-bold mb-1.5 flex items-center justify-between">
                  <span>Password generated by administration:</span>
                  <span className="text-micro font-mono opacity-80">{fmtTime(lastSetPassword.changedAt)}</span>
                </p>
                <div className="flex items-center gap-2">
                  <code className="flex-1 px-3 py-1.5 bg-card border border-hair rounded-ctrl text-xs font-mono font-bold text-ink select-all">
                    {lastSetPassword.password}
                  </code>
                  <Button
                    size="xs"
                    onClick={() => { navigator.clipboard.writeText(lastSetPassword.password); toast.success('Password copied'); }}
                  >Copy</Button>
                </div>
              </div>
            )}

            {/* Tabs */}
            {data.user.role !== 'admin' && data.user.role !== 'sub_admin' && (
              <div className="border-b border-hair pb-2">
                <div className="inline-flex p-1 bg-slab border border-hair rounded-full gap-1">
                  {[
                    ...(isTeacher
                      ? [{ key: 'enrollments', label: `Assigned Batches (${data.teacherBatches?.length || 0})` }]
                      : [
                          { key: 'enrollments', label: `Batch Enrollments (${data.paidEnrollments?.length || 0})` },
                          { key: 'progress360', label: '360° PTM Progress Card' }
                        ]
                    ),
                  ].map(t => (
                    <button
                      key={t.key}
                      onClick={() => setTab(t.key)}
                      className={`px-3.5 py-1.5 rounded-full text-xs font-semibold transition-all duration-150 cursor-pointer ${
                        tab === t.key
                          ? 'bg-card text-ink shadow-e-pill'
                          : 'text-ink-3 hover:text-ink'
                      }`}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {/* Tab content */}
            {data.user.role === 'admin' || data.user.role === 'sub_admin' ? (
              <div className="p-8 text-center text-ink-3">
                <p className="text-sm font-bold text-ink mb-1">{data.user.role === 'admin' ? 'System Administrator' : 'Operations Manager'}</p>
                <p className="text-xs">Batch enrollment logs are not applicable for administrative system roles.</p>
              </div>
            ) : (
              <div className="space-y-2.5">
                {isTeacher ? (
                  data.teacherBatches?.length === 0 ? (
                    <p className="text-center py-8 text-xs text-ink-4">No batches assigned yet</p>
                  ) : (
                    data.teacherBatches.map((b, i) => (
                      <div key={i} className="p-3.5 rounded-card border border-hair bg-slab space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-xs text-ink">
                            Course: {b.language || 'General'}{b.level ? ` • Sub-Course: ${b.level}` : ''}
                          </span>
                          <Badge variant={b.is_active ? 'ok' : 'neutral'}>
                            {b.is_active ? 'Active' : 'Inactive'}
                          </Badge>
                        </div>
                        <p className="text-xs text-acc font-semibold">{b.batch_name}</p>
                        <div className="flex gap-4 pt-1 text-micro text-ink-3 font-mono">
                          <span>Start: {fmt(b.start_date)}</span>
                          <span>Students: {b.student_count || 0}</span>
                        </div>
                      </div>
                    ))
                  )
                ) : tab === 'progress360' ? (
                  <Student360ProgressCard userId={userId} />
                ) : (
                  data.paidEnrollments?.length === 0 ? (
                    <p className="text-center py-8 text-xs text-ink-4">No paid enrollments registered</p>
                  ) : (
                    data.paidEnrollments.map((e, i) => (
                      <div key={i} className="p-3.5 rounded-card border border-hair bg-slab space-y-1">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-xs text-ink">
                            Course: {e.language || 'General'}{e.level ? ` • Sub-Course: ${e.level}` : ''}
                          </span>
                          <Badge variant={e.batch_is_active ? 'ok' : 'bad'}>
                            {e.batch_is_active ? 'Active' : 'Deactivated'}
                          </Badge>
                        </div>
                        <p className="text-xs text-acc font-semibold">{e.batch_name}</p>
                        <div className="flex gap-4 pt-1 text-micro text-ink-3 font-mono">
                          <span>Start: {fmt(e.start_date)}</span>
                          <span>Enrolled: {fmt(e.enrolled_at)}</span>
                        </div>
                      </div>
                    ))
                  )
                )}
              </div>
            )}
          </div>
        )}
      </Modal>

      {/* ── Sub-Modals ── */}
      <Modal open={showSuspendModal && !!data} onClose={() => setShowSuspendModal(false)} title={`Suspend ${data?.user?.name || 'User'}`} size="sm">
        <div className="space-y-4">
          <div>
            <Select
              label="Duration (Days)"
              size="sm"
              value={suspensionForm.days}
              onChange={e => setSuspensionForm({ ...suspensionForm, days: e.target.value })}
              options={[
                { value: '1', label: '1 Day' },
                { value: '3', label: '3 Days' },
                { value: '7', label: '7 Days' },
                { value: '14', label: '14 Days' },
                { value: '30', label: '30 Days' },
                { value: '90', label: '90 Days' },
              ]}
            />
          </div>
          <div>
            <label className="block text-xs font-semibold mb-1 text-ink-2">Suspension Reason</label>
            <textarea
              required
              value={suspensionForm.reason}
              onChange={e => setSuspensionForm({ ...suspensionForm, reason: e.target.value })}
              className="w-full p-3 rounded-ctrl border border-hair text-sm bg-card text-ink resize-none focus:outline-none focus:border-acc focus:ring-1 focus:ring-acc"
              placeholder="State reason for compliance / audit record..."
              rows={3}
            />
          </div>
          <div className="flex gap-2.5 pt-2">
            <Button size="sm" variant="danger" className="flex-1" onClick={handleSuspend} disabled={actionLoading}>
              {actionLoading ? 'Suspending...' : 'Confirm Suspension'}
            </Button>
            <Button size="sm" variant="secondary" className="flex-1" onClick={() => setShowSuspendModal(false)}>Cancel</Button>
          </div>
        </div>
      </Modal>

      <Modal open={showPhoneModal && !!data} onClose={() => setShowPhoneModal(false)} title={`Edit Phone for ${data?.user?.name || 'User'}`} size="sm">
        <div className="space-y-4">
          <div>
            <label className="block text-xs font-semibold mb-1 text-ink-2">Phone Number</label>
            <input
              type="tel"
              value={phoneForm}
              onChange={e => setPhoneForm(e.target.value)}
              className="w-full h-9 px-3 rounded-ctrl border border-hair text-sm bg-card text-ink focus:outline-none focus:border-acc focus:ring-1 focus:ring-acc"
              placeholder="+91 98765 43210"
            />
            <p className="text-micro text-ink-3 mt-1 font-mono">Leave empty to remove registered phone.</p>
          </div>
          <div className="flex gap-2.5 pt-2">
            <Button size="sm" className="flex-1" onClick={handlePhoneChange} disabled={actionLoading}>
              {actionLoading ? 'Saving...' : 'Save Phone'}
            </Button>
            <Button size="sm" variant="secondary" className="flex-1" onClick={() => setShowPhoneModal(false)}>Cancel</Button>
          </div>
        </div>
      </Modal>

      <Modal open={showPasswordModal && !!data} onClose={() => setShowPasswordModal(false)} title={`Change Password for ${data?.user?.name || 'User'}`} size="sm">
        <div className="space-y-4">
          <div>
            <label className="block text-xs font-semibold mb-1 text-ink-2">New Password</label>
            {/* The reveal toggle was missing: showPwd1/showPwd2 drove the input
                type, but nothing ever called their setters, so an admin typing a
                password for a user had no way to check what they entered before
                committing it. */}
            <div className="relative">
              <input
                type={showPwd1 ? 'text' : 'password'}
                value={passwordForm.password}
                onChange={e => setPasswordForm({ ...passwordForm, password: e.target.value })}
                className="w-full h-9 pl-3 pr-9 rounded-ctrl border border-hair text-sm bg-card text-ink focus:outline-none focus:border-acc focus:ring-1 focus:ring-acc"
                placeholder="Min 6 characters"
              />
              <button
                type="button"
                tabIndex={-1}
                aria-label={showPwd1 ? 'Hide password' : 'Show password'}
                onClick={() => setShowPwd1(v => !v)}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-ink-4 hover:text-ink-2 transition-colors cursor-pointer"
              >
                {showPwd1 ? <EyeOffIcon /> : <EyeIcon />}
              </button>
            </div>
          </div>
          <div>
            <label className="block text-xs font-semibold mb-1 text-ink-2">Confirm Password</label>
            <div className="relative">
              <input
                type={showPwd2 ? 'text' : 'password'}
                value={passwordForm.confirmPassword}
                onChange={e => setPasswordForm({ ...passwordForm, confirmPassword: e.target.value })}
                className="w-full h-9 pl-3 pr-9 rounded-ctrl border border-hair text-sm bg-card text-ink focus:outline-none focus:border-acc focus:ring-1 focus:ring-acc"
                placeholder="Re-enter password"
              />
              <button
                type="button"
                tabIndex={-1}
                aria-label={showPwd2 ? 'Hide password' : 'Show password'}
                onClick={() => setShowPwd2(v => !v)}
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1 text-ink-4 hover:text-ink-2 transition-colors cursor-pointer"
              >
                {showPwd2 ? <EyeOffIcon /> : <EyeIcon />}
              </button>
            </div>
          </div>
          <div className="flex gap-2.5 pt-2">
            <Button size="sm" className="flex-1" onClick={handlePasswordChange} disabled={actionLoading}>
              {actionLoading ? 'Updating...' : 'Update Password'}
            </Button>
            <Button size="sm" variant="secondary" className="flex-1" onClick={() => setShowPasswordModal(false)}>Cancel</Button>
          </div>
        </div>
      </Modal>

      {/* Assign to Batch picker — see openAssignBatch() for why this was missing. */}
      <Modal
        open={showAssignBatch && !!data}
        onClose={() => setShowAssignBatch(false)}
        title={`Assign ${data?.user?.name || 'User'} to a Batch`}
        size="sm"
      >
        <div className="space-y-4">
          <div>
            {assignBatchesLoading ? (
              <p className="text-xs text-ink-4 py-2">Loading batches…</p>
            ) : assignBatches.length === 0 ? (
              <p className="text-xs text-ink-4 py-2">
                {data && 'Every available batch already contains this ' + data.user.role + '.'}
              </p>
            ) : (
              <Select
                label="Batch"
                size="sm"
                value={selectedBatch}
                onChange={e => setSelectedBatch(e.target.value)}
              >
                <option value="">Select a batch…</option>
                {assignBatches.map(b => (
                  <option key={b.id} value={b.id}>
                    {b.name} (Course: {b.language || 'General'}{b.level ? ` • Sub-Course: ${b.level}` : ''})
                  </option>
                ))}
              </Select>
            )}
          </div>
          <p className="text-micro text-ink-4">
            {data?.user?.role === 'teacher'
              ? 'Assigning a teacher does not change their batch financial state.'
              : 'Enrolling a student here does not record a payment — use the payments screen to record one so the correct number of classes is unlocked.'}
          </p>
          <div className="flex gap-2.5 pt-2">
            <Button
              size="sm"
              className="flex-1"
              onClick={handleAssignToBatch}
              disabled={actionLoading || assignBatchesLoading || assignBatches.length === 0}
            >
              {actionLoading ? 'Assigning…' : 'Assign'}
            </Button>
            <Button size="sm" variant="secondary" className="flex-1" onClick={() => setShowAssignBatch(false)}>Cancel</Button>
          </div>
        </div>
      </Modal>

      {/* Student CR80 Digital ID Card Modal */}
      {showIdCardModal && (
        <StudentIDCardModal
          isOpen={showIdCardModal}
          onClose={() => setShowIdCardModal(false)}
          studentId={userId}
          mode="single"
        />
      )}
    </>
  );
}
