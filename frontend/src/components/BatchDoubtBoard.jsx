import React, { useState, useEffect, useRef } from 'react';
import toast from 'react-hot-toast';
import { Camera, ChevronUp, MessageSquare, Check } from 'lucide-react';
import Button from './Button';
import Badge from './Badge';
import Card from './Card';
import Modal from './Modal';
import EmptyState from './EmptyState';
import LoadingSpinner from './LoadingSpinner';
import Select from './ui/Select';
import Textarea from './ui/Textarea';
import { ChatIcon } from './Icon';
import api from '../services/api';
import { useAuthStore } from '../stores/authStore';
import { useFileUrl } from '../utils/fileUrl';

function DoubtImageThumb({ src, alt, imgClass }) {
  const signed = useFileUrl(src);
  const href = signed || (typeof src === 'string' && /^https?:\/\//i.test(src) ? src : '');
  if (!href) {
    return (
      <div className={`${imgClass} rounded-ctrl border border-hair bg-inset flex items-center justify-center text-micro text-ink-4`}>
        Loading…
      </div>
    );
  }
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="block rounded-ctrl overflow-hidden border border-hair hover:opacity-90"
    >
      <img src={href} alt={alt} className={imgClass} />
    </a>
  );
}

const SUBJECT_OPTIONS = [
  'All Subjects',
  'Physics',
  'Chemistry',
  'Mathematics',
  'Biology',
  'Computer Science',
  'English',
  'General',
];

