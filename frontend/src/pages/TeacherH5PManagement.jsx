import { useState, useEffect, useRef } from 'react';
import PageShell from '../components/PageShell';
import Card from '../components/Card';
import Button from '../components/Button';
import SendEmailButton from '../components/SendEmailButton';

import Badge from '../components/Badge';
import CohortPicker from '../components/CohortPicker';
import Modal from '../components/Modal';
import StatBand from '../components/StatBand';
import EmptyState from '../components/EmptyState';
import { PresentationIcon, ArrowUpTrayIcon } from '../components/Icon';
import { SkeletonLine } from '../components/Skeleton';
import Input from '../components/Input';
import Textarea from '../components/ui/Textarea';
import Checkbox from '../components/ui/Checkbox';
import Select from '../components/ui/Select';
import H5PPlayerView from '../components/H5P/H5PPlayerView';
import { useAuthStore } from '../stores/authStore';
import api from '../services/api';
import toast from 'react-hot-toast';
import { useConfirm } from '../hooks/useConfirm';

const BLANK_FORM = { title: '', description: '', content_json: '', is_quiz: false, is_lesson: true };

export default function TeacherH5PManagement({ embedded = false } = {}) {
  const confirm = useConfirm();
  const user = useAuthStore(s => s.user);
  const [batches, setBatches] = useState([]);
  const [selectedBatch, setSelectedBatch] = useState(null);
  const [contents, setContents] = useState([]);
  const [loadingBatches, setLoadingBatches] = useState(true);
  const [loadingContents, setLoadingContents] = useState(false);
  const [showForm, setShowForm] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [form, setForm] = useState(BLANK_FORM);
  const [editingContent, setEditingContent] = useState(null);
  const [previewContent, setPreviewContent] = useState(null);
  // Installed H5P libraries: the picker and the upload flow both read this.
  // An empty list does not block the form — the server names the missing
  // library at save time — but the picker says so honestly.
  const [libraries, setLibraries] = useState([]);
  const [loadingLibraries, setLoadingLibraries] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [packageFile, setPackageFile] = useState(null);
  const packageInputRef = useRef(null);

  // Anything typed into the module form that a collapse or a cohort switch
  // would have thrown away. The Content-JSON field is the one that takes real
  // effort to rebuild, so it counts on its own.
  const formHasDraft = Boolean(
    form.title.trim() || form.description.trim() || form.content_json.trim() || packageFile
  );

  const toggleForm = () => {
    if (showForm) {
      // This header button is a view switch, not a Discard. The paths that do
      // mean start-over (Save, Cancel) reset the form themselves, so text in
      // the fields when we collapse here is always worth keeping.
      setShowForm(false);
      return;
    }
    setShowForm(true);
  };

  const requestCancelForm = async () => {
    if (formHasDraft) {
      const discard = await confirm({
        title: 'Discard this content?',
        message: 'The title, description, module JSON or package selected here has not been saved.',
        confirmLabel: 'Discard',
        cancelLabel: 'Keep editing',
        tone: 'danger',
      });
      if (!discard) return;
    }
    setShowForm(false);
    setEditingContent(null);
    setForm(BLANK_FORM);
    setPackageFile(null);
    if (packageInputRef.current) packageInputRef.current.value = '';
  };

  // `fetchX` sets state, so it is re-created on every render and cannot be a
  // dependency (the effect would re-run on every render); it also cannot be
  // wrapped in useCallback, because the React Compiler rejects memoising a
  // state writer. The listed deps are the intended trigger points.
  useEffect(() => { fetchBatches(); }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    let cancelled = false;
    api.get('/h5p/libraries/installed')
      .then((res) => {
        if (cancelled) return;
        setLibraries((res.data.libraries || []).filter((l) => l.runnable !== false));
      })
      .catch(() => {
        // The picker degrades to free text; the server still validates at save.
        if (!cancelled) setLibraries([]);
      })
      .finally(() => { if (!cancelled) setLoadingLibraries(false); });
    return () => { cancelled = true; };
  }, []);
  // (fetchBatches is a hoisted declaration, so the rule does not ask for it)
  useEffect(() => { if (selectedBatch) fetchContents(); }, [selectedBatch]); // eslint-disable-line react-hooks/exhaustive-deps

  async function fetchBatches() {
    try {
      const res = (user.role === 'admin' || user.role === 'sub_admin')
        ? await api.get('/batches')
        : await api.get(`/batches/teacher/${user.id}/batches`);
      setBatches(res.data.batches || []);
    } catch { toast.error('Failed to load batches'); }
    finally { setLoadingBatches(false); }
  }

  async function fetchContents() {
    if (!selectedBatch) return;
    setLoadingContents(true);
    try {
      const res = await api.get(`/h5p/batch/${selectedBatch.id}`);
      setContents(res.data.h5pContent || []);
    } catch { toast.error('Failed to load H5P content'); }
    finally { setLoadingContents(false); }
  }

  // Stamp the picked library into the JSON the teacher is writing. The
  // textarea stays the single source of truth — the picker only writes the
  // `library` key — so hand edits are never clobbered, and unparseable JSON
  // refuses the stamp instead of destroying the draft.
  const stampLibraryIntoJson = (uberName) => {
    if (!uberName) return;
    let parsed = {};
    const raw = form.content_json.trim();
    if (raw) {
      try {
        parsed = JSON.parse(raw);
      } catch {
        toast.error('Content JSON does not parse — fix it first, then pick the type again.');
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        toast.error('Content JSON must be an object.');
        return;
      }
    }
    setForm((f) => ({ ...f, content_json: JSON.stringify({ ...parsed, library: uberName }, null, 2) }));
  };

  const currentLibraryInJson = (() => {
    try {
      const parsed = JSON.parse(form.content_json || '{}');
      return typeof parsed?.library === 'string' ? parsed.library : '';
    } catch {
      return '';
    }
  })();

  const handlePackageUpload = async () => {
    if (!packageFile) return toast.error('Choose a .h5p file first');
    if (!selectedBatch) return toast.error('Please select a batch first');
    setUploading(true);
    try {
      const data = new FormData();
      data.append('package', packageFile);
      data.append('batch_id', selectedBatch.id);
      if (form.title.trim()) data.append('title', form.title.trim());
      if (form.description.trim()) data.append('description', form.description.trim());
      data.append('is_quiz', String(form.is_quiz));
      data.append('is_lesson', String(form.is_lesson));
      const res = await api.post('/h5p/upload', data);
      const installed = res.data?.installedLibraries?.length || 0;
      toast.success(`Imported "${res.data?.h5pContent?.title || packageFile.name}"${installed ? ` (+${installed} ${installed === 1 ? 'library' : 'libraries'})` : ''}`);
      setPackageFile(null);
      if (packageInputRef.current) packageInputRef.current.value = '';
      setShowForm(false);
      setEditingContent(null);
      setForm(BLANK_FORM);
      fetchContents();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Import failed');
    } finally {
      setUploading(false);
    }
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!selectedBatch) return toast.error('Please select a batch first');
    if (!form.title.trim()) return toast.error('Title is required');
    setSubmitting(true);
    try {
      if (editingContent) {
        await api.put(`/h5p/${editingContent.id}`, {
          title: form.title,
          description: form.description,
          content_json: form.content_json || '{}',
          is_quiz: form.is_quiz,
          is_lesson: form.is_lesson,
        });
        toast.success('H5P content updated!');
      } else {
        await api.post('/h5p/', {
          batch_id: selectedBatch.id,
          title: form.title,
          description: form.description,
          content_json: form.content_json || '{}',
          is_quiz: form.is_quiz,
          is_lesson: form.is_lesson,
          is_published: true,
        });
        toast.success('H5P content created!');
      }
      setForm(BLANK_FORM);
      setEditingContent(null);
      setShowForm(false);
      fetchContents();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to save content');
    } finally { setSubmitting(false); }
  };

  const handleEdit = (content) => {
    setEditingContent(content);
    setForm({
      title: content.title,
      description: content.description || '',
      content_json: content.content_json ? JSON.stringify(content.content_json, null, 2) : '',
      is_quiz: content.is_quiz || false,
      is_lesson: content.is_lesson || false,
    });
    setShowForm(true);
  };

  const handleDelete = async (id) => {
    if (!(await confirm('Delete this H5P content?'))) return;
    try {
      await api.delete(`/h5p/${id}`);
      toast.success('Deleted');
      setContents(contents.filter(c => c.id !== id));
    } catch { toast.error('Failed to delete'); }
  };

  const handlePublishToggle = async (content) => {
    try {
      await api.put(`/h5p/${content.id}`, { is_published: !content.is_published });
      toast.success(content.is_published ? 'Unpublished' : 'Published');
      fetchContents();
    } catch { toast.error('Failed to update'); }
  };

  const kpiStats = [
    { label: 'Total Modules', value: contents.length },
    { label: 'Published', value: contents.filter(c => c.is_published).length, tone: 'text-ok' },
    { label: 'Quizzes', value: contents.filter(c => c.is_quiz).length, tone: 'text-acc' },
    { label: 'Lessons', value: contents.filter(c => c.is_lesson).length },
  ];

  return (
    <PageShell embedded={embedded}>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* §4.7 Page Header Rhythm */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">
              Interactive Curriculum
            </p>
            <h1 className="text-page-title font-bold text-ink tracking-tight font-display">
              H5P Interactive Content
            </h1>
            <p className="text-body-sm text-ink-3 mt-1">
              Create and manage interactive assessments, quizzes, and multimedia lessons
            </p>
          </div>
          {selectedBatch && (
            <div className="flex flex-wrap gap-2">
            <SendEmailButton batchId={selectedBatch.id} label="Email batch" />
            <Button onClick={toggleForm}>
              {showForm ? 'View Content' : '+ Add Content'}
            </Button>
            </div>
          )}
        </div>

        {selectedBatch && (
          <StatBand stats={kpiStats} items={kpiStats} />
        )}

        {/* Cohort switcher — one wrapping picker, native select on small screens */}
        {loadingBatches ? (
          // Mirrors the settled CohortPicker frame — label row plus a bordered
          // inset band of pills — so the switcher does not change height when
          // the batch list lands.
          <div aria-hidden="true">
            <span className="mb-1.5 block text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">
              Assigned Cohorts
            </span>
            <div className="flex flex-wrap items-stretch gap-2 rounded-card border border-hair bg-inset p-2">
              {[0, 1, 2].map((i) => (
                <div key={i} className="h-11 w-40 animate-pulse rounded-inner bg-tile" />
              ))}
            </div>
          </div>
        ) : (
          <CohortPicker
            label="Assigned Cohorts"
            cohorts={batches.map((b) => ({
              id: b.id,
              name: b.name,
              meta: [b.course_title, [b.language, b.level].filter(Boolean).join(' · ')].filter(Boolean).join(' · '),
              count: b.student_count,
            }))}
            value={selectedBatch?.id}
            // Switching cohort used to fold the module form away, taking a
            // half-written Content JSON with it. Only the target changes now.
            onChange={(id) => {
              setSelectedBatch(batches.find((b) => String(b.id) === String(id)) || null);
            }}
          />
        )}

        {!selectedBatch ? (
          <Card>
            <EmptyState
              icon={PresentationIcon}
              title="Select a cohort to manage H5P modules"
              helper="Choose an assigned cohort above to view published interactive materials or assemble new content."
            />
          </Card>
        ) : showForm ? (
          <section className="bg-card rounded-card border border-hair p-4 sm:p-6 shadow-e-card">
            <div className="flex items-center justify-between gap-3 pb-4 mb-5 border-b border-hair">
              <div className="min-w-0">
                <h3 className="text-h5 font-bold text-ink break-words">
                  {editingContent ? `Edit: ${editingContent.title}` : `New H5P Content for ${selectedBatch.name}`}
                </h3>
                <p className="text-xs text-ink-3 mt-0.5">Fill in the module details and metadata</p>
              </div>
              <Badge variant="accent" className="shrink-0">{selectedBatch.language} {selectedBatch.level}</Badge>
            </div>

            <form onSubmit={handleSubmit} className="space-y-5 max-w-2xl">
              {!editingContent && (
                <fieldset className="space-y-3.5 rounded-inner border border-dashed border-hair bg-inset p-4">
                  <legend className="eyebrow px-1 text-ink-3">Import package</legend>
                  <p className="text-fine text-ink-3">
                    Have the activity as a <span className="font-mono">.h5p</span> file? Importing installs
                    its content type (if new) and creates the module in one step — any type works, not
                    just the ones below.
                  </p>
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <label className="inline-flex h-10 flex-1 cursor-pointer items-center gap-2 rounded-ctrl border border-hair bg-card px-3 text-body-sm text-ink-2 transition-colors hover:border-acc">
                      <ArrowUpTrayIcon className="h-4 w-4 shrink-0 text-ink-4" aria-hidden="true" />
                      <span className="truncate">{packageFile ? packageFile.name : 'Choose a .h5p file…'}</span>
                      <input
                        ref={packageInputRef}
                        type="file"
                        accept=".h5p,application/zip"
                        className="sr-only"
                        onChange={(e) => setPackageFile(e.target.files?.[0] || null)}
                      />
                    </label>
                    <Button
                      type="button"
                      variant="secondary"
                      className="h-10 shrink-0"
                      loading={uploading}
                      disabled={!packageFile || uploading}
                      onClick={handlePackageUpload}
                    >
                      Import &amp; Create
                    </Button>
                  </div>
                </fieldset>
              )}

              <fieldset className="space-y-3.5">
                <legend className="eyebrow mb-2.5 text-ink-3">Module</legend>
                <Input
                  label="Title"
                  required
                  value={form.title}
                  onChange={e => setForm({ ...form, title: e.target.value })}
                  placeholder="e.g. Vocabulary Quiz - Unit 1"
                />
                <Textarea
                  label="Description"
                  hint="Shown to students above the module."
                  rows={2}
                  autoGrow
                  value={form.description}
                  onChange={e => setForm({ ...form, description: e.target.value })}
                  placeholder="Brief summary or instructions for students"
                />
              </fieldset>

              <fieldset className="border-t border-hair pt-4 space-y-3.5">
                <legend className="eyebrow mb-2.5 text-ink-3">Content JSON</legend>
                <Select
                  label="Content type"
                  hint={loadingLibraries ? 'Loading installed types…' : `${libraries.length} types installed on this server. Picking one stamps it into the JSON below.`}
                  value={currentLibraryInJson && libraries.some((l) => `${l.machineName} ${l.majorVersion}.${l.minorVersion}` === currentLibraryInJson) ? currentLibraryInJson : ''}
                  placeholder={loadingLibraries ? 'Loading…' : 'Pick a type to stamp it into the JSON…'}
                  disabled={loadingLibraries || libraries.length === 0}
                  onChange={(e) => stampLibraryIntoJson(e.target.value)}
                  options={libraries.map((l) => ({
                    value: `${l.machineName} ${l.majorVersion}.${l.minorVersion}`,
                    label: `${l.title || l.machineName} (${l.majorVersion}.${l.minorVersion})`,
                  }))}
                />
                <Textarea
                  label="Content JSON"
                  hint="Optional. Leave empty to publish a placeholder unit you fill in later."
                  rows={4}
                  spellCheck={false}
                  className="font-mono text-fine bg-slab"
                  value={form.content_json}
                  onChange={e => setForm({ ...form, content_json: e.target.value })}
                  placeholder='{"params": {}, "library": "H5P.MultiChoice 1.16"}'
                />
              </fieldset>

              <fieldset className="border-t border-hair pt-4">
                <legend className="eyebrow mb-2.5 text-ink-3">Type</legend>
                <div className="flex flex-wrap items-start gap-x-8 gap-y-2.5">
                  <Checkbox
                    checked={form.is_quiz}
                    onChange={e => setForm({ ...form, is_quiz: e.target.checked })}
                    label="Graded Quiz"
                    helper="Counts toward the cohort's assessment record."
                  />
                  <Checkbox
                    checked={form.is_lesson}
                    onChange={e => setForm({ ...form, is_lesson: e.target.checked })}
                    label="Interactive Lesson"
                    helper="Study material; no score is recorded."
                  />
                </div>
              </fieldset>

              <div className="flex flex-col-reverse gap-2 border-t border-hair pt-4 sm:flex-row sm:gap-3">
                <Button type="submit" loading={submitting} className="h-10 flex-1">
                  {editingContent ? 'Update Content' : 'Publish H5P Content'}
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  className="h-10"
                  onClick={requestCancelForm}
                >
                  Cancel
                </Button>
              </div>
            </form>
          </section>
        ) : (
          <section className="bg-card rounded-card border border-hair p-4 sm:p-6 shadow-e-card space-y-4">
            <div className="flex items-center justify-between gap-3 pb-3 border-b border-hair">
              <div className="min-w-0">
                <h3 className="text-h5 font-bold text-ink break-words">Modules in {selectedBatch.name}</h3>
                <p className="text-xs text-ink-3 mt-0.5">{selectedBatch.language} {selectedBatch.level}</p>
              </div>
              <span className="text-xs text-ink-4 tabular-nums font-mono shrink-0">{contents.length} modules</span>
            </div>

            {loadingContents ? (
              // One block per settled row: title + badge chips on the left, the
              // four action pills on the right. The previous thin two-line rows
              // collapsed the panel to half its loaded height.
              <div className="space-y-3" aria-hidden="true">
                {[0, 1, 2, 3].map((i) => (
                  <div key={i} className="flex items-start justify-between gap-3 rounded-card border border-hair bg-card p-4">
                    <div className="min-w-0 flex-1 space-y-2.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <SkeletonLine width="w-2/5" height="h-3.5" />
                        <SkeletonLine width="w-12" height="h-6" className="rounded-full" />
                        <SkeletonLine width="w-16" height="h-6" className="rounded-full" />
                      </div>
                      <SkeletonLine width="w-3/5" height="h-3" />
                      <SkeletonLine width="w-24" height="h-2.5" />
                    </div>
                    <div className="hidden shrink-0 items-center gap-2 sm:flex">
                      {[0, 1, 2, 3].map((j) => (
                        <SkeletonLine key={j} width="w-16" height="h-8" className="rounded-full" />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            ) : contents.length === 0 ? (
              <EmptyState
                icon={PresentationIcon}
                title="No H5P content yet"
                helper="Interactive assessments and multimedia units uploaded to this cohort will appear here."
                action={<Button size="sm" className="h-10" onClick={() => setShowForm(true)}>Add First Content</Button>}
              />
            ) : (
              <div className="space-y-3">
                {contents.map(c => (
                  <div
                    key={c.id}
                    className="p-4 rounded-card border border-hair bg-card hover:border-hairS hover:shadow-e-card transition-all"
                  >
                    <div className="flex items-start justify-between gap-3 flex-wrap">
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 flex-wrap mb-1.5">
                          <h4 className="font-bold text-label-sm text-ink">{c.title}</h4>
                          {c.is_quiz && <Badge variant="accent">Quiz</Badge>}
                          {c.is_lesson && <Badge variant="ok">Lesson</Badge>}
                          <Badge variant={c.is_published ? 'ok' : 'neutral'}>
                            {c.is_published ? 'Published' : 'Draft'}
                          </Badge>
                        </div>
                        {c.description && <p className="text-xs text-ink-3 line-clamp-2">{c.description}</p>}
                        <p className="text-micro text-ink-4 mt-2 font-mono tabular-nums">
                          Added {new Date(c.created_at).toLocaleDateString('en-IN')}
                        </p>
                      </div>
                      <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto sm:shrink-0">
                        <Button size="xs" variant="secondary" className="h-10 sm:h-8" onClick={() => setPreviewContent(c)}>
                          Preview
                        </Button>
                        <Button size="xs" variant="secondary" className="h-10 sm:h-8" onClick={() => handleEdit(c)}>
                          Edit
                        </Button>
                        <Button
                          size="xs"
                          variant="secondary"
                          className="h-10 sm:h-8"
                          onClick={() => handlePublishToggle(c)}
                        >
                          {c.is_published ? 'Unpublish' : 'Publish'}
                        </Button>
                        <Button
                          size="xs"
                          variant="danger"
                          className="h-10 sm:h-8"
                          onClick={() => handleDelete(c.id)}
                        >
                          Delete
                        </Button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* H5P Preview Modal */}
        <Modal
          open={!!previewContent}
          onClose={() => setPreviewContent(null)}
          title={previewContent?.title || 'Preview'}
          subtitle={previewContent?.description || 'Interactive module preview'}
          size="xl"
          footer={
            <div className="pt-3 border-t border-hair flex justify-end">
              <Button variant="secondary" onClick={() => setPreviewContent(null)}>
                Close Preview
              </Button>
            </div>
          }
        >
          {previewContent && (
            <div className="w-full">
              <H5PPlayerView
                content={previewContent}
                chrome={false}
                onComplete={({ score }) => {
                  toast.success(`Preview completed! Score: ${Math.round(score * 100)}%`);
                }}
              />
            </div>
          )}
        </Modal>
      </div>
    </PageShell>
  );
}
