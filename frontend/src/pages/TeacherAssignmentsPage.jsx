import PageShell from '../components/PageShell';
import { useState, useEffect, useRef } from 'react';
import toast from 'react-hot-toast';
import { Trash2 } from 'lucide-react';
import Card from '../components/Card';
import Button from '../components/Button';
import Modal from '../components/Modal';
import EmptyState from '../components/EmptyState';
import StatBand from '../components/StatBand';
import { SkeletonListPage, SkeletonLine } from '../components/Skeleton';
import { NoteIcon, ArrowUpTrayIcon, DocumentIcon } from '../components/Icon';
import Input from '../components/Input';
import Select from '../components/ui/Select';
import Textarea from '../components/ui/Textarea';
import Tooltip from '../components/ui/Tooltip';
import api from '../services/api';
import { useAuthStore } from '../stores/authStore';
import { fileUrl, signedFileUrl, useFileUrl } from '../utils/fileUrl';

function SignedTeacherThumb({ src, alt, className }) {
  const signed = useFileUrl(src);
  if (!signed) {
    return <div className="w-full h-full flex items-center justify-center text-micro text-ink-4">Loading…</div>;
  }
  return <img src={signed} alt={alt} className={className} />;
}
import { useConfirm } from '../hooks/useConfirm';

export default function TeacherAssignmentsPage({ embedded = false } = {}) {
  const confirm = useConfirm();
  const user = useAuthStore((state) => state.user);
  const [assignments, setAssignments] = useState([]);
  const [batches, setBatches] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [editingAssignment, setEditingAssignment] = useState(null);
  const [selectedAssignment, setSelectedAssignment] = useState(null);
  const [submissions, setSubmissions] = useState([]);
  const [loadingSubmissions, setLoadingSubmissions] = useState(false);
  const [gradingSubmission, setGradingSubmission] = useState(null);
  // Grading drafts keyed by submission id. This used to be one `gradeForm`
  // object that every close and Escape wiped, so a teacher who tapped the wrong
  // row lost the marks they had just typed on the right one. Lifted into a map
  // so a draft belongs to its paper, not to whichever modal is open. Modal's
  // own discard prompt still guards the explicit close — no second confirm.
  const [gradeDrafts, setGradeDrafts] = useState({});
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [assignmentFile, setAssignmentFile] = useState(null);
  const [editFile, setEditFile] = useState(null);
  const [batchFilter, setBatchFilter] = useState('all');
  const [previewUrl, setPreviewUrl] = useState(null);
  const [previewType, setPreviewType] = useState(null);
  const fileInputRef = useRef(null);
  const editFileInputRef = useRef(null);
  const [formData, setFormData] = useState({
    batch_id: '',
    title: '',
    description: '',
    due_date: '',
    points: 100
  });

  // `fetchData`/`fetchMeetings` set state, so they are re-created on every
  // render and cannot be listed as dependencies (the effect would re-run on
  // every render). They also cannot be wrapped in useCallback: the React
  // Compiler rejects memoising a state writer. The dependency sets below are
  // the intended trigger points.
  useEffect(() => {
    if (user) fetchData();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  async function fetchData() {
    try {
      if (!user?.id) { setLoading(false); return; }
      const [assignmentsRes, batchesRes] = await Promise.all([
        api.get('/assignments/teacher-assignments').catch(() => ({ data: { assignments: [] } })),
        api.get(`/batches/teacher/${user.id}/batches`).catch(() => ({ data: { batches: [] } })),
      ]);
      setAssignments(assignmentsRes.data.assignments || []);
      setBatches(batchesRes.data.batches || []);
    } catch {
      toast.error('Failed to load data');
    } finally {
      setLoading(false);
    }
  }

  const resetForm = () => {
    setFormData({
      batch_id: '',
      title: '',
      description: '',
      due_date: '',
      points: 100
    });
    setAssignmentFile(null);
    setEditFile(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
    if (editFileInputRef.current) editFileInputRef.current.value = '';
  };

  // What the grading dialog shows: the teacher's unsaved draft for this paper if
  // there is one, otherwise the marks already on the record.
  const blankGrade = { grade: '', feedback: '', letter_grade: '' };
  const gradeDraftFor = (submission) => {
    if (!submission) return blankGrade;
    const saved = gradeDrafts[String(submission.id)];
    if (saved) return saved;
    return {
      grade: submission.grade !== null && submission.grade !== undefined ? String(submission.grade) : '',
      feedback: submission.feedback || '',
      letter_grade: submission.letter_grade || '',
    };
  };
  const setGradeDraft = (submission, patch) => {
    if (!submission) return;
    const key = String(submission.id);
    setGradeDrafts((prev) => ({
      ...prev,
      [key]: { ...(prev[key] || gradeDraftFor(submission)), ...patch },
    }));
  };
  const clearGradeDraft = (submission) => {
    if (!submission) return;
    const key = String(submission.id);
    setGradeDrafts((prev) => {
      if (!(key in prev)) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handleCreateAssignment = async (e) => {
    e.preventDefault();
    if (isSubmitting) return;
    setIsSubmitting(true);
    try {
      if (assignmentFile) {
        const fData = new FormData();
        fData.append('batch_id', formData.batch_id);
        fData.append('title', formData.title);
        fData.append('description', formData.description);
        fData.append('due_date', formData.due_date);
        fData.append('points', formData.points);
        fData.append('file', assignmentFile);
        await api.post('/assignments', fData, {
          headers: { 'Content-Type': 'multipart/form-data' }
        });
      } else {
        await api.post('/assignments', formData);
      }
      toast.success('Assignment created!');
      setShowCreateModal(false);
      resetForm();
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to create assignment');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleEditAssignment = async (e) => {
    e.preventDefault();
    if (isSubmitting) return;
    setIsSubmitting(true);
    try {
      if (editFile) {
        const fData = new FormData();
        fData.append('title', formData.title);
        fData.append('description', formData.description);
        fData.append('due_date', formData.due_date);
        fData.append('points', formData.points);
        fData.append('file', editFile);
        await api.put(`/assignments/${editingAssignment.id}`, fData, {
          headers: { 'Content-Type': 'multipart/form-data' }
        });
      } else {
        await api.put(`/assignments/${editingAssignment.id}`, formData);
      }
      toast.success('Assignment updated!');
      setEditingAssignment(null);
      resetForm();
      fetchData();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to update assignment');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleDeleteAssignment = async (assignment) => {
    if (!(await confirm({ title: 'Delete Assignment?', message: `Delete assignment "${assignment.title}"?`, confirmLabel: 'Delete', tone: 'danger' }))) return;
    try {
      await api.delete(`/assignments/${assignment.id}`);
      toast.success('Assignment deleted');
      fetchData();
    } catch {
      toast.error('Failed to delete assignment');
    }
  };

  const openEditModal = (assignment) => {
    setEditingAssignment(assignment);
    const dueDateStr = assignment.due_date ? new Date(assignment.due_date).toISOString().slice(0, 16) : '';
    setFormData({
      batch_id: assignment.batch_id,
      title: assignment.title,
      description: assignment.description,
      due_date: dueDateStr,
      points: assignment.points || 100
    });
  };

  // A stable queue order. The server returns submissions in whatever sequence its
  // join produced, so re-sorting here is the only thing that keeps the paper a
  // teacher is on from moving when the list is patched after a save.
  const byStudentName = (a, b) =>
    String(a.student_name || '').localeCompare(String(b.student_name || '')) ||
    Number(a.id) - Number(b.id);

  const viewSubmissions = async (assignment) => {
    setSelectedAssignment(assignment);
    setLoadingSubmissions(true);
    try {
      const res = await api.get(`/assignments/${assignment.id}/submissions`);
      setSubmissions((res.data.submissions || []).slice().sort(byStudentName));
    } catch {
      toast.error('Failed to load submissions');
    } finally {
      setLoadingSubmissions(false);
    }
  };

  const handleGradeSubmission = async (e, goNext = false) => {
    e.preventDefault();
    if (isSubmitting) return;
    const graded = gradingSubmission;
    const form = gradeDraftFor(graded);
    setIsSubmitting(true);
    try {
      await api.post(`/assignments/submissions/${graded.id}/grade`, {
        grade: parseFloat(form.grade),
        feedback: form.feedback,
        letter_grade: form.letter_grade
      });
      toast.success('Marks recorded');
      clearGradeDraft(graded);

      const recorded = {
        grade: parseFloat(form.grade),
        feedback: form.feedback,
        letter_grade: form.letter_grade,
      };
      // Patch the row in place. The old path called `viewSubmissions` again,
      // which replaced the queue from the server while the dialog was still
      // open and jumped the teacher onto a different paper mid-save.
      setSubmissions((prev) => prev.map((s) =>
        String(s.id) === String(graded.id) ? { ...s, ...recorded } : s
      ));

      if (goNext) {
        // Advance to the next ungraded submission in the list the teacher is
        // already looking at, so a queue of 30 papers is one modal, not 30.
        const next = submissions.find(
          (s) => String(s.id) !== String(graded.id) && (s.grade === null || s.grade === undefined)
        );
        if (next) {
          // `gradeDraftFor` seeds this from the draft map if the teacher typed
          // into this paper earlier, else from the marks on the record.
          setGradingSubmission(next);
          fetchData();
          return;
        }
        toast.success('Every submission here is graded');
      }

      setGradingSubmission(null);
      fetchData();
    } catch {
      toast.error('Failed to grade submission');
    } finally {
      setIsSubmitting(false);
    }
  };

  const getBatchName = (batchId) => {
    const batch = batches.find(b => b.id === batchId || b.id === parseInt(batchId));
    return batch?.name || '';
  };

  const openPreview = (url) => {
    const ext = url.split('?')[0].split('.').pop().toLowerCase();
    const imageExts = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg'];
    const videoExts = ['mp4', 'webm', 'mov'];
    const audioExts = ['mp3', 'wav', 'ogg', 'm4a'];
    if (imageExts.includes(ext)) setPreviewType('image');
    else if (videoExts.includes(ext)) setPreviewType('video');
    else if (audioExts.includes(ext)) setPreviewType('audio');
    else if (ext === 'pdf') setPreviewType('pdf');
    else setPreviewType('other');
    setPreviewUrl(url);
  };

  if (loading) {
    return (
      <PageShell embedded={embedded}>
        <div className="max-w-7xl mx-auto space-y-6">
          <SkeletonListPage rows={5} />
        </div>
      </PageShell>
    );
  }

  const filteredAssignments = batchFilter !== 'all'
    ? assignments.filter(a => String(a.batch_id) === String(batchFilter))
    : assignments;

  const now = new Date();
  const openCount = assignments.filter(a => new Date(a.due_date) >= now).length;
  const pastDueCount = assignments.filter(a => new Date(a.due_date) < now).length;
  const totalSubmissionsCount = assignments.reduce((acc, a) => acc + (Number(a.submission_count) || 0), 0);
  const kpiStats = [
    { label: 'Total Assignments', value: assignments.length },
    { label: 'Open / Upcoming', value: openCount, tone: 'text-ok' },
    { label: 'Past Due', value: pastDueCount, tone: pastDueCount > 0 ? 'text-warn' : 'text-ink' },
    { label: 'Total Submissions', value: totalSubmissionsCount, tone: 'text-acc' },
  ];

  // Read-only view of the open paper's draft; every edit goes through
  // `setGradeDraft` so it lands in the map rather than in a shared object.
  const gradeForm = gradeDraftFor(gradingSubmission);

  return (
    <PageShell embedded={embedded}>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Header (§4.7 rhythm) */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">Curriculum Evaluation</p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">Assignments</h1>
            <p className="text-body-sm text-ink-3 mt-1">Manage tasks, review student submissions, and grade coursework</p>
          </div>
          <Button size="sm" className="h-10" onClick={() => { resetForm(); setShowCreateModal(true); }}>
            + Create Assignment
          </Button>
        </div>

        <StatBand stats={kpiStats} items={kpiStats} />

        {/* Batch Filter Bar */}
        {batches.length > 0 && (
          <div className="p-3 rounded-card bg-card border border-hair shadow-e-card flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
            <span className="text-xs font-semibold text-ink-3 shrink-0">Filter Cohort:</span>
            <Select
              size="sm"
              aria-label="Filter assignments by cohort"
              value={batchFilter}
              onChange={(e) => setBatchFilter(e.target.value)}
              className="sm:w-64"
              options={[
                { value: 'all', label: 'All Assigned Batches' },
                ...batches.map(b => ({
                  value: b.id,
                  label: `${b.name} (${b.language} ${b.level})`,
                })),
              ]}
            />
          </div>
        )}

        {/* Assignments Grid */}
        {filteredAssignments.length === 0 ? (
          <Card>
            <EmptyState icon={NoteIcon} title="No assignments found" helper="No assignments match the current cohort filter." />
          </Card>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            {filteredAssignments.map(assignment => {
              const dueDate = new Date(assignment.due_date);
              const isPast = dueDate < new Date();
              const batchName = assignment.batch_name || getBatchName(assignment.batch_id);

              return (
                <Card key={assignment.id} className="p-4 space-y-3 shadow-e-card hover:shadow-e-pill transition-all duration-[120ms]">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-micro font-semibold text-acc uppercase tracking-wider font-mono">
                        {batchName}
                      </p>
                      <h3 className="font-semibold text-label-sm text-ink truncate mt-0.5">
                        {assignment.title}
                      </h3>
                    </div>
                    <span className={`text-micro font-semibold px-2.5 py-0.5 rounded-full shrink-0 font-mono ${
                      isPast ? 'bg-tile text-ink-3 border border-hair' : 'bg-ok-tint text-ok-ink border border-ok/20'
                    }`}>
                      {isPast ? 'Past Due' : 'Active'}
                    </span>
                  </div>

                  <p className="text-xs text-ink-3 line-clamp-2 leading-relaxed">{assignment.description}</p>

                  <div className="grid grid-cols-3 gap-2 py-2 border-y border-hair">
                    <div>
                      <p className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4">Due</p>
                      <p className="mt-0.5 font-mono text-micro font-semibold text-ink">{dueDate.toLocaleDateString('en-IN')}</p>
                    </div>
                    <div>
                      <p className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4">Submissions</p>
                      <p className="mt-0.5 font-mono text-micro font-semibold text-ink">{assignment.submission_count || 0}</p>
                    </div>
                    <div>
                      <p className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4">Pending</p>
                      <p className="mt-0.5 font-mono text-micro font-semibold text-warn">{assignment.pending_count || 0}</p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 pt-1">
                    <Button size="xs" className="h-10 flex-1 sm:h-8" onClick={() => viewSubmissions(assignment)}>
                      Submissions ({assignment.submission_count || 0})
                    </Button>
                    <Button size="xs" variant="secondary" className="h-10 sm:h-8" onClick={() => openEditModal(assignment)}>
                      Edit
                    </Button>
                    <Tooltip label="Delete assignment" side="left">
                      <button
                        onClick={() => handleDeleteAssignment(assignment)}
                        aria-label={`Delete assignment ${assignment.title}`}
                        className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-ctrl border border-transparent text-bad-ink transition-colors hover:border-bad-hair hover:bg-bad-tint active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc cursor-pointer sm:h-8 sm:w-8"
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </Tooltip>
                  </div>
                </Card>
              );
            })}
          </div>
        )}

        {/* Create Assignment Modal */}
        <Modal
          open={showCreateModal}
          onClose={() => setShowCreateModal(false)}
          title="Create Assignment"
          size="md"
        >
          <form onSubmit={handleCreateAssignment} className="space-y-3.5">
            <Select
              label="Cohort"
              required
              value={formData.batch_id}
              onChange={e => setFormData({ ...formData, batch_id: e.target.value })}
              placeholder="Select a batch..."
              options={batches.map(b => ({
                value: b.id,
                label: `${b.name} - ${b.language} (${b.level})`,
              }))}
            />
            <Input
              label="Title"
              required
              value={formData.title}
              onChange={e => setFormData({ ...formData, title: e.target.value })}
              placeholder="e.g., Spanish Essay: Mi Familia"
            />
            <Textarea
              label="Description"
              required
              rows={3}
              autoGrow
              value={formData.description}
              onChange={e => setFormData({ ...formData, description: e.target.value })}
              placeholder="Assignment instructions..."
            />
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <Input
                label="Due Date"
                type="datetime-local"
                required
                value={formData.due_date}
                onChange={e => setFormData({ ...formData, due_date: e.target.value })}
              />
              <Input
                label="Points"
                type="number"
                required
                min="1"
                value={formData.points}
                onChange={e => setFormData({ ...formData, points: parseInt(e.target.value) })}
              />
            </div>
            <div>
              <label
                htmlFor="create-assignment-file"
                className="mb-1.5 block text-label-sm font-semibold text-ink-2"
              >
                Reference File (Optional)
              </label>
              <input
                ref={fileInputRef}
                id="create-assignment-file"
                type="file"
                onChange={e => setAssignmentFile(e.target.files[0] || null)}
                className="w-full min-w-0 rounded-ctrl border border-hair bg-card px-3 py-2 text-fine text-ink-2 file:mr-3 file:rounded-full file:border-0 file:bg-acc-tint file:px-3 file:py-1 file:text-fine file:font-semibold file:text-acc-ink"
              />
            </div>
            <div className="flex flex-col-reverse gap-2.5 pt-2 sm:flex-row">
              <Button size="sm" type="submit" className="h-10 flex-1" loading={isSubmitting}>
                Create Assignment
              </Button>
              <Button size="sm" type="button" variant="secondary" className="h-10 flex-1" onClick={() => setShowCreateModal(false)}>Cancel</Button>
            </div>
          </form>
        </Modal>

        {/* Edit Assignment Modal */}
        <Modal
          open={!!editingAssignment}
          onClose={() => { setEditingAssignment(null); resetForm(); }}
          title="Edit Assignment"
          size="md"
        >
          <form onSubmit={handleEditAssignment} className="space-y-3.5">
            <Input
              label="Title"
              required
              value={formData.title}
              onChange={e => setFormData({ ...formData, title: e.target.value })}
            />
            <Textarea
              label="Description"
              required
              rows={3}
              autoGrow
              value={formData.description}
              onChange={e => setFormData({ ...formData, description: e.target.value })}
            />
            <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
              <Input
                label="Due Date"
                type="datetime-local"
                required
                value={formData.due_date}
                onChange={e => setFormData({ ...formData, due_date: e.target.value })}
              />
              <Input
                label="Points"
                type="number"
                required
                min="1"
                value={formData.points}
                onChange={e => setFormData({ ...formData, points: parseInt(e.target.value) })}
              />
            </div>
            <div>
              <label
                htmlFor="edit-assignment-file"
                className="mb-1.5 block text-label-sm font-semibold text-ink-2"
              >
                Replace File (Optional)
              </label>
              <input
                ref={editFileInputRef}
                id="edit-assignment-file"
                type="file"
                onChange={e => setEditFile(e.target.files[0] || null)}
                className="w-full min-w-0 rounded-ctrl border border-hair bg-card px-3 py-2 text-fine text-ink-2 file:mr-3 file:rounded-full file:border-0 file:bg-acc-tint file:px-3 file:py-1 file:text-fine file:font-semibold file:text-acc-ink"
              />
            </div>
            <div className="flex flex-col-reverse gap-2.5 pt-2 sm:flex-row">
              <Button size="sm" type="submit" className="h-10 flex-1" loading={isSubmitting}>
                Update Assignment
              </Button>
              <Button size="sm" type="button" variant="secondary" className="h-10 flex-1" onClick={() => { setEditingAssignment(null); resetForm(); }}>Cancel</Button>
            </div>
          </form>
        </Modal>

        {/* Submissions Modal */}
        <Modal
          open={!!selectedAssignment}
          onClose={() => { setSelectedAssignment(null); setSubmissions([]); }}
          title={selectedAssignment?.title || 'Submissions'}
          subtitle={`${selectedAssignment?.batch_name || getBatchName(selectedAssignment?.batch_id)} • ${submissions.length} submission(s)`}
          size="lg"
        >
          {loadingSubmissions ? (
            <div className="space-y-3" aria-hidden="true">
              {[0, 1, 2].map((i) => (
                <div key={i} className="rounded-inner border border-hair bg-inset/60 p-3.5">
                  <SkeletonLine width="w-1/3" height="h-3" />
                  <SkeletonLine width="w-1/2" height="h-3" className="mt-2" />
                </div>
              ))}
            </div>
          ) : submissions.length === 0 ? (
            <EmptyState icon={ArrowUpTrayIcon} title="No submissions yet" helper="Submissions uploaded by students will appear here." />
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-hair pb-2">
                <p className="eyebrow text-ink-3">Submitted work</p>
                <p className="text-micro text-ink-3 tabular-nums">
                  {submissions.filter((s) => s.grade === null || s.grade === undefined).length} awaiting review
                </p>
              </div>
              {submissions.map(sub => (
                <div key={sub.id} className="p-3.5 rounded-inner border border-hair bg-inset/60 space-y-2">
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <h4 className="font-bold text-fine text-ink">{sub.student_name}</h4>
                      <p className="text-micro text-ink-3">Submitted: {new Date(sub.submitted_at).toLocaleString('en-IN')}</p>
                    </div>
                    {sub.grade !== null ? (
                      <span className="text-xs font-bold text-ok-ink font-mono tabular-nums">
                        {sub.grade}/{selectedAssignment.points} {sub.letter_grade ? `(${sub.letter_grade})` : ''}
                      </span>
                    ) : (
                      <span className="text-micro font-semibold px-2 py-0.5 rounded-full bg-warn-tint text-warn-ink">Pending Review</span>
                    )}
                  </div>

                  {/* Multi-Page Work Gallery & Preview (Polish 7) */}
                  {(() => {
                    const filesList = Array.isArray(sub.files) && sub.files.length > 0
                      ? sub.files
                      : (sub.file_url ? [{ url: sub.file_url, name: 'Submitted File' }] : []);

                    if (filesList.length === 0) return null;

                    return (
                      <div className="space-y-1.5 pt-1">
                        <div className="flex items-center justify-between text-micro text-ink-3">
                          <span className="font-semibold text-ink">
                            Submitted Work ({filesList.length} {filesList.length === 1 ? 'Page' : 'Pages'})
                          </span>
                          <span className="text-micro">Click image to inspect full-size</span>
                        </div>
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                          {filesList.map((fItem, fIdx) => {
                            const isImg = /\.(jpg|jpeg|png|webp|gif)$/i.test(fItem.url || fItem.name || '');
                            return (
                              <div
                                key={fIdx}
                                className="p-1.5 rounded-ctrl border border-hair bg-card hover:bg-tile/80 transition-all flex flex-col justify-between group"
                              >
                                <button
                                  type="button"
                                  aria-label={`Preview page ${fIdx + 1}${fItem.name ? ` (${fItem.name})` : ''} submitted by ${sub.student_name}`}
                                  className="aspect-[4/3] w-full rounded bg-inset border border-hair overflow-hidden flex items-center justify-center cursor-pointer mb-1 relative focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc active:opacity-90"
                                  onClick={async () => openPreview(await signedFileUrl(fItem.url))}
                                >
                                  {isImg ? (
                                    <SignedTeacherThumb src={fItem.url} alt={`Submitted page ${fIdx + 1} from ${sub.student_name}`} className="w-full h-full object-cover group-hover:scale-105 transition-transform" />
                                  ) : (
                                    <DocumentIcon className="w-5 h-5 text-ink-3" />
                                  )}
                                  {/* Scrim is dark in both themes, so this label
                                      stays white rather than a themed ink. */}
                                  <span className="absolute top-1 left-1 bg-scrim text-white text-micro font-bold px-1.5 py-0.5 rounded backdrop-blur-sm">
                                    Page {fIdx + 1}
                                  </span>
                                </button>
                                <div className="flex items-center justify-between gap-2 text-micro">
                                  <Tooltip label={fItem.name || `Page ${fIdx + 1}`}>
                                    <span className="min-w-0 truncate text-ink font-medium">
                                      {fItem.name || `Page ${fIdx + 1}`}
                                    </span>
                                  </Tooltip>
                                  <a
                                    href={fileUrl(fItem.url) || '#'}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    download
                                    className="rounded shrink-0 text-acc-ink hover:underline active:text-acc focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc font-semibold"
                                    onClick={async (e) => { e.stopPropagation(); e.preventDefault(); const u = await signedFileUrl(fItem.url); if (u) window.open(u, '_blank', 'noopener,noreferrer'); }}
                                  >
                                    Download
                                  </a>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })()}

                  {sub.feedback && (
                    <div className="p-2 bg-acc-tint rounded-ctrl text-xs text-acc-ink">
                      Feedback: {sub.feedback}
                    </div>
                  )}

                  <div className="pt-1">
                    <Button
                      size="xs"
                      className="h-10 sm:h-8"
                      // No form seeding here: `gradeDraftFor` reads this paper's
                      // draft from the map, so reopening restores what was typed.
                      onClick={() => setGradingSubmission(sub)}
                    >
                      {sub.grade !== null ? 'Update Grade' : 'Grade Submission'}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Modal>

        {/* Grading Submodal */}
        <Modal
          open={!!gradingSubmission}
          onClose={() => setGradingSubmission(null)}
          title={`Grade: ${gradingSubmission?.student_name}`}
          subtitle={`Max Points: ${selectedAssignment?.points}`}
          size="sm"
        >
          <form onSubmit={handleGradeSubmission} className="space-y-3.5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Input
                label={`Marks (out of ${selectedAssignment?.points})`}
                type="number"
                required
                min="0"
                max={selectedAssignment?.points}
                data-autofocus
                inputMode="decimal"
                value={gradeForm.grade}
                onChange={e => setGradeDraft(gradingSubmission, { grade: e.target.value })}
              />
              <Input
                label="Letter Grade"
                hint="Optional."
                value={gradeForm.letter_grade}
                onChange={e => setGradeDraft(gradingSubmission, { letter_grade: e.target.value })}
                placeholder="e.g. A, B+"
              />
            </div>
            <Textarea
              label="Feedback"
              hint="The student sees this with their marks."
              rows={3}
              autoGrow
              value={gradeForm.feedback}
              onChange={e => setGradeDraft(gradingSubmission, { feedback: e.target.value })}
              placeholder="Notes and recommendations..."
            />
            <div className="flex flex-col gap-2 border-t border-hair pt-3 sm:flex-row sm:items-center sm:justify-between">
              <Button size="sm" type="button" variant="ghost" className="h-10 w-full sm:w-auto" onClick={() => setGradingSubmission(null)}>Cancel</Button>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Button
                  size="sm"
                  type="button"
                  variant="secondary"
                  className="h-10 w-full sm:w-auto"
                  disabled={isSubmitting}
                  onClick={(e) => {
                    if (!gradeForm.grade) { toast.error('Enter the marks first'); return; }
                    handleGradeSubmission(e, true);
                  }}
                >
                  Save &amp; next
                </Button>
                <Button size="sm" type="submit" className="h-10 w-full sm:w-auto" loading={isSubmitting}>
                  Save Grade
                </Button>
              </div>
            </div>
          </form>
        </Modal>

        {/* Preview Modal */}
        <Modal
          open={!!previewUrl}
          onClose={() => { setPreviewUrl(null); setPreviewType(null); }}
          title="File Preview"
          size="lg"
        >
          {/* No max-height/overflow here: the Modal body is already the one
              scroller, and a second cap inside it gives the dialog two
              scrollbars fighting for the same wheel. */}
          <div className="flex items-center justify-center p-2">
            {previewType === 'image' && <img src={previewUrl} alt="Attached file preview" className="max-w-full max-h-[60dvh] object-contain rounded-ctrl" />}
            {previewType === 'pdf' && <iframe src={previewUrl} className="w-full h-[60dvh] rounded-ctrl" title="PDF Preview" />}
            {previewType === 'video' && <video src={previewUrl} controls className="max-w-full max-h-[60dvh] rounded-ctrl" />}
            {previewType === 'audio' && <audio src={previewUrl} controls className="w-full" />}
            {previewType === 'other' && (
              <div className="text-center py-6 text-xs text-ink-3">
                Preview not directly available for this format. Please download file.
              </div>
            )}
          </div>
        </Modal>
      </div>
    </PageShell>
  );
}
