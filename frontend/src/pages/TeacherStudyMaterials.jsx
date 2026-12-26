import PageShell from '../components/PageShell';
import { useState, useEffect } from 'react';
import Card from '../components/Card';
import Button from '../components/Button';
import SendEmailButton from '../components/SendEmailButton';

import Badge from '../components/Badge';
import CohortPicker from '../components/CohortPicker';
import Segmented from '../components/Segmented';
import Modal from '../components/Modal';
import StatBand from '../components/StatBand';
import EmptyState from '../components/EmptyState';
import { signedFileUrl, useFileUrl } from '../utils/fileUrl';

function SignedMaterialAnchor({ filePath, externalUrl }) {
  const signed = useFileUrl(filePath || '');
  const href = filePath ? (signed || '#') : externalUrl;
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      onClick={async (e) => {
        if (filePath && !signed) {
          e.preventDefault();
          const url = await signedFileUrl(filePath);
          if (url) window.open(url, '_blank', 'noopener,noreferrer');
        }
      }}
      className="inline-flex h-10 items-center rounded-ctrl border border-hair bg-acc-tint px-3 text-xs font-semibold text-acc transition-colors hover:bg-acc/10 active:bg-acc/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 sm:h-9"
    >
      Open File ↗
    </a>
  );
}
import {
  DocumentIcon, VideoIcon, LinkIcon, PaperClipIcon,
  PhotoIcon, MusicalNoteIcon, PresentationIcon, NoteIcon,
  FolderIcon, ArrowUpTrayIcon,
} from '../components/Icon';
import { SkeletonCard, SkeletonListPage } from '../components/Skeleton';
import { useAuthStore } from '../stores/authStore';
import { useConfirm } from '../hooks/useConfirm';
import Select from '../components/ui/Select';
import Textarea from '../components/ui/Textarea';
import api from '../services/api';
import toast from 'react-hot-toast';