export default function BatchDoubtBoard({ batchId, focusDoubtId = null }) {
  const user = useAuthStore((s) => s.user);
  const isTeacherOrAdmin = ['admin', 'sub_admin', 'teacher'].includes(user?.role);
  const focusOpenedRef = useRef(null);

  const [doubts, setDoubts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState('all'); // 'all' | 'open' | 'resolved'
  const [subjectFilter, setSubjectFilter] = useState('All Subjects');
  const [searchQuery, setSearchQuery] = useState('');

  // Selected doubt for viewing thread
  const [activeDoubt, setActiveDoubt] = useState(null);
  const [loadingThread, setLoadingThread] = useState(false);

  // New Doubt Modal
  const [showAskModal, setShowAskModal] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newSubject, setNewSubject] = useState('Physics');
  const [newChapter, setNewChapter] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [newImages, setNewImages] = useState([]);
  const [uploadingImage, setUploadingImage] = useState(false);
  const [submittingDoubt, setSubmittingDoubt] = useState(false);

  // New Answer
  const [answerText, setAnswerText] = useState('');
  const [answerImages, setAnswerImages] = useState([]);
  const [submittingAnswer, setSubmittingAnswer] = useState(false);

  const fetchDoubts = async () => {
    if (!batchId) return;
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (statusFilter !== 'all') params.append('status', statusFilter);
      if (subjectFilter !== 'All Subjects') params.append('subject', subjectFilter);
      if (searchQuery.trim()) params.append('search', searchQuery.trim());

      const res = await api.get(`/doubts/batch/${batchId}?${params.toString()}`);
      setDoubts(res.data.doubts || []);
    } catch (err) {
      console.error('Fetch doubts error:', err);
      toast.error('Failed to load discussion doubts');
    } finally {
      setLoading(false);
    }
  };

  // Pure loader — no state. The filter effect awaits it behind a cancellation
  // guard, so it never sets state synchronously and never writes state after
  // the board has gone.
  useEffect(() => {
    let cancelled = false;
    const params = new URLSearchParams();
    if (statusFilter !== 'all') params.append('status', statusFilter);
    if (subjectFilter !== 'All Subjects') params.append('subject', subjectFilter);
    if (searchQuery.trim()) params.append('search', searchQuery.trim());

    api.get(`/doubts/batch/${batchId}?${params.toString()}`)
      .then((res) => { if (!cancelled) setDoubts(res.data.doubts || []); })
      .catch((err) => {
        if (cancelled) return;
        console.error('Fetch doubts error:', err);
        toast.error('Failed to load discussion doubts');
      })
      .finally(() => { if (!cancelled) setLoading(false); });

    return () => { cancelled = true; };
    // `searchQuery` is deliberately NOT a dependency: the search box has an
    // explicit submit (handleSearchSubmit), so typing does not re-query on
    // every keystroke. The status/subject filters ARE live.
  }, [batchId, statusFilter, subjectFilter]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSearchSubmit = (e) => {
    e.preventDefault();
    fetchDoubts();
  };

  const openDoubtThread = async (doubtId) => {
    setLoadingThread(true);
    try {
      const res = await api.get(`/doubts/${doubtId}`);
      setActiveDoubt(res.data);
    } catch {
      toast.error('Failed to load thread');
    } finally {
      setLoadingThread(false);
    }
  };

  // Deep link (?doubt=<id>): open the thread once the board has loaded, and
  // scroll its card into view. Closing the modal must not immediately reopen it.
  useEffect(() => {
    if (!focusDoubtId || loading) return;
    if (focusOpenedRef.current === String(focusDoubtId)) return;

    const match = doubts.find((d) => String(d.id) === String(focusDoubtId));
    if (!match) return;

    focusOpenedRef.current = String(focusDoubtId);
    // Open + scroll inside the animation frame: openDoubtThread raises its
    // loading flag synchronously, and a synchronous setState right after
    // render is what set-state-in-effect flags. Deferring both to the next
    // frame keeps them in step.
    requestAnimationFrame(() => {
      openDoubtThread(focusDoubtId);
      document.getElementById(`doubt-${focusDoubtId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
     
  }, [focusDoubtId, loading, doubts]);

  const handleImageUpload = async (e, isAnswer = false) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      toast.error('Please upload an image (JPG, PNG, WebP)');
      return;
    }

    setUploadingImage(true);
    const formData = new FormData();
    formData.append('file', file);

    try {
      const res = await api.post('/doubts/upload', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      if (isAnswer) {
        setAnswerImages((prev) => [...prev, res.data.file_url]);
      } else {
        setNewImages((prev) => [...prev, res.data.file_url]);
      }
      toast.success('Notebook image attached');
    } catch {
      toast.error('Failed to upload image');
    } finally {
      setUploadingImage(false);
      e.target.value = '';
    }
  };

  const handleCreateDoubt = async (e) => {
    e.preventDefault();
    if (!newTitle.trim() || !newDescription.trim()) {
      toast.error('Title and description are required');
      return;
    }

    setSubmittingDoubt(true);
    try {
      await api.post(`/doubts/batch/${batchId}`, {
        title: newTitle.trim(),
        description: newDescription.trim(),
        subject: newSubject,
        chapter: newChapter.trim(),
        image_urls: newImages,
      });

      toast.success('Doubt posted to batch board!');
      setShowAskModal(false);
      setNewTitle('');
      setNewDescription('');
      setNewChapter('');
      setNewImages([]);
      fetchDoubts();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to post doubt');
    } finally {
      setSubmittingDoubt(false);
    }
  };

  const handlePostAnswer = async (e) => {
    e.preventDefault();
    if (!answerText.trim() || !activeDoubt?.doubt?.id) return;

    setSubmittingAnswer(true);
    try {
      await api.post(`/doubts/${activeDoubt.doubt.id}/answers`, {
        answer_text: answerText.trim(),
        image_urls: answerImages,
      });

      toast.success('Answer posted');
      setAnswerText('');
      setAnswerImages([]);
      // Reload thread
      openDoubtThread(activeDoubt.doubt.id);
      fetchDoubts();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to post answer');
    } finally {
      setSubmittingAnswer(false);
    }
  };

  const handleToggleUpvote = async (doubtId, e) => {
    if (e) e.stopPropagation();
    try {
      const res = await api.post(`/doubts/${doubtId}/upvote`);
      // Update in list
      setDoubts((prev) =>
        prev.map((d) =>
          d.id === doubtId
            ? { ...d, upvotes: res.data.upvotes, has_upvoted: res.data.has_upvoted }
            : d
        )
      );
      // Update in active doubt if open
      if (activeDoubt && activeDoubt.doubt.id === doubtId) {
        setActiveDoubt((prev) => ({
          ...prev,
          doubt: {
            ...prev.doubt,
            upvotes: res.data.upvotes,
            has_upvoted: res.data.has_upvoted,
          },
        }));
      }
    } catch {
      toast.error('Failed to upvote');
    }
  };

  const handleVerifyAnswer = async (answerId) => {
    if (!activeDoubt?.doubt?.id) return;
    try {
      await api.put(`/doubts/${activeDoubt.doubt.id}/answers/${answerId}/verify`);
      toast.success('Answer marked as Verified Answer');
      openDoubtThread(activeDoubt.doubt.id);
      fetchDoubts();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to verify answer');
    }
  };

  const handleResolveDoubt = async () => {
    if (!activeDoubt?.doubt?.id) return;
    try {
      const res = await api.put(`/doubts/${activeDoubt.doubt.id}/resolve`);
      toast.success('Doubt marked as resolved');
      setActiveDoubt((prev) => (prev ? { ...prev, doubt: { ...prev.doubt, ...res.data.doubt } } : prev));
      fetchDoubts();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to resolve doubt');
    }
  };

  return (
    <div className="space-y-4">
      {/* Top Action Bar */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 bg-card p-4 rounded-inner border border-hair">
        <div>
          <h2 className="text-h5 sm:text-lg font-bold text-ink flex items-center gap-2">
            <span>Batch Doubt & Discussion Board</span>
            <Badge variant="neutral" size="xs">
              {doubts.length} Topics
            </Badge>
          </h2>
          <p className="text-xs text-ink-3 mt-0.5">
            Ask doubts with notebook photos, receive verified teacher solutions, and collaborate.
          </p>
        </div>

        <Button
          size="sm"
          variant="primary"
          onClick={() => setShowAskModal(true)}
          className="self-start md:self-auto"
        >
          + Ask a Doubt
        </Button>
      </div>

      {/* Filters & Search */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3">
        <form onSubmit={handleSearchSubmit} className="flex-1 max-w-md relative">
          <input
            type="text"
            placeholder="Search doubts by title or chapter..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full text-xs px-3.5 py-2 rounded-inner border border-hair bg-card text-ink placeholder:text-ink-4 focus:outline-none focus:ring-1 focus:ring-acc"
          />
        </form>

        <div className="flex flex-wrap items-center gap-2">
          {/* Subject Filter */}
          <Select
            aria-label="Filter by subject"
            value={subjectFilter}
            onChange={(e) => setSubjectFilter(e.target.value)}
          >
            {SUBJECT_OPTIONS.map((subj) => (
              <option key={subj} value={subj}>
                {subj}
              </option>
            ))}
          </Select>

          {/* Status Filter */}
          <div className="flex bg-ink/5 p-0.5 rounded-ctrl border border-hair text-xs">
            <button
              type="button"
              className={`px-2.5 py-1 rounded-seg font-medium transition-all ${
                statusFilter === 'all' ? 'bg-card text-ink shadow-e-card' : 'text-ink-3 hover:text-ink'
              }`}
              onClick={() => setStatusFilter('all')}
            >
              All
            </button>
            <button
              type="button"
              className={`px-2.5 py-1 rounded-seg font-medium transition-all ${
                statusFilter === 'open' ? 'bg-card text-ink shadow-e-card' : 'text-ink-3 hover:text-ink'
              }`}
              onClick={() => setStatusFilter('open')}
            >
              Open
            </button>
            <button
              type="button"
              className={`px-2.5 py-1 rounded-seg font-medium transition-all ${
                statusFilter === 'resolved' ? 'bg-card text-ink shadow-e-card' : 'text-ink-3 hover:text-ink'
              }`}
              onClick={() => setStatusFilter('resolved')}
            >
              Resolved 🟢
            </button>
          </div>
        </div>
      </div>

      {/* Doubts List */}
      {loading ? (
        <div className="py-12 text-center text-xs text-ink-3">Loading doubt discussions...</div>
      ) : doubts.length === 0 ? (
        <Card>
          <EmptyState
            icon={ChatIcon}
            title="No doubts posted yet"
            helper="Have a question on homework or live lecture topics? Post a doubt with photo attachments."
            action={
              <Button size="sm" onClick={() => setShowAskModal(true)}>
                Ask First Doubt
              </Button>
            }
          />
        </Card>
      ) : (
        <div className="grid grid-cols-1 gap-3">
          {doubts.map((doubt) => {
            const isResolved = doubt.status === 'resolved';
            return (
              <div
                key={doubt.id}
                id={`doubt-${doubt.id}`}
                onClick={() => openDoubtThread(doubt.id)}
                className={`p-4 rounded-inner bg-card border hover:border-acc/40 transition-all cursor-pointer shadow-e-card hover:shadow-e-pill flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 ${
                  String(doubt.id) === String(focusDoubtId)
                    ? 'border-acc ring-2 ring-acc/40'
                    : 'border-hair'
                }`}
              >
                <div className="flex-1 space-y-1.5 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    {isResolved ? (
                      <Badge variant="ok" size="xs">
                        Resolved
                      </Badge>
                    ) : (
                      <Badge variant="warn" size="xs">
                        Open
                      </Badge>
                    )}
                    <span className="text-micro font-semibold px-2 py-0.5 rounded bg-ink/5 text-ink-2">
                      {doubt.subject || 'General'}
                    </span>
                    {doubt.chapter && (
                      <span className="text-micro text-ink-3">
                        Ch: {doubt.chapter}
                      </span>
                    )}
                  </div>

                  <h3 className="text-label-sm font-semibold text-ink line-clamp-1 hover:text-acc transition-colors">
                    {doubt.title}
                  </h3>

                  <p className="text-xs text-ink-3 line-clamp-2">
                    {doubt.description}
                  </p>

                  <div className="flex items-center gap-3 text-micro text-ink-4 pt-1">
                    <span>By <strong className="text-ink-2 font-medium">{doubt.author_name}</strong></span>
                    <span>•</span>
                    <span>{new Date(doubt.created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}</span>
                    {doubt.image_urls?.length > 0 && (
                      <>
                        <span>•</span>
                        <span className="flex items-center gap-1">
                          <Camera className="w-3 h-3 text-ink-3" />
                          <span>{doubt.image_urls.length} attachment(s)</span>
                        </span>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex sm:flex-col items-center sm:items-end justify-between w-full sm:w-auto gap-3 pt-2 sm:pt-0 border-t sm:border-t-0 border-hair">
                  {/* Upvote button */}
                  <button
                    type="button"
                    onClick={(e) => handleToggleUpvote(doubt.id, e)}
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-ctrl border text-xs font-semibold transition-all ${
                      doubt.has_upvoted
                        ? 'bg-acc/10 border-acc/40 text-acc'
                        : 'bg-ink/5 border-hair text-ink-2 hover:bg-ink/10'
                    }`}
                  >
                    <ChevronUp className="w-3.5 h-3.5" />
                    <span>{doubt.upvotes || 0}</span>
                  </button>

                  {/* Answer count */}
                  <span className="text-xs text-ink-3 font-medium flex items-center gap-1">
                    <MessageSquare className="w-3.5 h-3.5" /> {doubt.answer_count || 0} {doubt.answer_count === 1 ? 'answer' : 'answers'}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Modal: Ask a Doubt */}
      {showAskModal && (
        <Modal
          title="Ask a Batch Doubt"
          open={showAskModal}
          onClose={() => setShowAskModal(false)}
          size="lg"
        >
          <form onSubmit={handleCreateDoubt} className="space-y-4">
            <div>
              <label className="text-xs font-semibold text-ink block mb-1">
                Doubt Title *
              </label>
              <input
                type="text"
                placeholder="e.g., Finding tension in pulley with friction (HC Verma Q14)"
                value={newTitle}
                onChange={(e) => setNewTitle(e.target.value)}
                className="w-full text-xs px-3 py-2 rounded-inner border border-hair bg-card text-ink focus:outline-none focus:ring-1 focus:ring-acc"
                required
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <Select
                  label="Subject"
                  required
                  value={newSubject}
                  onChange={(e) => setNewSubject(e.target.value)}
                  options={SUBJECT_OPTIONS.filter((s) => s !== 'All Subjects')}
                />
              </div>

              <div>
                <label className="text-xs font-semibold text-ink block mb-1">
                  Chapter / Topic
                </label>
                <input
                  type="text"
                  placeholder="e.g. Laws of Motion"
                  value={newChapter}
                  onChange={(e) => setNewChapter(e.target.value)}
                  className="w-full text-xs px-3 py-2 rounded-inner border border-hair bg-card text-ink focus:outline-none focus:ring-1 focus:ring-acc"
                />
              </div>
            </div>

            <div>
              <Textarea
                label="Detailed Explanation & Question"
                required
                rows={4}
                placeholder="Describe your doubt, what approach you tried, and where you are getting stuck..."
                value={newDescription}
                onChange={(e) => setNewDescription(e.target.value)}
              />
            </div>

            {/* Notebook Photo Upload */}
            <div>
              <label className="text-xs font-semibold text-ink block mb-1">
                Notebook / Textbook Photos (Optional)
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <label className="cursor-pointer px-3 py-1.5 rounded-ctrl border border-hair bg-ink/5 hover:bg-ink/10 text-xs text-ink-2 font-medium transition-all flex items-center gap-1.5">
                  <Camera className="w-3.5 h-3.5" />
                  <span>{uploadingImage ? 'Uploading...' : 'Attach Photo'}</span>
                  <input
                    type="file"
                    accept="image/*"
                    onChange={(e) => handleImageUpload(e, false)}
                    className="hidden"
                    disabled={uploadingImage}
                  />
                </label>
                {newImages.map((img, i) => (
                  <div key={i} className="relative group">
                    <img
                      src={img}
                      alt="attachment"
                      className="w-12 h-12 object-cover rounded-ctrl border border-hair"
                    />
                    <button
                      type="button"
                      onClick={() => setNewImages((prev) => prev.filter((_, idx) => idx !== i))}
                      className={`absolute -top-1.5 -right-1.5 bg-bad text-on-bad rounded-full w-4 h-4 text-micro flex items-center justify-center opacity-0 group-hover:opacity-100 transition-opacity`}
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-hair">
              <Button
                size="sm"
                variant="ghost"
                type="button"
                onClick={() => setShowAskModal(false)}
              >
                Cancel
              </Button>
              <Button size="sm" type="submit" disabled={submittingDoubt}>
                {submittingDoubt ? 'Posting...' : 'Post Doubt'}
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Modal: Doubt Thread & Answers */}
      {/* The thread used to appear only AFTER the request came back, so tapping
          a topic looked like it did nothing. `loadingThread` was set all along
          but never read — it is now shown. */}
      {loadingThread && !activeDoubt && (
        <Modal title="Loading thread…" open size="md">
          <div className="py-8 text-center">
            <LoadingSpinner message="Loading the discussion" />
          </div>
        </Modal>
      )}
      {activeDoubt && (
        <Modal
          title={`Doubt #${activeDoubt.doubt.id}: ${activeDoubt.doubt.subject}`}
          open={!!activeDoubt}
          onClose={() => setActiveDoubt(null)}
          size="2xl"
        >
          <div className="space-y-5 max-h-[75vh] overflow-y-auto pr-1">
            {/* Main Doubt Question */}
            <div className="p-4 rounded-inner bg-ink/[0.02] border border-hair space-y-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  {activeDoubt.doubt.status === 'resolved' ? (
                    <Badge variant="ok" size="xs">
                      Resolved
                    </Badge>
                  ) : (
                    <Badge variant="warn" size="xs">
                      Open
                    </Badge>
                  )}
                  <span className="text-xs font-semibold px-2 py-0.5 rounded bg-ink/5 text-ink-2">
                    {activeDoubt.doubt.subject}
                  </span>
                  {activeDoubt.doubt.chapter && (
                    <span className="text-xs text-ink-3">
                      • {activeDoubt.doubt.chapter}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  {activeDoubt.doubt.status !== 'resolved' &&
                    (isTeacherOrAdmin || Number(activeDoubt.doubt.student_id) === Number(user?.id)) && (
                    <Button
                      size="xs"
                      variant="secondary"
                      onClick={handleResolveDoubt}
                    >
                      Mark Resolved
                    </Button>
                  )}
                  <button
                    type="button"
                    onClick={(e) => handleToggleUpvote(activeDoubt.doubt.id, e)}
                    className={`flex items-center gap-1.5 px-2.5 py-1 rounded-ctrl border text-xs font-semibold transition-all ${
                      activeDoubt.doubt.has_upvoted
                        ? 'bg-acc/10 border-acc/40 text-acc'
                        : 'bg-ink/5 border-hair text-ink-2 hover:bg-ink/10'
                    }`}
                  >
                    <span>▲ Upvote</span>
                    <span>{activeDoubt.doubt.upvotes || 0}</span>
                  </button>
                </div>
              </div>

              <h2 className="text-h5 font-bold text-ink leading-snug">
                {activeDoubt.doubt.title}
              </h2>

              <p className="text-xs text-ink-2 whitespace-pre-wrap leading-relaxed">
                {activeDoubt.doubt.description}
              </p>

              {/* Doubt Images */}
              {activeDoubt.doubt.image_urls?.length > 0 && (
                <div className="space-y-1.5 pt-2">
                  <span className="text-micro font-semibold text-ink-3 block">
                    Attached Notebook Photos:
                  </span>
                  <div className="flex flex-wrap gap-2">
                    {activeDoubt.doubt.image_urls.map((img, idx) => (
                      <DoubtImageThumb
                        key={idx}
                        src={img}
                        alt="doubt notebook"
                        imgClass="w-32 h-24 object-cover"
                      />
                    ))}
                  </div>
                </div>
              )}

              <div className="pt-2 border-t border-hair text-micro text-ink-4">
                Posted by <strong className="text-ink-2">{activeDoubt.doubt.author_name}</strong> on{' '}
                {new Date(activeDoubt.doubt.created_at).toLocaleString('en-IN', {
                  day: '2-digit',
                  month: 'short',
                  year: 'numeric',
                  hour: '2-digit',
                  minute: '2-digit',
                })}
              </div>
            </div>

            {/* Answers Section */}
            <div className="space-y-3">
              <h3 className="text-fine font-bold uppercase tracking-wider text-ink-3">
                Solutions & Discussion ({activeDoubt.answers?.length || 0})
              </h3>

              {(!activeDoubt.answers || activeDoubt.answers.length === 0) ? (
                <div className="p-4 text-center text-xs text-ink-3 border border-dashed border-hair rounded-inner">
                  No solutions posted yet. Be the first to answer this doubt!
                </div>
              ) : (
                <div className="space-y-3">
                  {activeDoubt.answers.map((ans) => {
                    const isVerified = ans.is_verified_answer;
                    return (
                      <div
                        key={ans.id}
                        className={`p-3.5 rounded-inner border transition-all ${
                          isVerified
                            ? 'bg-ok/[0.04] border-ok/40 shadow-e-card'
                            : 'bg-card border-hair'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 mb-2">
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-semibold text-ink">
                              {ans.author_name}
                            </span>
                            <span className="text-micro px-1.5 py-0.5 rounded uppercase font-bold tracking-wider bg-ink/5 text-ink-3">
                              {ans.author_role}
                            </span>
                            {isVerified && (
                              <Badge variant="ok" size="xs">
                                Verified Solution by Teacher
                              </Badge>
                            )}
                          </div>

                          {/* Teacher / Admin Action: Mark Verified */}
                          {isTeacherOrAdmin && !isVerified && (
                            <Button
                              size="xs"
                              variant="outline"
                              onClick={() => handleVerifyAnswer(ans.id)}
                              className="flex items-center gap-1"
                            >
                              <Check className="w-3.5 h-3.5" /> Verify as Answer
                            </Button>
                          )}
                        </div>

                        <p className="text-xs text-ink-2 whitespace-pre-wrap leading-relaxed">
                          {ans.answer_text}
                        </p>

                        {/* Answer Images */}
                        {ans.image_urls?.length > 0 && (
                          <div className="flex flex-wrap gap-2 pt-2">
                            {ans.image_urls.map((img, i) => (
                              <DoubtImageThumb
                                key={i}
                                src={img}
                                alt="solution notebook"
                                imgClass="w-28 h-20 object-cover"
                              />
                            ))}
                          </div>
                        )}

                        <div className="pt-2 mt-2 border-t border-hair text-micro text-ink-4">
                          {new Date(ans.created_at).toLocaleString('en-IN', {
                            day: '2-digit',
                            month: 'short',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Answer Input Box */}
            <form onSubmit={handlePostAnswer} className="p-4 rounded-inner bg-ink/[0.02] border border-hair space-y-3">
              <Textarea
                label="Post Your Solution / Explanation"
                required
                rows={3}
                placeholder="Write step-by-step solution, mathematical reasoning, or hints..."
                value={answerText}
                onChange={(e) => setAnswerText(e.target.value)}
              />

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <label className="cursor-pointer px-2.5 py-1.5 rounded-ctrl border border-hair bg-card hover:bg-ink/5 text-xs text-ink-2 font-medium transition-all flex items-center gap-1.5">
                    <Camera className="w-3.5 h-3.5" />
                    <span>{uploadingImage ? 'Uploading...' : 'Attach Solution Photo'}</span>
                    <input
                      type="file"
                      accept="image/*"
                      onChange={(e) => handleImageUpload(e, true)}
                      className="hidden"
                      disabled={uploadingImage}
                    />
                  </label>
                  {answerImages.length > 0 && (
                    <span className="text-micro text-ok-ink font-medium">
                      {answerImages.length} photo(s) attached
                    </span>
                  )}
                </div>

                <Button size="xs" type="submit" disabled={submittingAnswer}>
                  {submittingAnswer ? 'Submitting...' : 'Post Solution'}
                </Button>
              </div>
            </form>
          </div>
        </Modal>
      )}
    </div>
  );
}
