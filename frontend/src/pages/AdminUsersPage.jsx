import { useState, useEffect, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import Button from '../components/Button';
import Input from '../components/Input';
import Badge from '../components/Badge';
import EmptyState from '../components/EmptyState';
import { UsersIcon } from '../components/Icon';
import Modal from '../components/Modal';
import Select from '../components/ui/Select';
import Textarea from '../components/ui/Textarea';
import Checkbox from '../components/ui/Checkbox';
import Tooltip from '../components/ui/Tooltip';
import PermissionMatrix from '../components/PermissionMatrix';
import { usePermissionCatalogue } from '../permissions/usePermissionCatalogue';
import api from '../services/api';
import StudentProfileModal from '../components/StudentProfileModal';
import SendEmailButton from '../components/SendEmailButton';
import BulkStudentImportModal from '../components/BulkStudentImportModal';
import { usePermissions } from '../hooks/usePermissions';
import { useConfirm } from '../hooks/useConfirm';
import usePagedFilter from '../hooks/usePagedFilter';
import { useAuthStore } from '../stores/authStore';
import { useFileUrl } from '../utils/fileUrl';
import DataGrid from '../components/data/DataGrid';
import RecordDrawer from '../components/data/RecordDrawer';
import { IdentityCell, MetricCell, StatusCell, DateCell } from '../components/data/cells';
import BulkActionBar, { BulkRowCheckbox } from '../components/BulkActionBar';

/**
 * A blank create form.
 *
 * The two copies of this literal that used to sit in the page had already
 * drifted from each other, so the field that was added to one was silently
 * reset-to-undefined by the other. One factory, called fresh, so no two forms
 * ever share the same `permissions` object either.
 */
function emptyUserForm() {
  return {
    name: '',
    email: '',
    password: '',
    role: 'student',
    phone: '',
    permissions: {
      users: true,
      batches: true,
      payments: false,
      recordings: true,
      demo_requests: true,
      announcements: true,
      courses: true,
    },
    assigned_batches: [],
  };
}

/**
 * The loading view for the directory.
 *
 * SkeletonListPage drew a 4-column table under a single header line, while the
 * settled page is a 12-column split: filter card and roster on the left, a
 * statistics card on the right that did not exist in the skeleton at all. So
 * the sidebar dropped in on arrival and every row below it slid — the classic
 * "text moved while I was reading it". This mirrors the real column shapes.
 */
function UsersLoadingView() {
  const bar = (className) => <div className={`animate-pulse rounded bg-tile ${className}`} />;
  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
        <div className="min-w-0 space-y-2">
          {bar('h-3 w-40')}
          {bar('h-8 w-56')}
          {bar('h-4 w-80')}
        </div>
        <div className="flex gap-2">
          {bar('h-9 w-32 rounded-pill')}
          {bar('h-9 w-24 rounded-pill')}
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        <div className="lg:col-span-8 space-y-4">
          <div className="bg-card rounded-card border border-hair shadow-e-card p-4 space-y-3.5">
            <div className="space-y-2">
              {bar('h-3 w-24')}
              <div className="flex flex-wrap gap-1.5 p-1 bg-slab border border-hair rounded-card sm:rounded-full">
                {[0, 1, 2, 3, 4, 5].map((i) => (
                  <div key={i}>{bar('h-8 w-20 rounded-pill')}</div>
                ))}
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-3 border-t border-hair">
              {[0, 1, 2].map((i) => (
                <div key={i}>{bar('h-9 w-full rounded-ctrl')}</div>
              ))}
            </div>
            {bar('h-9 w-full rounded-ctrl')}
          </div>

          <div className="bg-card rounded-card border border-hair shadow-e-card divide-y divide-hair">
            {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
              <div key={i} className="flex items-center gap-3 px-4 py-3.5">
                {bar('h-9 w-9 shrink-0 rounded-full')}
                <div className="min-w-0 flex-1 space-y-2">
                  {bar('h-4 w-2/5')}
                  {bar('h-3 w-1/3')}
                </div>
                {bar('h-6 w-16 rounded-pill')}
                {bar('h-8 w-16 rounded-pill')}
              </div>
            ))}
          </div>
        </div>

        <div className="lg:col-span-4 space-y-4">
          <div className="bg-card rounded-card border border-hair shadow-e-card p-4 space-y-3">
            {bar('h-5 w-32')}
            <div className="space-y-2.5">
              {[0, 1, 2, 3, 4, 5].map((i) => (
                <div key={i} className="flex items-center justify-between gap-3">
                  {bar('h-3 w-28')}
                  {bar('h-4 w-8')}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function AdminUsersPage() {
  // Server is the source of truth for the 23 manager modules; the local copy
  // is only a fallback if that call fails.
  const permissionCatalogue = usePermissionCatalogue();
  const navigate = useNavigate();
  const currentUser = useAuthStore(state => state.user);
  const confirm = useConfirm();
  const [users, setUsers] = useState([]);
  const [batches, setBatches] = useState([]);
  // Courses are fetched as part of the page bootstrap but only the setter is
  // used (the language/level pickers are driven by `batches`). Elide the value.
  const [, setCourses] = useState([]);
  const [demoCount, setDemoCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showBulkImport, setShowBulkImport] = useState(false);
  const [showEditModal, setShowEditModal] = useState(false);
  const [profileUserId, setProfileUserId] = useState(null);
  // Record drawer for the roster grid: one round trip per person.
  const [peek, setPeek] = useState({ open: false, loading: false, error: null, data: null, row: null });
  const [showTeacherAssignModal, setShowTeacherAssignModal] = useState(false);
  const [selectedUser, setSelectedUser] = useState(null);
  const [teacherAssignments, setTeacherAssignments] = useState([]);
  const [loadingAssignments, setLoadingAssignments] = useState(false);
  // Its own flag, not `isSubmitting`: the sync button sits in a third modal,
  // and a shared flag let an unrelated request elsewhere disable it — or, worse,
  // left it live while this one was still in flight.
  const [syncingAssignment, setSyncingAssignment] = useState(false);
  const [availableLanguages, setAvailableLanguages] = useState([]);
  // Directory view state (role / status / language / batch / search + page) lives
  // in the URL, so a filtered directory is a link you can send to a colleague and
  // Back returns to the view you came from. '' = All Roles: defaulting to 'admin'
  // made the directory open showing only administrators, so right after a CSV
  // student import the page looked empty to whoever had just imported everyone.
  // A–Z, so a 500-row roster pages in a stable order instead of by insert id.
  // Sorted before filtering so the predicate stays O(n) and runs once per change.
  const usersAZ = useMemo(
    () => [...users].sort((a, b) => (a.name || '').localeCompare(b.name || '')),
    [users],
  );

  const {
    filters,
    filtered: filteredUsers,
    paged: pagedUsers,
    page,
    setPage,
    pageSize,
    applyFilters,
    resetFilters,
    from,
    to,
  } = usePagedFilter(usersAZ, {
    key: 'users',
    schema: { role: '', status: '', language: '', batch: '', search: '' },
    filter: (user, f) => {
      if (f.role && user.role !== f.role) return false;
      if (f.status === 'suspended' && !user.is_suspended) return false;
      if (f.status === 'active' && user.is_suspended) return false;

      if (f.search) {
        const q = f.search.toLowerCase();
        if (!user.name?.toLowerCase().includes(q) && !user.email?.toLowerCase().includes(q)) return false;
      }

      if (f.batch) {
        const batchId = parseInt(f.batch, 10);
        const allIds = [...(user.student_batch_ids || []), ...(user.teacher_batch_ids || [])];
        if (!allIds.includes(batchId)) return false;
      }

      if (f.language) {
        const normalizedFilterLang = f.language.toLowerCase();
        const langBatchIds = batches
          .filter(b => b.language?.trim().toLowerCase() === normalizedFilterLang)
          .map(b => b.id);
        if (langBatchIds.length === 0) return false;
        const allIds = [...(user.student_batch_ids || []), ...(user.teacher_batch_ids || [])];
        if (!allIds.some(id => langBatchIds.includes(id))) return false;
      }

      return true;
    },
  });



  const [isSubmitting, setIsSubmitting] = useState(false);
  const [formData, setFormData] = useState(emptyUserForm);
  const [assignmentLanguageId, setAssignmentLanguageId] = useState('');
  const [selectedLevelIds, setSelectedLevelIds] = useState([]);
  // "assign full language" is a write-only flag: the teacher-assign payload is
  // built from the selected level ids, so the value itself is never read.
  const [, setAssignFullLanguage] = useState(false);
  const [showPermissionsModal, setShowPermissionsModal] = useState(false);
  const [permissionsUser, setPermissionsUser] = useState(null);
  const [editPermissions, setEditPermissions] = useState({});
  // Permissions overwrite the whole object server-side, so a double save is not
  // idempotent-by-luck — the second write can land after the first and win.
  const [savingPermissions, setSavingPermissions] = useState(false);

  const [showPartnerBatchModal, setShowPartnerBatchModal] = useState(false);
  const [partnerBatches, setPartnerBatches] = useState([]);
  const [availableBatchesForPartner, setAvailableBatchesForPartner] = useState([]);
  const [selectedPartner, setSelectedPartner] = useState(null);
  const [isSyncing, setIsSyncing] = useState(false);
  const [partnerBatchSearch, setPartnerBatchSearch] = useState('');

  // ── Multi-select (paging + filters are handled by usePagedFilter above) ────
  const [selectedIds, setSelectedIds] = useState(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkBatchId, setBulkBatchId] = useState('');
  const [bulkNote, setBulkNote] = useState({ open: false, title: '', message: '' });

  const clearSelection = () => setSelectedIds(new Set());

  const [editFormData, setEditFormData] = useState({
    id: '',
    name: '',
    phone: '',
    password: '',
    role: '',
    assigned_batches: [],
    photo: ''
  });
  // Photo in the edit modal only. The grid/list never reads these. A picked
  // file is previewed from a local object URL and uploaded only on Save.
  const [editPhotoBusy, setEditPhotoBusy] = useState(false);
  const [editPhotoFile, setEditPhotoFile] = useState(null);
  const [editPhotoPreview, setEditPhotoPreview] = useState('');
  const [editPhotoError, setEditPhotoError] = useState('');
  const editPhotoUrl = useFileUrl(editFormData.photo || '');
  const editPhotoDisplay = editPhotoPreview || editPhotoUrl;

  // Release the previous local preview when it is replaced or the page unmounts.
  useEffect(() => () => {
    if (editPhotoPreview) URL.revokeObjectURL(editPhotoPreview);
  }, [editPhotoPreview]);

  const closeEditModal = () => {
    setShowEditModal(false);
    setEditPhotoFile(null);
    setEditPhotoPreview('');
    setEditPhotoError('');
  };

  const openPartnerBatchModal = async (user) => {
    setSelectedPartner(user);
    setShowPartnerBatchModal(true);
    setPartnerBatches([]);
    setPartnerBatchSearch('');

    try {
      const allRes = await api.get('/admin/batches-for-assignment');
      setAvailableBatchesForPartner(allRes.data.batches || []);

      const assignedRes = await api.get(`/admin/channel-partners/${user.id}/batches`);
      const assignedIds = (assignedRes.data.batches || []).map(b => b.id);
      setPartnerBatches(assignedIds);
    } catch (error) {
      console.error('Error fetching partner batches:', error);
      toast.error('Failed to load batch data');
    }
  };

  const handleSyncPartnerBatches = async () => {
    if (!selectedPartner || isSyncing) return;
    setIsSyncing(true);
    try {
      await api.put(`/admin/channel-partners/${selectedPartner.id}/batches/sync`, {
        batch_ids: partnerBatches
      });
      toast.success('Batch assignments updated successfully!');
      setShowPartnerBatchModal(false);
      fetchData();
    } catch (error) {
      console.error('Error syncing partner batches:', error);
      toast.error(error.response?.data?.error || 'Failed to update assignments');
    } finally {
      setIsSyncing(false);
    }
  };

  const fetchData = async () => {
    try {
      try {
        const usersRes = await api.get('/admin/users', { params: { with: 'metrics' } });
        setUsers(usersRes.data.users || []);
      } catch (err) {
        console.error('Error fetching users:', err);
        setUsers([]);
      }

      const [batchesRes, coursesRes, availableRes, demoRes] = await Promise.all([
        api.get('/batches').catch(() => ({ data: { batches: [] } })),
        api.get('/courses/public').catch(() => ({ data: { courses: [] } })),
        api.get('/admin/available-assignments').catch(() => ({ data: { languages: [] } })),
        api.get('/demo-requests').catch(() => ({ data: { requests: [] } }))
      ]);

      const allBatches = batchesRes.data.batches || [];
      setBatches(allBatches.filter(b => b.is_demo_batch !== true && b.status !== 'archived'));
      setCourses(coursesRes.data.courses || []);
      setAvailableLanguages(availableRes.data.languages || []);
      const approved = (demoRes.data.requests || []).filter(r => r.status === 'approved').length;
      setDemoCount(approved);
    } catch (error) {
      console.error('Error fetching data:', error);
      toast.error('Failed to load data');
    } finally {
      setLoading(false);
    }
  };


  useEffect(() => {
    fetchData();
  }, []);

  const handleCreateUser = async (e) => {
    e.preventDefault();
    if (isSubmitting) return;
    setIsSubmitting(true);
    try {
      const payload = { ...formData };
      if (formData.role !== 'sub_admin') delete payload.permissions;
      
      const res = await api.post('/admin/users', payload);
      const newUser = res.data.user;

      toast.success('User created successfully!');
      setShowCreateModal(false);
      
      const assignedBatchesToSync = formData.assigned_batches;
      setFormData(emptyUserForm());
      fetchData();

      if (newUser && newUser.role === 'channel_partner') {
        if (assignedBatchesToSync && assignedBatchesToSync.length > 0) {
          try {
            await api.put(`/admin/channel-partners/${newUser.id}/batches/sync`, {
              batch_ids: assignedBatchesToSync
            });
            toast.success('Partner batches assigned successfully!');
          } catch (syncErr) {
            console.error('Error syncing partner batches on creation:', syncErr);
            toast.error('User created, but batch assignment failed. Please assign manually.');
            openPartnerBatchModal(newUser);
          }
        }
      }
    } catch (error) {
      console.error('Error creating user:', error);
      toast.error(error.response?.data?.error || 'Failed to create user');
    } finally {
      setIsSubmitting(false);
    }
  };

  const openEditModal = async (user) => {
    // Never carry a preview from the previously edited user.
    setEditPhotoFile(null);
    setEditPhotoPreview('');
    setEditPhotoError('');
    setEditFormData({
      id: user.id,
      name: user.name || '',
      phone: user.phone || '',
      password: '',
      role: user.role || '',
      assigned_batches: [],
      photo: user.photo || ''
    });

    // The directory payload is deliberately lean, so the current photo comes
    // from the same endpoint the ID card uses. A failure only leaves the
    // initials placeholder in the modal.
    api.get(`/admin/users/${user.id}/id-card-data`)
      .then(({ data }) => {
        const photo = data?.student?.photo || data?.student?.avatar || '';
        setEditFormData((prev) => (
          String(prev.id) === String(user.id) ? { ...prev, photo } : prev
        ));
      })
      .catch(() => { /* initials remain as the fallback */ });

    if (user.role === 'channel_partner') {
      try {
        const res = await api.get(`/admin/channel-partners/${user.id}/batches`);
        const batchIds = (res.data.batches || []).map(b => b.id);
        setEditFormData(prev => ({ ...prev, assigned_batches: batchIds }));
      } catch (err) {
        console.error('Error fetching partner batches for edit:', err);
      }
    }

    if (availableBatchesForPartner.length === 0) {
      try {
        const res = await api.get('/admin/batches-for-assignment');
        setAvailableBatchesForPartner(res.data.batches || []);
      } catch (err) {
        console.error('Error fetching batches for assignment:', err);
      }
    }

    setShowEditModal(true);
  };

  const handleEditUser = async (e) => {
    e.preventDefault();
    if (isSubmitting) return;
    setIsSubmitting(true);
    try {
      const payload = {
        phone: editFormData.phone,
        password: editFormData.password || undefined
      };
      
      await api.put(`/admin/users/${editFormData.id}`, payload);

      if (editFormData.role === 'channel_partner') {
        await api.put(`/admin/channel-partners/${editFormData.id}/batches/sync`, {
          batch_ids: editFormData.assigned_batches
        });
      }

      toast.success('User updated successfully!');
      closeEditModal();
      fetchData();
    } catch (error) {
      console.error('Error updating user:', error);
      toast.error(error.response?.data?.error || 'Failed to update user');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleEditPhotoPick = (event) => {
    const file = event.target.files?.[0];
    // Reset so choosing the same file again still fires onChange.
    event.target.value = '';
    setEditPhotoError('');
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      setEditPhotoFile(null);
      setEditPhotoPreview('');
      setEditPhotoError('Choose an image file (JPG, PNG, WebP, GIF or BMP).');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      setEditPhotoFile(null);
      setEditPhotoPreview('');
      setEditPhotoError('Photo must be 5 MB or smaller.');
      return;
    }

    setEditPhotoFile(file);
    // Replacing the preview revokes the previous object URL in the cleanup effect.
    setEditPhotoPreview(URL.createObjectURL(file));
  };

  const handleEditPhotoSave = async () => {
    if (!editPhotoFile || !editFormData.id || editPhotoBusy) return;
    setEditPhotoBusy(true);
    setEditPhotoError('');
    try {
      const body = new FormData();
      body.append('photo', editPhotoFile);
      // No explicit Content-Type: axios lets the browser add the boundary.
      // See the note in StudentIDCardModal: the axios default JSON content type
      // must be cleared for a FormData upload to reach multer.
      const { data } = await api.post(`/admin/users/${editFormData.id}/photo`, body, {
        headers: { 'Content-Type': undefined },
      });
      setEditFormData((prev) => ({ ...prev, photo: data.photo }));
      setEditPhotoFile(null);
      setEditPhotoPreview('');
      toast.success('Photo updated');
    } catch (error) {
      console.error('Error updating user photo:', error);
      const message = error.response?.data?.error || 'Could not update the photo';
      setEditPhotoError(message);
      toast.error(message);
    } finally {
      setEditPhotoBusy(false);
    }
  };

  const handleEditPhotoDiscard = () => {
    setEditPhotoFile(null);
    setEditPhotoPreview('');
    setEditPhotoError('');
  };

  // Opening the form blanks it — but only on a real open. Two of this page's
  // entry points (the header button and the empty state) can both be reached
  // while the dialog is already showing, and an unconditional reset threw away
  // a half-typed account with no warning. The option list is fetched first so
  // the dialog never opens onto an empty course picker that fills itself in.
  const openCreateModal = async () => {
    if (!showCreateModal) setFormData(emptyUserForm());
    setShowCreateModal(true);

    try {
      const res = await api.get('/admin/batches-for-assignment');
      setAvailableBatchesForPartner(res.data.batches || []);
    } catch (err) {
      console.error('Error fetching batches for assignment:', err);
    }
  };

  const handleDeleteUser = async (userId) => {
    if (!(await confirm({
      title: 'Delete user',
      message: 'This removes the account and its access immediately. This cannot be undone.',
      confirmLabel: 'Delete user',
    }))) return;
    try {
      await api.delete(`/admin/users/${userId}`);
      setUsers(prev => prev.filter(u => u.id !== userId));
      toast.success('User deleted successfully!');
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to delete user');
    }
  };

  const openTeacherAssignModal = async (user) => {
    setSelectedUser(user);
    setShowTeacherAssignModal(true);
    setLoadingAssignments(true);
    setAssignmentLanguageId('');
    setSelectedLevelIds([]);
    setAssignFullLanguage(false);

    try {
      const response = await api.get(`/admin/teachers/${user.id}/assignments`);
      setTeacherAssignments(response.data.assignments || []);
    } catch (error) {
      console.error('Error fetching teacher assignments:', error);
      setTeacherAssignments([]);
    } finally {
      setLoadingAssignments(false);
    }
  };

  const handleAddTeacherAssignment = async () => {
    if (!selectedUser || !assignmentLanguageId) {
      toast.error('Please select a course');
      return;
    }
    // A sync endpoint is a replace, not an append: two of them racing produce
    // whatever the loser sent, which is how qualifications silently vanish.
    if (syncingAssignment) return;
    setSyncingAssignment(true);

    try {
      const res = await api.put(`/admin/teachers/${selectedUser.id}/assignments/sync`, {
        language_id: parseInt(assignmentLanguageId),
        level_ids: selectedLevelIds.map(id => parseInt(id)),
      });

      const { added, removed } = res.data;
      if (added === 0 && removed === 0) {
        toast.success('No changes — assignments already up to date');
      } else {
        const parts = [];
        if (added > 0) parts.push(`${added} sub-course${added > 1 ? 's' : ''} added`);
        if (removed > 0) parts.push(`${removed} sub-course${removed > 1 ? 's' : ''} removed`);
        toast.success(parts.join(', '));
      }

      setTeacherAssignments(res.data.assignments || []);
      setAssignmentLanguageId('');
      setSelectedLevelIds([]);
      setAssignFullLanguage(false);
    } catch (error) {
      console.error('Error syncing assignment:', error);
      toast.error(error.response?.data?.error || 'Failed to update assignment');
    } finally {
      setSyncingAssignment(false);
    }
  };

  const openPermissionsModal = (user) => {
    setPermissionsUser(user);
    const raw = user.permissions || {};
    const MODULES = ['users', 'batches', 'payments', 'recordings', 'demo_requests', 'courses'];
    const normalized = {};
    MODULES.forEach(key => {
      const val = raw[key];
      if (val === null || val === undefined || val === false) {
        normalized[key] = { read: false, write: false };
      } else if (val === true) {
        normalized[key] = { read: true, write: true };
      } else if (typeof val === 'object') {
        normalized[key] = { read: val.read !== false, write: val.write !== false };
      } else {
        normalized[key] = { read: true, write: true };
      }
    });
    const aVal = raw.announcements;
    const announcementsAccess =
      aVal === true ||
      (typeof aVal === 'object' && (aVal?.read === true || aVal?.write === true));
    normalized.announcements = announcementsAccess;
    setEditPermissions(normalized);
    setShowPermissionsModal(true);
  };

  const handleSavePermissions = async () => {
    if (!permissionsUser || savingPermissions) return;
    setSavingPermissions(true);
    try {
      await api.put(`/admin/users/${permissionsUser.id}`, { permissions: editPermissions });
      toast.success('Permissions updated!');
      setShowPermissionsModal(false);
      setPermissionsUser(null);
      fetchData();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to update permissions');
    } finally {
      setSavingPermissions(false);
    }
  };

  const selectedLanguageLevels = availableLanguages.find(l => l.language_id === parseInt(assignmentLanguageId))?.levels || [];
  const { canWrite } = usePermissions();

  const allPageSelected = pagedUsers.length > 0 && pagedUsers.every(u => selectedIds.has(u.id));
  const selectedUsers = filteredUsers.filter(u => selectedIds.has(u.id));

  // Reports a fan-out of per-user writes honestly: partial failure is named with
  // a count rather than swallowed, because these endpoints are per-record and a
  // 200-row selection will inevitably hit a few that the server rejects.
  const runBulk = async (label, usersToAct, worker) => {
    if (usersToAct.length === 0 || bulkBusy) return;
    setBulkBusy(true);
    try {
      const results = await Promise.allSettled(usersToAct.map(worker));
      const ok = results.filter(r => r.status === 'fulfilled').length;
      const failed = usersToAct.length - ok;
      const detail = failed ? ` · ${failed} failed` : '';
      if (ok) toast.success(`${label}: ${ok} of ${usersToAct.length}${detail}`);
      else toast.error(`${label} failed for all ${usersToAct.length} account(s)`);
      setSelectedIds(new Set());
      fetchData();
    } finally {
      setBulkBusy(false);
    }
  };

  const handleBulkDeactivate = async () => {
    const ok = await confirm({
      title: `Deactivate ${selectedUsers.length} account(s)?`,
      message: 'They are signed out and blocked from logging in for 30 days. This is reversible per account from the profile sheet.',
      confirmLabel: 'Deactivate',
    });
    if (!ok) return;
    await runBulk(
      'Deactivated',
      selectedUsers,
      (u) => api.post(`/admin/users/${u.id}/suspend`, { days: 30, reason: 'Bulk deactivation by administrator' }),
    );



  };

  const handleBulkAddToBatch = async () => {
    if (!bulkBatchId) return toast.error('Choose a batch first');
    await runBulk(
      'Enrolled',
      selectedUsers,
      (u) => api.post(`/batches/${bulkBatchId}/students`, { student_id: u.id }),
    );
  };

  const handleBulkSendNote = async () => {
    if (bulkBusy) return;
    const title = bulkNote.title.trim();
    const content = bulkNote.message.trim();
    if (!title || !content) return toast.error('Give the note a title and a message');

    // /announcements/admin-note is batch-scoped, so the selection is grouped by
    // the batch each student is actually in. Students with no batch cannot be
    // reached through this endpoint and are reported instead of silently skipped.
    const byBatch = new Map();
    const unreachable = [];
    selectedUsers.forEach((u) => {
      const batchIds = u.student_batch_ids || [];
      if (batchIds.length === 0) { unreachable.push(u); return; }
      const id = batchIds[0];
      if (!byBatch.has(id)) byBatch.set(id, []);
      byBatch.get(id).push(u.id);
    });

    if (byBatch.size === 0) {
      toast.error('None of the selected students belong to a batch, so there is nowhere to send this note.');
      return;
    }

    setBulkBusy(true);
    try {
      const results = await Promise.allSettled([...byBatch.entries()].map(([batchId, studentIds]) =>
        api.post('/announcements/admin-note', { batch_id: batchId, title, content, student_ids: studentIds })));
      const sent = results.filter(r => r.status === 'fulfilled').length;
      const reached = [...byBatch.values()].reduce((n, ids) => n + ids.length, 0);
      if (sent) toast.success(`Note sent to ${reached} student(s)${unreachable.length ? ` · ${unreachable.length} skipped (no batch)` : ''}`);
      else toast.error('Failed to send the note');
      setBulkNote({ open: false, title: '', message: '' });
      setSelectedIds(new Set());
    } finally {
      setBulkBusy(false);
    }
  };

  if (loading) {
    return (
      <DashboardLayout>
        <UsersLoadingView />
      </DashboardLayout>
    );
  }

  const normalizeLanguage = (lang) => {
    if (!lang) return null;
    const trimmed = lang.trim();
    return trimmed.charAt(0).toUpperCase() + trimmed.slice(1).toLowerCase();
  };
  
  const userLanguages = [...new Set(
    batches
      .map(b => normalizeLanguage(b.language))
      .filter(Boolean)
  )].sort();

  const filteredBatchesForDropdown = batches.filter(b => {
    if (filters.language) {
       const batchLang = normalizeLanguage(b.language);
       if (batchLang !== filters.language) return false;
    }
    return true;
  });

  const stats = {
    totalUsers: filteredUsers.length,
    students: filteredUsers.filter(u => u.role === 'student').length,
    teachers: filteredUsers.filter(u => u.role === 'teacher').length,
    admins: filteredUsers.filter(u => u.role === 'admin').length,
    suspended: filteredUsers.filter(u => u.is_suspended).length,
    demoTaken: demoCount,
  };

  // Row click → the person's story. Students get the academic peek; staff get
  // their teaching load, from the same endpoint and the same drawer shape.
  const openUserPeek = async (user) => {
    setPeek({ open: true, loading: true, error: null, data: null, row: user });
    try {
      const { data } = await api.get(`/admin/users/${user.id}/peek`);
      setPeek((prev) => (prev.row === user ? { ...prev, loading: false, data } : prev));
    } catch (err) {
      setPeek((prev) => (prev.row === user
        ? { ...prev, loading: false, error: err?.response?.data?.error || 'Could not load this account.' }
        : prev));
    }
  };

  const roleLabel = (role) => ({
    admin: 'Admin', sub_admin: 'Manager', teacher: 'Teacher', channel_partner: 'Partner', student: 'Student',
  }[role] || role);

  const userColumns = [
    {
      key: 'name',
      header: 'Account',
      sortable: true,
      render: (u) => (
        <IdentityCell
          name={u.name}
          secondary={u.email}
          seed={u.id}
          badge={<span className="text-micro font-mono uppercase tracking-wider text-ink-4">{roleLabel(u.role)}</span>}
        />
      ),
    },
    {
      key: 'contact',
      header: 'Phone',
      width: 130,
      render: (u) => <span className="text-fine text-ink-2 font-mono">{u.phone || '—'}</span>,
    },
    {
      key: 'batches',
      header: 'Batches',
      width: 90,
      hideBelow: '2xl',
      align: 'center',
      render: (u) => {
        const n = (u.student_batch_ids?.length || 0) + (u.teacher_batch_ids?.length || 0);
        return <span className="text-fine tabular-nums text-ink-2">{n || '—'}</span>;
      },
    },
    {
      key: 'attendance',
      header: 'Attendance',
      width: 120,
      sortable: true,
      render: (u) => (u.role === 'student'
        ? <MetricCell value={u.metrics?.attendance_pct ?? null} unit="%" bar toneName="ok" hint={u.metrics?.classes_applicable ? `${u.metrics.classes_attended}/${u.metrics.classes_applicable}` : 'No classes'} />
        : <span className="text-fine text-ink-4">—</span>),
    },
    {
      key: 'dues',
      header: 'Outstanding',
      width: 110,
      render: (u) => (u.role === 'student'
        ? <MetricCell value={u.metrics?.dues ?? 0} unit="₹" toneName={(u.metrics?.dues || 0) > 0 ? 'warn' : 'ok'} />
        : <span className="text-fine text-ink-4">—</span>),
    },
    {
      key: 'last_active',
      header: 'Last active',
      width: 110,
      hideBelow: 'xl',
      render: (u) => <DateCell value={u.metrics?.last_active ?? null} empty="—" />,
    },
    {
      key: 'status',
      header: 'Status',
      width: 110,
      render: (u) => (
        <StatusCell
          label={u.is_suspended ? 'Suspended' : 'Active'}
          toneName={u.is_suspended ? 'warn' : 'ok'}
        />
      ),
    },
    {
      key: 'actions',
      header: '',
      align: 'right',
      width: 120,
      render: (u) => (
        <div className="inline-flex items-center justify-end gap-1" onClick={(e) => e.stopPropagation()}>
          <Button size="xs" variant="secondary" onClick={() => setProfileUserId(u.id)}>Profile</Button>
          <SendEmailButton userId={u.id} iconOnly title="Email this user in one click" />
          {canWrite('users') && u.role !== 'admin' && (
            <Tooltip label={`Delete ${u.name}`}>
              <button
                onClick={() => handleDeleteUser(u.id)}
                aria-label={`Delete ${u.name}`}
                className="p-1.5 text-ink-3 hover:text-bad hover:bg-bad-tint active:bg-bad-tint rounded-ctrl transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-bad/40"
              >
                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                </svg>
              </button>
            </Tooltip>
          )}
        </div>
      ),
    },
  ];
  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Header (§4.7 rhythm) */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div className="min-w-0">
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">Directory & Access</p>
            <h1 className="text-page-title font-bold text-ink font-display break-words">User Directory</h1>
            <p className="text-body-sm text-ink-3 mt-1">Manage permissions, student profiles, teacher rosters, and accounts</p>
          </div>
          {canWrite('users') && (
            <div className="flex flex-wrap items-center gap-2 sm:justify-end shrink-0">
              <Button onClick={() => setShowBulkImport(true)} size="sm" variant="secondary">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-8l-4-4m0 0L8 8m4-4v12" />
                </svg>
                Bulk Import CSV
              </Button>
              <Button onClick={openCreateModal} size="sm">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2.5">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
                </svg>
                Add User
              </Button>
            </div>
          )}
        </div>

        {/* Main Grid: Left = Filters + Users, Right = Summary */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-8 space-y-4">
            {/* Filter Card */}
            <Card className="p-4 space-y-3.5">
              {/* Role Segmented Pill Bar */}
              <div>
                <p id="users-role-label" className="text-[10px] font-mono uppercase tracking-[0.14em] text-ink-4 mb-1.5">Filter Role</p>
                <div role="group" aria-labelledby="users-role-label" className="flex flex-wrap gap-1.5 p-1 bg-slab border border-hair rounded-card sm:rounded-full">
                  {[
                    { value: '', label: 'All Roles' },
                    { value: 'admin', label: 'Admins' },
                    { value: 'student', label: 'Students' },
                    { value: 'teacher', label: 'Teachers' },
                    { value: 'sub_admin', label: 'Managers' },
                    { value: 'channel_partner', label: 'Partners' },
                  ].map(({ value, label }) => {
                    const active = filters.role === value;
                    return (
                      <button
                        key={value || 'all'}
                        type="button"
                        onClick={() => applyFilters({ role: value })}
                        aria-pressed={active}
                        className={`px-3 py-1.5 rounded-full text-xs font-semibold transition-colors duration-150 cursor-pointer active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 ${
                          active
                            ? 'bg-card text-ink shadow-e-card'
                            : 'text-ink-3 hover:text-ink hover:bg-card/60'
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Dropdowns + Search */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-3 border-t border-hair">
                <Select
                  size="sm"
                  aria-label="Filter by status"
                  value={filters.status}
                  onChange={(e) => applyFilters({ status: e.target.value })}
                  options={[
                    { value: '', label: 'All Status' },
                    { value: 'active', label: 'Active' },
                    { value: 'suspended', label: 'Suspended' },
                  ]}
                />

                <Select
                  size="sm"
                  aria-label="Filter by course"
                  value={filters.language}
                  onChange={(e) => applyFilters({ language: e.target.value, batch: '' })}
                  options={[
                    { value: '', label: 'All Courses' },
                    ...userLanguages.map(lang => ({ value: lang, label: lang })),
                  ]}
                />

                <Select
                  size="sm"
                  aria-label="Filter by batch"
                  value={filters.batch}
                  onChange={(e) => applyFilters({ batch: e.target.value })}
                >
                  <option value="">All Batches</option>
                  {filteredBatchesForDropdown.length > 0 && (
                    <optgroup label="Regular Batches">
                      {filteredBatchesForDropdown.map(batch => (
                        <option key={batch.id} value={batch.id}>
                          {batch.name} ({batch.language} {batch.level})
                        </option>
                      ))}
                    </optgroup>
                  )}
                </Select>
              </div>

              {/* Search */}
              <div className="relative">
                <label htmlFor="users-filter-search" className="sr-only">Search users by name or email</label>
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-3">
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth="2">
                    <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                  </svg>
                </span>
                <input
                  id="users-filter-search"
                  type="search"
                  value={filters.search}
                  onChange={e => applyFilters({ search: e.target.value })}
                  placeholder="Search user by name or email…"
                  className="w-full h-9 pl-9 pr-4 text-xs rounded-ctrl border border-hair bg-card text-ink placeholder:text-ink-4 focus:outline-none focus:border-acc focus:ring-2 focus:ring-acc-tint"
                />
              </div>

              {/* Active filters summary */}
              {(filters.role || filters.status || filters.language || filters.batch || filters.search) && (
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs text-ink-3 pt-1">
                  <span aria-live="polite">
                    Showing {from}–{to} of {filteredUsers.length} user{filteredUsers.length !== 1 ? 's' : ''} (A–Z)
                  </span>
                  <button
                    onClick={() => { resetFilters(); clearSelection(); }}
                    className="text-bad hover:text-bad-ink active:opacity-70 font-semibold rounded-ctrl px-1 py-0.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-bad/40 transition-colors cursor-pointer"
                  >
                    Clear filters
                  </button>
                </div>
              )}
            </Card>

            {/* Bulk action bar — appears only while rows are selected */}
            <BulkActionBar
              count={selectedIds.size}
              unit={selectedIds.size === 1 ? 'account' : 'accounts'}
              busy={bulkBusy}
              onClear={clearSelection}
            >
              <div className="w-44 shrink-0">
                <Select
                  size="sm"
                  aria-label="Batch to enroll the selected accounts into"
                  value={bulkBatchId}
                  onChange={(e) => setBulkBatchId(e.target.value)}
                  options={[
                    { value: '', label: 'Add to batch…' },
                    ...batches.map(b => ({ value: b.id, label: b.name })),
                  ]}
                />
              </div>
              <Button size="xs" variant="secondary" disabled={!bulkBatchId} onClick={handleBulkAddToBatch}>
                Enroll
              </Button>
              <Button size="xs" variant="secondary" onClick={() => setBulkNote({ open: true, title: '', message: '' })}>
                Send note
              </Button>
              {canWrite('users') && (
                <Button size="xs" variant="danger" onClick={handleBulkDeactivate}>
                  Deactivate
                </Button>
              )}
            </BulkActionBar>

            {/* Select every row on the current page */}
            {pagedUsers.length > 0 && (
              <label className="flex items-center gap-2 px-1 text-micro font-semibold text-ink-3 cursor-pointer select-none">
                <BulkRowCheckbox
                  checked={allPageSelected}
                  onChange={(on) => {
                    const next = new Set(selectedIds);
                    pagedUsers.forEach(u => (on ? next.add(u.id) : next.delete(u.id)));
                    setSelectedIds(next);
                  }}
                  label={`Select all ${pagedUsers.length} user${pagedUsers.length === 1 ? '' : 's'} on this page`}
                />
                Select all on this page
              </label>
            )}

            {/* Users List */}
            <div className="space-y-2.5">
              <DataGrid
                ariaLabel="Institute accounts"
                columns={userColumns}
                rows={pagedUsers}
                rowKey="id"
                pagination={{
                  page,
                  per_page: pageSize,
                  total: filteredUsers.length,
                  total_pages: Math.max(1, Math.ceil(filteredUsers.length / pageSize)),
                }}
                onPage={setPage}
                onRowClick={openUserPeek}
                selectable
                selected={selectedIds}
                onSelectionChange={setSelectedIds}
                mobilePrimary={(u) => (
                  <div className="flex items-center justify-between gap-3">
                    <IdentityCell name={u.name} secondary={u.email} seed={u.id} />
                    <StatusCell label={u.is_suspended ? 'Suspended' : roleLabel(u.role)} toneName={u.is_suspended ? 'warn' : 'ok'} />
                  </div>
                )}
                mobileMeta={(u) => (
                  <div className="grid grid-cols-2 gap-2">
                    <MetricCell value={u.metrics?.attendance_pct ?? null} unit="%" bar toneName="ok" hint="Attendance" />
                    <MetricCell value={u.metrics?.dues ?? null} unit="₹" toneName={(u.metrics?.dues || 0) > 0 ? 'warn' : 'ok'} hint="Outstanding" />
                  </div>
                )}
                empty={
                  <EmptyState
                    icon={UsersIcon}
                    title="No users found"
                    helper="No users match the current filters. Try widening or clearing the filters."
                    action={
                      (filters.role || filters.status || filters.language || filters.batch || filters.search) ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() => { resetFilters(); clearSelection(); }}
                        >
                          Clear filters
                        </Button>
                      ) : canWrite('users') ? (
                        <Button size="sm" onClick={openCreateModal}>Add User</Button>
                      ) : null
                    }
                  />
                }
              />
            </div>
          </div>

          {/* Right Summary Sidebar */}
          <div className="lg:col-span-4 space-y-4">
            <Card className="p-4">
              <h2 className="text-h5 font-semibold mb-3 text-ink font-display">User Statistics</h2>
              <div className="space-y-0 divide-y divide-hair">
                {[
                  { label: 'Users in View', value: stats.totalUsers },
                  { label: 'Total Students', value: stats.students },
                  { label: 'Total Teachers', value: stats.teachers },
                  { label: 'Administrators', value: stats.admins },
                  { label: 'Suspended Users', value: stats.suspended },
                  { label: 'Demos Conducted', value: stats.demoTaken },
                ].map((row, idx) => (
                  <div key={idx} className="flex justify-between items-center gap-3 py-2.5">
                    <span className="text-xs text-ink-3">{row.label}</span>
                    <span className="text-xs font-semibold text-ink font-mono tabular-nums">{row.value}</span>
                  </div>
                ))}
              </div>
              <div className="mt-3 pt-3 border-t border-hair">
                <Button className="w-full" size="xs" variant="ghost" onClick={() => navigate('/admin/batches')}>
                  Cohort Batches
                </Button>
              </div>
            </Card>
          </div>
        </div>

        {/* ── Create User Modal ── */}
        <Modal
          open={showCreateModal}
          onClose={() => setShowCreateModal(false)}
          title="Add New User"
          subtitle="Create credentials and configure permissions"
          size={formData.role === 'sub_admin' || formData.role === 'channel_partner' ? 'lg' : 'sm'}
        >
          <form onSubmit={handleCreateUser} className="space-y-3.5">
            <Input
              label="Full Name"
              required
              size="sm"
              value={formData.name}
              onChange={e => setFormData({ ...formData, name: e.target.value })}
              placeholder="John Doe"
            />
            <Input
              label="Email Address"
              type="email"
              required
              size="sm"
              value={formData.email}
              onChange={e => setFormData({ ...formData, email: e.target.value })}
              placeholder="user@example.com"
            />
            <Input
              label="Phone Number (optional)"
              type="tel"
              size="sm"
              value={formData.phone}
              onChange={e => setFormData({ ...formData, phone: e.target.value })}
              placeholder="+91 98765 43210"
            />
            {/* `Input` owns the reveal toggle: the hand-rolled one here was
                `tabIndex={-1}` with no accessible name, so a keyboard user
                could neither reach it nor tell what it did. */}
            <Input
              label="Initial Password"
              type="password"
              required
              size="sm"
              value={formData.password}
              onChange={e => setFormData({ ...formData, password: e.target.value })}
              placeholder="Min 6 characters"
            />
            <Select
              label="Role"
              size="sm"
              value={formData.role}
              onChange={e => setFormData({ ...formData, role: e.target.value })}
              options={[
                { value: 'student', label: 'Student' },
                { value: 'teacher', label: 'Teacher' },
                ...(currentUser?.role === 'admin'
                  ? [
                      { value: 'sub_admin', label: 'Manager (Sub-Admin)' },
                      { value: 'channel_partner', label: 'Channel Partner' },
                    ]
                  : []),
              ]}
            />

            {formData.role === 'sub_admin' && (
              <div className="p-3.5 bg-inset border border-hair rounded-ctrl space-y-2.5">
                <p className="text-xs font-bold text-ink">Manager Permissions</p>
                <p className="text-micro text-ink-3">
                  Leave everything off to start from the safe default. Money, security and settings are
                  deliberately not granted unless you grant them.
                </p>
                <PermissionMatrix
                  value={formData.permissions || {}}
                  onChange={(next) => setFormData({ ...formData, permissions: next })}
                  catalogue={permissionCatalogue}
                />
              </div>
            )}

            <div className="flex gap-2.5 pt-2">
              <Button type="submit" size="sm" className="flex-1" loading={isSubmitting}>Create User</Button>
              <Button type="button" size="sm" variant="secondary" className="flex-1" onClick={() => setShowCreateModal(false)}>Cancel</Button>
            </div>
          </form>
        </Modal>

        {/* ── Edit User Modal ── */}
        <Modal
          open={showEditModal}
          onClose={closeEditModal}
          title={`Edit ${editFormData.name}`}
          subtitle="Update contact phone and credentials"
          size="sm"
          footer={
            <div className="flex gap-2.5">
              <Button type="submit" form="edit-user-form" size="sm" className="flex-1" loading={isSubmitting}>
                Save Changes
              </Button>
              <Button type="button" size="sm" variant="secondary" className="flex-1" onClick={closeEditModal}>
                Cancel
              </Button>
            </div>
          }
        >
          <form id="edit-user-form" onSubmit={handleEditUser} className="space-y-3.5">
            <div className="rounded-inner border border-hair bg-inset p-3">
              <div className="flex items-center gap-3">
                <div className="flex h-16 w-16 shrink-0 items-center justify-center overflow-hidden rounded-inner border border-hair bg-card">
                  {editPhotoDisplay ? (
                    <img
                      src={editPhotoDisplay}
                      alt={editFormData.name ? `${editFormData.name} photo` : 'Profile photo'}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <span className="text-lg font-semibold text-ink-4">
                      {editFormData.name ? editFormData.name.trim().charAt(0).toUpperCase() : '?'}
                    </span>
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-xs font-semibold text-ink-2">Profile photo</p>
                  <p className="mt-0.5 text-micro text-ink-4">
                    JPG, PNG, WebP, GIF or BMP · max 5 MB. Shown on the student ID card.
                  </p>
                </div>
              </div>

              {/* A real local file chooser: pick → preview above → Save.
                  The button face comes from the `input[type='file']` rules in
                  index.css — fighting them with `file:` utilities is how this
                  control ended up a different shape from every other control. */}
              <input
                id="edit-user-photo-input"
                type="file"
                accept="image/*"
                onChange={handleEditPhotoPick}
                disabled={editPhotoBusy}
                aria-label="Choose student photo"
                className="mt-2.5 block w-full text-fine text-ink-3"
              />
              {editPhotoError && (
                <p role="alert" className="mt-1.5 text-micro font-semibold text-bad-ink">
                  {editPhotoError}
                </p>
              )}
              <div className="mt-2 flex items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  onClick={handleEditPhotoSave}
                  disabled={!editPhotoFile}
                  loading={editPhotoBusy}
                >
                  Save photo
                </Button>
                {editPhotoFile && (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    onClick={handleEditPhotoDiscard}
                    disabled={editPhotoBusy}
                  >
                    Cancel
                  </Button>
                )}
              </div>
            </div>
            <Input
              label="Phone Number"
              type="tel"
              size="sm"
              value={editFormData.phone}
              onChange={e => setEditFormData({ ...editFormData, phone: e.target.value })}
              placeholder="+91 98765 43210"
            />
            <Input
              label="New Password"
              hint="Leave blank to keep the current password."
              type="password"
              size="sm"
              value={editFormData.password}
              onChange={e => setEditFormData({ ...editFormData, password: e.target.value })}
              placeholder="New password"
            />
          </form>
        </Modal>

        {/* ── Teacher Assignment Modal ── */}
        <Modal
          open={showTeacherAssignModal && !!selectedUser}
          onClose={() => setShowTeacherAssignModal(false)}
          title={`Assign Courses & Sub-Courses — ${selectedUser?.name}`}
          subtitle="Assign certified courses and sub-course proficiencies"
          size="md"
        >
          <div className="space-y-4">
            <div>
              <p className="text-xs font-bold text-ink mb-2">Current Qualifications</p>
              {loadingAssignments ? (
                <p className="text-xs text-ink-4">Loading courses...</p>
              ) : teacherAssignments.length === 0 ? (
                <p className="text-xs text-ink-4">No course assignments yet.</p>
              ) : (
                <div className="flex flex-wrap gap-1.5">
                  {teacherAssignments.map(a => (
                    <Badge key={a.id} variant="accent">
                      {a.language_name} {a.level ? `(${a.level})` : '• All Sub-Courses'}
                    </Badge>
                  ))}
                </div>
              )}
            </div>

            <div className="border-t border-hair pt-3 space-y-3">
              <div>
                <p className="mb-1.5 text-label-sm font-semibold text-ink-2">Course</p>
                {availableLanguages.length === 0 ? (
                  <p className="text-xs text-ink-4">No courses available. Add courses in the Courses page first.</p>
                ) : (
                  <Select
                    size="sm"
                    aria-label="Course to assign"
                    value={assignmentLanguageId}
                    onChange={e => {
                      const newLangId = e.target.value;
                      setAssignmentLanguageId(newLangId);
                      if (newLangId) {
                        const langId = parseInt(newLangId);
                        const alreadyAssigned = teacherAssignments
                          .filter(a => a.language_id === langId && a.level_id)
                          .map(a => String(a.level_id));
                        setSelectedLevelIds(alreadyAssigned);
                      } else {
                        setSelectedLevelIds([]);
                      }
                    }}
                  >
                    <option value="">Choose a course...</option>
                    {availableLanguages.map(lang => (
                      <option key={lang.language_id} value={lang.language_id}>
                        {lang.language_icon} {lang.language_name}
                      </option>
                    ))}
                  </Select>
                )}
              </div>

              {assignmentLanguageId && (
                <fieldset>
                  <legend className="mb-1.5 text-label-sm font-semibold text-ink-2">Sub-Courses</legend>
                  <div className="grid grid-cols-2 gap-2">
                    {selectedLanguageLevels.map(lv => {
                      const checked = selectedLevelIds.includes(String(lv.id));
                      return (
                        <Checkbox
                          key={lv.id}
                          checked={checked}
                          onChange={e => {
                            setSelectedLevelIds(prev =>
                              e.target.checked
                                ? [...prev, String(lv.id)]
                                : prev.filter(id => id !== String(lv.id))
                            );
                          }}
                          className={`p-2.5 rounded-ctrl border transition-colors duration-120 ease-soft ${
                            checked ? 'bg-acc-tint border-acc-hair text-acc-ink' : 'border-hair bg-card text-ink-2'
                          }`}
                          label={<span className="font-semibold">{lv.level}</span>}
                        />
                      );
                    })}
                  </div>
                </fieldset>
              )}
            </div>

            <div className="flex gap-2.5 pt-2">
              <Button
                size="sm"
                className="flex-1"
                onClick={handleAddTeacherAssignment}
                disabled={!assignmentLanguageId}
                loading={syncingAssignment}
              >
                Sync Qualifications
              </Button>
              <Button size="sm" variant="secondary" className="flex-1" onClick={() => setShowTeacherAssignModal(false)}>Close</Button>
            </div>
          </div>
        </Modal>

        {/* ── Sub-Admin Permissions Modal ── */}
        <Modal
          open={showPermissionsModal && !!permissionsUser}
          onClose={() => setShowPermissionsModal(false)}
          title={`Manager Permissions — ${permissionsUser?.name}`}
          subtitle="Configure module-level read/write permissions"
          size="md"
        >
          <div className="space-y-2.5">
            <PermissionMatrix
              value={editPermissions}
              onChange={setEditPermissions}
              catalogue={permissionCatalogue}
            />

            <div className="flex gap-2.5 pt-3">
              <Button size="sm" className="flex-1" onClick={handleSavePermissions} loading={savingPermissions}>Save Permissions</Button>
              <Button size="sm" variant="secondary" className="flex-1" onClick={() => setShowPermissionsModal(false)}>Cancel</Button>
            </div>
          </div>
        </Modal>

        {/* ── Bulk Note Modal ── */}
        <Modal
          open={bulkNote.open}
          onClose={() => setBulkNote({ open: false, title: '', message: '' })}
          title="Send a note to selected students"
          subtitle={`Delivered as an in-app announcement to ${selectedIds.size} account(s) within their batch`}
          size="md"
        >
          <div className="space-y-3">
            <Input
              label="Title"
              value={bulkNote.title}
              onChange={(e) => setBulkNote(n => ({ ...n, title: e.target.value }))}
              placeholder="e.g. Missing class on Monday"
            />
            <Textarea
              label="Message"
              rows={5}
              value={bulkNote.message}
              onChange={(e) => setBulkNote(n => ({ ...n, message: e.target.value }))}
              placeholder="Write the note the students will see."
            />
            <div className="flex gap-2.5 pt-1">
              <Button size="sm" className="flex-1" onClick={handleBulkSendNote} loading={bulkBusy}>
                {`Send to ${selectedIds.size}`}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => setBulkNote({ open: false, title: '', message: '' })}>
                Cancel
              </Button>
            </div>
          </div>
        </Modal>

        {/* ── Partner Batches Modal ── */}
        <Modal
          open={showPartnerBatchModal && !!selectedPartner}
          onClose={() => setShowPartnerBatchModal(false)}
          title={`Assign Batches — ${selectedPartner?.name}`}
          subtitle="Select cohort batches visible to this channel partner"
          size="md"
        >
          <div className="space-y-3">
            <Input
              size="sm"
              aria-label="Search batches"
              placeholder="Search batches..."
              value={partnerBatchSearch}
              onChange={e => setPartnerBatchSearch(e.target.value)}
            />
            {/* No inner `max-h-… overflow-y-auto` here: the Modal body is the
                scroller, and a capped list inside it gave the dialog a second
                scrollbar inside the first. */}
            <div className="space-y-1.5">
              {availableBatchesForPartner.filter(b => {
                if (!partnerBatchSearch) return true;
                const q = partnerBatchSearch.toLowerCase();
                return (b.name || '').toLowerCase().includes(q) || (b.language || '').toLowerCase().includes(q);
              }).map(batch => (
                <Checkbox
                  key={batch.id}
                  className="w-full p-2.5 rounded-ctrl hover:bg-inset border border-hair transition-colors duration-120 ease-soft"
                  checked={partnerBatches.includes(batch.id)}
                  onChange={e => {
                    if (e.target.checked) {
                      setPartnerBatches([...partnerBatches, batch.id]);
                    } else {
                      setPartnerBatches(partnerBatches.filter(id => id !== batch.id));
                    }
                  }}
                  label={<span className="min-w-0 block font-semibold text-ink truncate">{batch.name}</span>}
                  helper={`${batch.language || ''} ${batch.level || ''}`.trim() || 'No course set'}
                />
              ))}
            </div>
            <div className="flex gap-2.5 pt-2">
              <Button size="sm" className="flex-1" onClick={handleSyncPartnerBatches} loading={isSyncing}>
                Update Assignments
              </Button>
              <Button size="sm" variant="secondary" className="flex-1" onClick={() => setShowPartnerBatchModal(false)}>Cancel</Button>
            </div>
          </div>
        </Modal>

        {/* ── Student Profile Modal ── */}
        {profileUserId && (
          <StudentProfileModal
            userId={profileUserId}
            onClose={() => setProfileUserId(null)}
          />
        )}

        {/* ── Bulk Student Import Modal ── */}
        <BulkStudentImportModal
          open={showBulkImport}
          onClose={() => setShowBulkImport(false)}
          onImportSuccess={fetchData}
          batches={batches}
        />

        {/* Row click → the account's story, from the same grid. */}
        <RecordDrawer
          open={peek.open}
          onClose={() => setPeek((prev) => ({ ...prev, open: false }))}
          loading={peek.loading}
          error={peek.error}
          data={peek.data}
          onRetry={peek.row ? () => openUserPeek(peek.row) : undefined}
          actions={peek.row ? (
            <>
              <Button size="sm" onClick={() => { setPeek((p) => ({ ...p, open: false })); setProfileUserId(peek.row.id); }}>
                Open profile
              </Button>
              {canWrite('users') && peek.row.role !== 'admin' && (
                <Button size="sm" variant="secondary" onClick={() => { setPeek((p) => ({ ...p, open: false })); openEditModal(peek.row); }}>
                  Edit account
                </Button>
              )}
              {peek.row.role === 'teacher' && canWrite('users') && (
                <Button size="sm" variant="outline" onClick={() => { setPeek((p) => ({ ...p, open: false })); openTeacherAssignModal(peek.row); }}>
                  Assign courses
                </Button>
              )}
              {peek.row.role === 'sub_admin' && currentUser?.role === 'admin' && (
                <Button size="sm" variant="outline" onClick={() => { setPeek((p) => ({ ...p, open: false })); openPermissionsModal(peek.row); }}>
                  Permissions
                </Button>
              )}
              {peek.row.role === 'channel_partner' && canWrite('users') && (
                <Button size="sm" variant="outline" onClick={() => { setPeek((p) => ({ ...p, open: false })); openPartnerBatchModal(peek.row); }}>
                  Batches
                </Button>
              )}
              {canWrite('users') && peek.row.role !== 'admin' && (
                <Button
                  size="sm"
                  variant="danger"
                  onClick={() => { setPeek((p) => ({ ...p, open: false })); handleDeleteUser(peek.row.id); }}
                >
                  Delete
                </Button>
              )}
            </>
          ) : null}
        />
      </div>
    </DashboardLayout>
  );
}