export default function TeacherStudyMaterials({ embedded = false } = {}) {
  const confirm = useConfirm();
  const user = useAuthStore(s => s.user);
  const [batches, setBatches] = useState([]);
  const [selectedBatch, setSelectedBatch] = useState(null);
  const [materials, setMaterials] = useState([]);
  const [loadingBatches, setLoadingBatches] = useState(true);
  const [loadingMaterials, setLoadingMaterials] = useState(false);
  const [showUploadModal, setShowUploadModal] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [uploadType, setUploadType] = useState('file');
  const [form, setForm] = useState({ title: '', description: '', type: 'pdf', external_url: '', file: null });

  // These two fetchers cannot be listed as dependencies: they are re-created on
  // every render (they set state, so `useCallback` around them is rejected by the
  // React Compiler as "existing memoization could not be preserved"), and adding
  // them would therefore re-run the effect on every render. The dependency sets
  // below are the intended ones: load once per teacher, and reload materials
  // whenever the selected batch changes.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { fetchBatches(); }, []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (selectedBatch) fetchMaterials(); }, [selectedBatch]);

  async function fetchBatches() {
    try {
      const res = user?.role === 'admin'
        ? await api.get('/batches')
        : await api.get(`/batches/teacher/${user?.id}/batches`);
      const list = res.data.batches || [];
      setBatches(list);
      if (list.length > 0) setSelectedBatch(list[0]);
    } catch {
      toast.error('Failed to load cohorts');
    } finally {
      setLoadingBatches(false);
    }
  }


  async function fetchMaterials() {
    if (!selectedBatch) return;
    setLoadingMaterials(true);
    try {
      const res = await api.get(`/study-materials/batch/${selectedBatch.id}`);
      setMaterials(res.data.materials || []);
    } catch {
      toast.error('Failed to load study materials');
    } finally {
      setLoadingMaterials(false);
    }
  }

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (!selectedBatch) return toast.error('Please select a batch first');
    if (!form.title.trim()) return toast.error('Title is required');
    setSubmitting(true);
    try {
      const data = new FormData();
      data.append('title', form.title);
      data.append('description', form.description);
      data.append('type', form.type);
      data.append('batch_id', selectedBatch.id);
      if (uploadType === 'file' && form.file) {
        data.append('file', form.file);
      } else if (uploadType === 'link' && form.external_url) {
        data.append('external_url', form.external_url);
      }
      await api.post('/study-materials', data, {
        headers: { 'Content-Type': 'multipart/form-data' }
      });
      toast.success('Material published!');
      setForm({ title: '', description: '', type: 'pdf', external_url: '', file: null });
      setShowUploadModal(false);
      fetchMaterials();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Upload failed');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDelete = async (id) => {
    if (!(await confirm({ title: 'Delete Study Material?', message: 'Are you sure you want to delete this study material?', confirmLabel: 'Delete', tone: 'danger' }))) return;
    try {
      await api.delete(`/study-materials/${id}`);
      toast.success('Material deleted');
      setMaterials(materials.filter(m => m.id !== id));
    } catch {
      toast.error('Failed to delete material');
    }
  };

  const getTypeIcon = (type) => {
    const map = {
      pdf: <DocumentIcon className="w-4 h-4 text-acc" />,
      ppt: <PresentationIcon className="w-4 h-4 text-acc" />,
      video: <VideoIcon className="w-4 h-4 text-acc" />,
      audio: <MusicalNoteIcon className="w-4 h-4 text-acc" />,
      image: <PhotoIcon className="w-4 h-4 text-acc" />,
      link: <LinkIcon className="w-4 h-4 text-acc" />,
      document: <NoteIcon className="w-4 h-4 text-acc" />,
      other: <PaperClipIcon className="w-4 h-4 text-acc" />,
    };
    return map[type] || <PaperClipIcon className="w-4 h-4 text-acc" />;
  };

  if (loadingBatches) {
    return (
      <PageShell embedded={embedded}>
        <div className="max-w-7xl mx-auto space-y-6">
          <SkeletonListPage rows={4} />
        </div>
      </PageShell>
    );
  }

  const docCount = materials.filter(m => ['pdf', 'ppt', 'document', 'image'].includes(m.type)).length;
  const mediaCount = materials.filter(m => ['audio', 'video'].includes(m.type)).length;
  const linkCount = materials.filter(m => m.type === 'link' || (!!m.external_url && !m.file_url)).length;
  const kpiStats = [
    { label: 'Total Materials', value: materials.length },
    { label: 'Documents / PDFs', value: docCount, tone: 'text-acc' },
    { label: 'Audio / Video', value: mediaCount, tone: 'text-ok' },
    { label: 'External Links', value: linkCount },
  ];

  return (
    <PageShell embedded={embedded}>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* §4.7 Page Header Rhythm */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">
              Curriculum Management
            </p>
            <h1 className="text-page-title font-bold text-ink tracking-tight font-display">
              Study Materials Management
            </h1>
            <p className="text-body-sm text-ink-3 mt-1">
              Upload and organize learning handouts, worksheets, and lecture slides
            </p>
          </div>
          {selectedBatch && (
            <div className="flex flex-wrap gap-2">
              <SendEmailButton batchId={selectedBatch.id} label="Email batch" size="sm" className="h-10 sm:h-9" />
              <Button size="sm" className="h-10 sm:h-9" onClick={() => setShowUploadModal(true)}>
                + Upload Resource
              </Button>
            </div>
          )}
        </div>

        <StatBand stats={kpiStats} items={kpiStats} />

        {/* Cohort switcher — wraps inside its own inset track at every width */}
        {batches.length > 0 && (
          <CohortPicker
            label="Assigned Cohorts"
            cohorts={batches.map((b) => ({
              id: b.id,
              name: b.name,
              meta: [b.course_title, [b.language, b.level].filter(Boolean).join(' · ')].filter(Boolean).join(' · '),
              count: b.student_count,
            }))}
            value={selectedBatch?.id}
            onChange={(id) => setSelectedBatch(batches.find((b) => String(b.id) === String(id)) || null)}
          />
        )}

        {/* Materials List */}
        {!selectedBatch ? (
          <Card>
            <EmptyState icon={FolderIcon} title="No cohorts available" helper="Cohorts assigned to your profile will appear here." />
          </Card>
        ) : loadingMaterials ? (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {[0, 1, 2, 3].map((i) => <SkeletonCard key={i} />)}
          </div>
        ) : materials.length === 0 ? (
          <Card>
            <EmptyState
              icon={ArrowUpTrayIcon}
              title="No study materials yet"
              helper={`No study materials published for ${selectedBatch.name} yet.`}
              action={<Button size="sm" className="h-10" onClick={() => setShowUploadModal(true)}>Upload First Material</Button>}
            />
          </Card>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {materials.map(m => (
              <div
                key={m.id}
                className="bg-card rounded-card border border-hair shadow-e-card hover:border-hairS hover:shadow-e-float transition-all p-4 sm:p-5 flex flex-col justify-between gap-4"
              >
                <div className="flex items-start gap-3.5">
                  <div className="w-10 h-10 rounded-ctrl bg-acc-tint text-acc flex items-center justify-center shrink-0 border border-hair">
                    {getTypeIcon(m.type)}
                  </div>
                  <div className="min-w-0 flex-1">
                    <h3 className="font-bold text-label-sm text-ink truncate">{m.title}</h3>
                    {m.description && (
                      <p className="text-xs text-ink-3 line-clamp-2 mt-1 leading-relaxed">{m.description}</p>
                    )}
                    <div className="flex items-center gap-2 mt-2 flex-wrap">
                      <Badge variant="accent">{m.type}</Badge>
                      <span className="text-micro text-ink-4 font-mono tabular-nums">
                        {new Date(m.created_at).toLocaleDateString('en-IN')}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-end gap-2 pt-3 border-t border-hair">
                  {(m.file_url || m.external_url) && (

                  <SignedMaterialAnchor filePath={m.file_url} externalUrl={m.external_url} />






                  )}
                  <Button
                    size="xs"
                    variant="danger"
                    className="h-10 sm:h-8"
                    onClick={() => handleDelete(m.id)}
                    title="Delete resource"
                  >
                    Delete
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Upload Modal */}
        <Modal
          open={showUploadModal}
          onClose={() => setShowUploadModal(false)}
          title="Upload Study Material"
          subtitle={selectedBatch?.name}
          size="md"
        >
          <form onSubmit={handleSubmit} className="space-y-4">
            <Segmented
              ariaLabel="Upload type"
              fullWidth
              value={uploadType}
              onChange={setUploadType}
              options={[
                { value: 'file', label: 'File Upload', icon: ArrowUpTrayIcon },
                { value: 'link', label: 'Web Link', icon: LinkIcon },
              ]}
            />

            <div>
              <label className="block text-xs font-semibold mb-1 text-ink-2">Material Title *</label>
              <input
                required
                value={form.title}
                onChange={e => setForm({ ...form, title: e.target.value })}
                placeholder="e.g. Unit 1 Grammar Notes"
                className="w-full h-9 px-3 rounded-ctrl border border-hair text-sm bg-card text-ink focus:outline-none focus:border-acc focus:ring-1 focus:ring-acc"
              />
            </div>

            <div>
              <Textarea
                label="Description"
                rows={2}
                value={form.description}
                onChange={e => setForm({ ...form, description: e.target.value })}
                placeholder="Brief summary or instructions..."
                className="w-full p-3 rounded-ctrl border border-hair text-sm bg-card text-ink focus:outline-none focus:border-acc focus:ring-1 focus:ring-acc resize-none"
              />
            </div>

            <div>
              <Select
                label="Format"
                size="sm"
                value={form.type}
                onChange={e => setForm({ ...form, type: e.target.value })}
                className="w-full h-9 px-3 rounded-ctrl border border-hair text-sm bg-card text-ink focus:outline-none focus:border-acc focus:ring-1 focus:ring-acc"
              >
                <option value="pdf">PDF Document</option>
                <option value="ppt">Presentation (PPT)</option>
                <option value="video">Video Recording</option>
                <option value="audio">Audio Track</option>
                <option value="image">Image / Diagram</option>
                <option value="document">Word Doc</option>
                <option value="link">External Link</option>
                <option value="other">Other Asset</option>
              </Select>
            </div>

            {uploadType === 'file' ? (
              <div>
                <label className="block text-xs font-semibold mb-1 text-ink-2">File Attachment *</label>
                <input
                  type="file"
                  required
                  onChange={e => setForm({ ...form, file: e.target.files[0] })}
                  className="w-full text-xs text-ink-3 file:mr-3 file:py-1.5 file:px-3 file:rounded-ctrl file:border-0 file:text-xs file:font-semibold file:bg-acc-tint file:text-acc hover:file:bg-acc/20 cursor-pointer"
                />
              </div>
            ) : (
              <div>
                <label className="block text-xs font-semibold mb-1 text-ink-2">Resource URL *</label>
                <input
                  type="url"
                  required
                  value={form.external_url}
                  onChange={e => setForm({ ...form, external_url: e.target.value })}
                  placeholder="https://drive.google.com/..."
                  className="w-full h-9 px-3 rounded-ctrl border border-hair text-sm bg-card text-ink focus:outline-none focus:border-acc focus:ring-1 focus:ring-acc"
                />
              </div>
            )}

            <div className="flex flex-col-reverse gap-2.5 pt-2 sm:flex-row">
              <Button size="sm" type="submit" className="h-10 flex-1" disabled={submitting}>
                {submitting ? 'Uploading...' : 'Publish Material'}
              </Button>
              <Button size="sm" type="button" variant="secondary" className="h-10 flex-1" onClick={() => setShowUploadModal(false)}>
                Cancel
              </Button>
            </div>
          </form>
        </Modal>
      </div>
    </PageShell>
  );
}
