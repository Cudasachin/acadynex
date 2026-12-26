import { useState, useEffect, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import toast from 'react-hot-toast';
import { ChevronDown, ChevronUp, Clock, FileText, X, Zap } from 'lucide-react';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import StatBand from '../components/StatBand';
import EmptyState from '../components/EmptyState';
import Button from '../components/Button';
import Segmented from '../components/Segmented';
import Modal from '../components/Modal';
import { CheckCircleIcon } from '../components/Icon';
import { SkeletonListPage } from '../components/Skeleton';
import Select from '../components/ui/Select';
import Textarea from '../components/ui/Textarea';
import Tooltip from '../components/ui/Tooltip';
import api from '../services/api';
import { signedFileUrl, useFileUrl } from '../utils/fileUrl';
import { compressImage, formatBytes } from '../utils/imageCompressor';

function SignedAssignmentImage({ src, alt, className }) {
  const signed = useFileUrl(src);
  if (!signed) {
    return <div className="w-full h-full flex items-center justify-center text-micro text-ink-4">Loading…</div>;
  }
  return <img src={signed} alt={alt} className={className} />;
}

function SignedAssignmentLink({ path, download, className, onClick, children }) {
  const signed = useFileUrl(path);
  return (
    <a
      href={signed || '#'}
      download={download}
      className={className}
      onClick={async (e) => {
        if (onClick) onClick(e);
        if (!signed && path) {
          e.preventDefault();
          const url = await signedFileUrl(path);
          if (url) window.open(url, '_blank', 'noopener,noreferrer');
        }
      }}
    >
      {children}
    </a>
  );
}

export default function AssignmentsPage() {
  const [filter, setFilter] = useState('all');
  const [batchFilter, setBatchFilter] = useState('all');
  const [selectedAssignment, setSelectedAssignment] = useState(null);
  const [assignments, setAssignments] = useState([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [selectedFiles, setSelectedFiles] = useState([]);
  const [isCompressing, setIsCompressing] = useState(false);
  const [compressProgress, setCompressProgress] = useState('');
  const [comments, setComments] = useState('');
  const [previewUrl, setPreviewUrl] = useState(null);
  const [previewType, setPreviewType] = useState(null);
  const [searchParams] = useSearchParams();
  const focusAssignmentId = searchParams.get('assignment');
  const focusHandledRef = useRef(false);

  // Closing the dialog is non-destructive. A student who attaches five pages,
  // shuts the modal to check a note, then reopens the same assignment gets the
  // pages back — the upload only clears on a successful submit or when a
  // *different* assignment is opened. Modal's own discard prompt covers the
  // explicit close, and `dirty` below extends it to attached files.
  const clearDraft = () => {
    setSelectedFiles((prev) => {
      prev.forEach((item) => {
        if (item?.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(item.previewUrl);
      });
      return [];
    });
    setComments('');
    setIsCompressing(false);
    setCompressProgress('');
  };

  const openAssignment = (assignment) => {
    if (
      !selectedAssignment ||
      String(selectedAssignment.id) !== String(assignment.id)
    ) {
      clearDraft();
    }
    setSelectedAssignment(assignment);
  };

  const closeModal = () => setSelectedAssignment(null);

  useEffect(() => {
    fetchAssignments();
  }, []);

  // Deep link from a batch-chat chip: open the referenced assignment once the
  // list has loaded. Runs once per id so closing the modal does not reopen it.
  useEffect(() => {
    if (!focusAssignmentId || loading || focusHandledRef.current) return;
    const match = assignments.find((a) => String(a.id) === String(focusAssignmentId));
    if (!match) return;
    focusHandledRef.current = true;
    // setState lands in the animation-frame callback, not the effect body —
    // a synchronous setState right after render is what set-state-in-effect
    // flags. Opening and scrolling together in the same frame keeps the
    // behaviour identical.
    requestAnimationFrame(() => {
      openAssignment(match);
      document.getElementById(`assignment-${match.id}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  // `openAssignment` closes over render state so it is re-created every render
  // and cannot be a dependency; the listed deps are the trigger points.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusAssignmentId, loading, assignments]);

  async function fetchAssignments() {
    try {
      const response = await api.get('/assignments/my-assignments');
      setAssignments(response.data.assignments || []);
    } catch {
      toast.error('Failed to load assignments');
    } finally {
      setLoading(false);
    }
  }

  const uniqueBatches = [...new Map(
    assignments.map(a => [a.batch_id, { id: a.batch_id, name: a.batch_name }])
  ).values()];

  const filteredAssignments = assignments
    .filter(a => {
      if (filter === 'pending') return !a.submission_id;
      if (filter === 'submitted') return !!a.submission_id;
      return true;
    })
    .filter(a => batchFilter === 'all' || String(a.batch_id) === String(batchFilter));

  const handleFileChange = async (e) => {
    const rawFiles = Array.from(e.target.files || []);
    if (!rawFiles.length) return;

    setIsCompressing(true);
    const processed = [];

    for (let i = 0; i < rawFiles.length; i++) {
      const file = rawFiles[i];
      setCompressProgress(`Optimizing photo ${i + 1} of ${rawFiles.length}...`);
      try {
        const result = await compressImage(file, { maxWidth: 1920, maxHeight: 1920, quality: 0.82 });
        processed.push({
          id: Math.random().toString(36).substring(2, 9),
          ...result
        });
      } catch (err) {
        console.error('Compression error:', err);
        processed.push({
          id: Math.random().toString(36).substring(2, 9),
          file,
          name: file.name,
          originalSize: file.size,
          compressedSize: file.size,
          isCompressed: false,
          previewUrl: URL.createObjectURL(file),
          type: file.type
        });
      }
    }

    setSelectedFiles(prev => [...prev, ...processed]);
    setIsCompressing(false);
    setCompressProgress('');
    e.target.value = '';
  };

  const handleRemoveFile = (index) => {
    setSelectedFiles((prev) => {
      const target = prev[index];
      if (target?.previewUrl?.startsWith('blob:')) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((_, i) => i !== index);
    });
  };

  const handleMoveFile = (index, direction) => {
    setSelectedFiles(prev => {
      const copy = [...prev];
      const targetIndex = index + direction;
      if (targetIndex < 0 || targetIndex >= copy.length) return copy;
      const temp = copy[index];
      copy[index] = copy[targetIndex];
      copy[targetIndex] = temp;
      return copy;
    });
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (selectedFiles.length === 0) return toast.error('Please upload at least one homework photo or document');
    setSubmitting(true);
    try {
      const formData = new FormData();
      selectedFiles.forEach((item) => {
        formData.append('files', item.file, item.name);
      });
      formData.append('comments', comments);

      await api.post(`/assignments/${selectedAssignment.id}/submit`, formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });

      toast.success('Assignment turned in successfully!');
      // The draft has been consumed by the server, so this is the one close
      // that does wipe the pages and the comment.
      clearDraft();
      closeModal();
      fetchAssignments();
    } catch (error) {
      toast.error(error.response?.data?.error || 'Failed to submit assignment');
    } finally {
      setSubmitting(false);
    }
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
      <DashboardLayout>
        <div className="max-w-7xl mx-auto">
          <SkeletonListPage rows={4} />
        </div>
      </DashboardLayout>
    );
  }

  const pendingCount = assignments.filter(a => !a.submission_id).length;
  const submittedCount = assignments.filter(a => a.submission_id).length;

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Header (§4.7 rhythm) */}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 border-b border-hair pb-4">
          <div>
            <span className="text-micro font-medium uppercase tracking-[0.12em] text-ink-4 font-mono">Curriculum Tasks</span>
            <h1 className="text-page-title font-bold text-ink tracking-tight mt-0.5">Assignments</h1>
            <p className="text-xs text-ink-3 mt-0.5">Track and submit your course assignments</p>
          </div>
        </div>

        {/* Stats Summary — C01 sliced band */}
        <StatBand
          stats={[
            { label: 'Pending', value: pendingCount, tone: 'text-warn' },
            { label: 'Submitted', value: submittedCount, tone: 'text-ok' },
            { label: 'Total Tasks', value: assignments.length },
          ]}
        />

        {/* Filter Toolbar */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <Segmented
            ariaLabel="Filter assignments by status"
            size="sm"
            className="max-sm:w-full max-sm:[&>button]:min-h-10"
            value={filter}
            onChange={setFilter}
            options={[
              { value: 'all', label: 'All' },
              { value: 'pending', label: 'Pending' },
              { value: 'submitted', label: 'Submitted' },
            ]}
          />

          {uniqueBatches.length > 1 && (
            <Select
              aria-label="Filter assignments by cohort"
              value={batchFilter}
              onChange={e => setBatchFilter(e.target.value)}
              className="sm:w-auto"
              options={[
                { value: 'all', label: 'All Cohorts' },
                ...uniqueBatches.map(b => ({ value: b.id, label: b.name })),
              ]}
            />
          )}
        </div>

        {/* List of assignments */}
        {filteredAssignments.length === 0 ? (
          <Card>
            <EmptyState icon={CheckCircleIcon} title="No assignments found" helper="No assignments match this view. Try a different filter." />
          </Card>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            {filteredAssignments.map(assignment => {
              const dueDate = new Date(assignment.due_date);
              const isPast = dueDate < new Date();
              const isSubmitted = !!assignment.submission_id;

              return (
                <Card
                  key={assignment.id}
                  id={`assignment-${assignment.id}`}
                  className={`p-4 space-y-3 shadow-e-card hover:shadow-e-pill active:shadow-e-card transition-all duration-[120ms] cursor-pointer ${
                    String(assignment.id) === String(focusAssignmentId)
                      ? 'ring-2 ring-acc/50 border-acc/60'
                      : ''
                  }`}
                  onClick={() => openAssignment(assignment)}
                >
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-micro font-semibold text-acc uppercase tracking-wider font-mono">
                        {assignment.batch_name}
                      </p>
                      <h3 className="font-semibold text-label-sm text-ink truncate mt-0.5">
                        {assignment.title}
                      </h3>
                    </div>
                    <span className={`text-micro font-semibold px-2.5 py-0.5 rounded-full shrink-0 font-mono ${
                      isSubmitted ? 'bg-ok-tint text-ok-ink border border-ok/20' :
                      isPast ? 'bg-bad-tint text-bad-ink border border-bad-hair' :
                      'bg-warn-tint text-warn-ink border border-warn/20'
                    }`}>
                      {isSubmitted ? 'Submitted' : isPast ? 'Overdue' : 'Due Soon'}
                    </span>
                  </div>

                  <p className="text-xs text-ink-3 line-clamp-2 leading-relaxed">{assignment.description}</p>

                  <div className="flex items-center justify-between text-micro pt-2 border-t border-hair font-mono">
                    <span className="text-ink-4">Due: <strong className="text-ink">{dueDate.toLocaleDateString('en-IN')}</strong></span>
                    <span className="text-ink-4">Points: <strong className="text-ink">{assignment.points}</strong></span>
                  </div>

                  <div className="pt-1">
                    <Button
                      size="md"
                      variant={isSubmitted ? "secondary" : "primary"}
                      className="w-full"
                      onClick={(e) => {
                        // The Card stays clickable for pointer users, so this is
                        // the one control a keyboard reaches. It owns activation
                        // and stops the row handler firing twice.
                        e.stopPropagation();
                        openAssignment(assignment);
                      }}
                      aria-label={`${isSubmitted ? 'View submission for' : 'Submit homework for'} ${assignment.title}`}
                    >
                      {isSubmitted ? 'View Submission' : 'Submit Homework'}
                    </Button>
                  </div>
                </Card>
              );
            })}
          </div>
        )}

        {/* Assignment Detail & Submission Modal */}
        {selectedAssignment && (
          <Modal
            open={true}
            onClose={closeModal}
            title={selectedAssignment.title}
            subtitle={selectedAssignment.batch_name}
            size="lg"
            // Typed text is detected by Modal itself; attached pages are work
            // that never went through a keystroke, so only this flag knows.
            dirty={selectedFiles.length > 0}
          >
            <div className="space-y-4">
              <div>
                <h4 className="text-fine font-bold text-ink mb-1">Instructions</h4>
                <p className="text-xs text-ink-2 leading-relaxed">{selectedAssignment.description}</p>
              </div>

              {selectedAssignment.attachment_url && (
                <div className="p-3 bg-acc-tint rounded-inner flex items-center justify-between gap-3 text-xs">
                  <span className="font-semibold text-acc-ink">Instructor Attachment</span>
                  <div className="flex gap-1">
                    <button
                      onClick={async () => openPreview(await signedFileUrl(selectedAssignment.attachment_url))}
                      className="inline-flex min-h-10 items-center rounded-ctrl px-2 text-acc-ink font-bold hover:bg-acc-tint hover:underline cursor-pointer transition-colors"
                    >
                      Preview
                    </button>
                    <SignedAssignmentLink
                      path={selectedAssignment.attachment_url}
                      download
                      className="inline-flex min-h-10 items-center rounded-ctrl px-2 text-ink-3 hover:bg-tile hover:text-ink hover:underline transition-colors"
                    >
                      Download
                    </SignedAssignmentLink>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-2 gap-2 text-xs py-2 border-y border-hair">
                <div>
                  <p className="text-ink-4 text-micro">Due Date</p>
                  <p className="font-semibold text-ink">{new Date(selectedAssignment.due_date).toLocaleDateString()}</p>
                </div>
                <div>
                  <p className="text-ink-4 text-micro">Total Marks</p>
                  <p className="font-semibold text-ink">{selectedAssignment.points}</p>
                </div>
              </div>

              {selectedAssignment.submission_id ? (
                <div className="space-y-3">
                  <div className="p-3.5 bg-ok-tint rounded-inner space-y-2 text-xs">
                    <p className="font-bold text-ok-ink flex items-center gap-1.5"><CheckCircleIcon className="w-4 h-4" /> Assignment Submitted</p>
                    <p className="text-ink-2 text-micro">
                      Submitted: {new Date(selectedAssignment.submitted_at).toLocaleString('en-IN')}
                    </p>
                    {selectedAssignment.grade !== null ? (
                      <div className="pt-2 border-t border-ok-hair">
                        <p className="font-bold text-ok-ink">
                          Score: {selectedAssignment.grade} / {selectedAssignment.points}
                        </p>
                        {selectedAssignment.feedback && (
                          <p className="text-ink-2 mt-1 italic">
                            Feedback: "{selectedAssignment.feedback}"
                          </p>
                        )}
                      </div>
                    ) : (
                      <p className="text-warn-ink text-micro flex items-center gap-1.5">
                        <Clock className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        Waiting for instructor evaluation.
                      </p>
                    )}
                  </div>

                  {/* Submitted Work Multi-Page Gallery */}
                  {(() => {
                    const submittedList = Array.isArray(selectedAssignment.files) && selectedAssignment.files.length > 0
                      ? selectedAssignment.files
                      : (selectedAssignment.file_url ? [{ url: selectedAssignment.file_url, name: 'Submitted Work' }] : []);

                    if (submittedList.length === 0) return null;

                    return (
                      <div className="pt-2 border-t border-hair space-y-2">
                        <div className="flex items-center justify-between">
                          <h5 className="text-xs font-bold text-ink">
                            Your Submitted Pages ({submittedList.length})
                          </h5>
                          <span className="text-micro text-ink-3">Click thumbnail to enlarge</span>
                        </div>
                        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                          {submittedList.map((item, idx) => {
                            const isImg = /\.(jpg|jpeg|png|webp|gif)$/i.test(item.url || item.name || '');
                            return (
                              <div
                                key={idx}
                                className="p-2 rounded-inner border border-hair bg-card hover:bg-tile/70 transition-all flex flex-col justify-between group"
                              >
                                <button
                                  type="button"
                                  aria-label={`Preview page ${idx + 1}${item.name ? ` (${item.name})` : ''} of ${selectedAssignment.title}`}
                                  className="aspect-[4/3] w-full rounded-ctrl bg-inset border border-hair overflow-hidden flex items-center justify-center cursor-pointer mb-1.5 relative focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
                                  onClick={async () => openPreview(await signedFileUrl(item.url))}
                                >
                                  {isImg ? (
                                    <SignedAssignmentImage src={item.url} alt={`Submitted page ${idx + 1} of ${selectedAssignment.title}`} className="w-full h-full object-cover group-hover:scale-105 transition-transform" />
                                  ) : (
                                    <div className="w-full h-full flex items-center justify-center bg-ink/5">
                                      <FileText className="w-6 h-6 text-ink-3" />
                                    </div>
                                  )}
                                  {/* The scrim is dark in both themes by construction,
                                      so this label stays white rather than a themed ink. */}
                                  <span className="absolute top-1 left-1 bg-scrim text-white text-micro font-bold px-1.5 py-0.5 rounded backdrop-blur-sm">
                                    Page {idx + 1}
                                  </span>
                                </button>
                                <div className="flex items-center justify-between gap-2 text-micro">
                                  <Tooltip label={item.name || `Page ${idx + 1}`}>
                                    <span className="min-w-0 truncate font-medium text-ink">
                                      {item.name || `Page ${idx + 1}`}
                                    </span>
                                  </Tooltip>
                                  <SignedAssignmentLink
                                    path={item.url}
                                    download
                                    className="text-acc-ink hover:underline font-semibold text-micro"
                                    onClick={(e) => e.stopPropagation()}
                                  >
                                    Download
                                  </SignedAssignmentLink>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })()}
                </div>
              ) : (
                <form onSubmit={handleSubmit} className="space-y-4 pt-1">
                  <div>
                    <div className="flex items-center justify-between mb-1.5">
                      {/* Not a <label>: the drop zone below is itself the label
                          for this input, so a second one here would be announced
                          twice. The input carries its own accessible name. */}
                      <p className="block text-xs font-bold text-ink">
                        Upload Homework Pages <span className="text-bad-ink" aria-hidden="true">*</span>
                      </p>
                      <span className="text-micro text-ink-3 flex items-center gap-1">
                        <Zap className="w-3 h-3 text-warn" aria-hidden="true" /> Automatic Photo Compression
                      </span>
                    </div>

                    {/* File Drop / Select Area */}
                    <label className="flex flex-col items-center justify-center p-4 border-2 border-dashed border-hair hover:border-acc/60 rounded-inner bg-inset/40 hover:bg-tile/60 cursor-pointer transition-all focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-acc focus-within:border-acc/60">
                      <svg className="w-8 h-8 text-ink-4 mb-2" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="1.75" d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-6-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
                      </svg>
                      <p className="text-xs font-semibold text-ink text-center">
                        Click to select notebook photos or PDF
                      </p>
                      <p className="text-micro text-ink-3 text-center mt-0.5">
                        Select multiple pages at once • Camera photos compressed ~90%
                      </p>
                      <input
                        type="file"
                        multiple
                        accept="image/*,application/pdf"
                        aria-label={`Homework pages for ${selectedAssignment.title}`}
                        onChange={handleFileChange}
                        disabled={isCompressing || submitting}
                        className="sr-only"
                      />
                    </label>

                    {/* Compression Progress Indicator */}
                    {isCompressing && (
                      <div className="mt-2.5 p-2.5 bg-acc-tint text-acc-ink border border-acc-hair rounded-inner flex items-center gap-2 text-xs animate-pulse">
                        <span className="w-3.5 h-3.5 border-2 border-acc border-t-transparent rounded-full animate-spin" />
                        <span>{compressProgress || 'Compressing notebook photos...'}</span>
                      </div>
                    )}

                    {/* Selected Pages Gallery & Bandwidth Savings */}
                    {selectedFiles.length > 0 && (
                      <div className="mt-3 space-y-2.5">
                        {/* Savings KPI Pill */}
                        {(() => {
                          const totalOrig = selectedFiles.reduce((s, f) => s + f.originalSize, 0);
                          const totalComp = selectedFiles.reduce((s, f) => s + f.compressedSize, 0);
                          const savedPct = totalOrig > totalComp ? Math.round(((totalOrig - totalComp) / totalOrig) * 100) : 0;
                          return (
                            <div className="flex items-center justify-between px-3 py-1.5 rounded-ctrl bg-ok-tint text-ok-ink border border-ok-hair text-micro">
                              <span className="font-semibold">
                                {selectedFiles.length} {selectedFiles.length === 1 ? 'Page' : 'Pages'} selected
                              </span>
                              <span>
                                {formatBytes(totalOrig)} → <strong className="text-ok-ink">{formatBytes(totalComp)}</strong>
                                {savedPct > 0 ? ` (${savedPct}% saved)` : ''}
                              </span>
                            </div>
                          );
                        })()}

                        {/* Page Card Grid */}
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {selectedFiles.map((item, idx) => (
                            <div
                              key={item.id}
                              className="flex items-center gap-2.5 p-2 rounded-inner border border-hair bg-card hover:bg-tile/60 transition-all text-xs"
                            >
                              {/* Thumbnail */}
                              <button
                                type="button"
                                aria-label={`Zoom page ${idx + 1}${item.name ? ` (${item.name})` : ''}`}
                                className="w-12 h-12 rounded-ctrl bg-inset border border-hair overflow-hidden shrink-0 flex items-center justify-center cursor-pointer relative focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
                                onClick={() => openPreview(item.previewUrl)}
                              >
                                {item.previewUrl && item.type.startsWith('image/') ? (
                                  <img src={item.previewUrl} alt={`Draft page ${idx + 1} ready to upload`} className="w-full h-full object-cover" />
                                ) : (
                                  <div className="w-full h-full flex items-center justify-center bg-ink/5">
                                    <FileText className="w-5 h-5 text-ink-3" />
                                  </div>
                                )}
                                <span className="absolute bottom-0 inset-x-0 bg-scrim text-micro font-bold text-white text-center">
                                  P.{idx + 1}
                                </span>
                              </button>

                              {/* Details */}
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-bold text-ink truncate text-micro">
                                    Page {idx + 1}
                                  </span>
                                  {item.isCompressed && (
                                    <span className="inline-flex shrink-0 items-center gap-1 text-micro font-mono px-1.5 py-0.5 rounded bg-ok-tint text-ok-ink border border-ok-hair">
                                      <Zap className="h-3 w-3" aria-hidden="true" />
                                      Compressed {Math.round(((item.originalSize - item.compressedSize) / item.originalSize) * 100)}%
                                    </span>
                                  )}
                                </div>
                                <p className="text-micro text-ink-3 truncate mt-0.5">{item.name}</p>
                                <p className="text-micro text-ink-4">
                                  {formatBytes(item.compressedSize)}
                                </p>
                              </div>

                              {/* Reorder and Delete controls */}
                              <div className="flex flex-col gap-0.5 shrink-0">
                                <Tooltip label="Move page up" side="left">
                                  <button
                                    type="button"
                                    disabled={idx === 0}
                                    onClick={() => handleMoveFile(idx, -1)}
                                    className="w-10 h-10 grid place-items-center rounded-ctrl border border-transparent text-ink-4 hover:text-ink hover:bg-inset hover:border-hair disabled:opacity-20 text-micro cursor-pointer transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
                                    aria-label="Move page up"
                                  >
                                    <ChevronUp className="h-4 w-4" aria-hidden="true" />
                                  </button>
                                </Tooltip>
                                <Tooltip label="Move page down" side="left">
                                  <button
                                    type="button"
                                    disabled={idx === selectedFiles.length - 1}
                                    onClick={() => handleMoveFile(idx, 1)}
                                    className="w-10 h-10 grid place-items-center rounded-ctrl border border-transparent text-ink-4 hover:text-ink hover:bg-inset hover:border-hair disabled:opacity-20 text-micro cursor-pointer transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
                                    aria-label="Move page down"
                                  >
                                    <ChevronDown className="h-4 w-4" aria-hidden="true" />
                                  </button>
                                </Tooltip>
                                <Tooltip label="Remove this page" side="left">
                                  <button
                                    type="button"
                                    onClick={() => handleRemoveFile(idx)}
                                    className="w-10 h-10 grid place-items-center rounded-ctrl border border-transparent text-bad hover:text-bad-ink hover:bg-bad-tint hover:border-bad-hair text-xs font-bold cursor-pointer transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
                                    aria-label="Remove page"
                                  >
                                    <X className="h-4 w-4" aria-hidden="true" />
                                  </button>
                                </Tooltip>
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>

                  <Textarea
                    label="Comments or Notes"
                    hint="Optional. Your teacher sees this with the pages."
                    rows={2}
                    autoGrow
                    value={comments}
                    onChange={e => setComments(e.target.value)}
                    placeholder="Add note for your teacher regarding these answers..."
                  />

                  <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:gap-2.5">
                    <Button
                      size="md"
                      type="submit"
                      className="w-full sm:flex-1"
                      disabled={isCompressing || selectedFiles.length === 0}
                      loading={submitting}
                    >
                      {submitting ? 'Uploading & Turning In...' : `Turn In (${selectedFiles.length} ${selectedFiles.length === 1 ? 'Page' : 'Pages'})`}
                    </Button>
                    <Button size="md" type="button" variant="secondary" className="w-full sm:flex-1" onClick={closeModal}>
                      Cancel
                    </Button>
                  </div>
                </form>
              )}
            </div>
          </Modal>
        )}

        {/* Preview Modal */}
        <Modal
          open={!!previewUrl}
          onClose={() => { setPreviewUrl(null); setPreviewType(null); }}
          title="Attachment Preview"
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
                Preview not directly supported. Please download the file to view.
              </div>
            )}
          </div>
        </Modal>
      </div>
    </DashboardLayout>
  );
}
