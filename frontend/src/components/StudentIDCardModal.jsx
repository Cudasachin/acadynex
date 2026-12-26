import React, { useState, useEffect } from 'react';
import toast from 'react-hot-toast';
import Button from './Button';
import Modal from './Modal';
import Select from './ui/Select';
import api from '../services/api';
import { printElement } from '../utils/print';
import { useFileUrl } from '../utils/fileUrl';
import { useAuthStore } from '../stores/authStore';

const PHOTO_MAX_BYTES = 5 * 1024 * 1024;

// The card is laid out in millimetres so the on-screen preview and the printed
// card are the same artefact: 85.6 × 54 mm is the landscape CR80 format.
// @page is set inside the printable container because `printElement` copies
// that container's own stylesheet into the print window.
const SINGLE_PRINT_CSS = `
  @media print {
    @page { size: 90mm 60mm; margin: 2mm; }
    html, body {
      margin: 0 !important;
      padding: 0 !important;
      background: #fff !important;
    }
    body { padding: 0 !important; }
    #printable-id-card-container {
      display: flex !important;
      align-items: center !important;
      justify-content: center !important;
      width: auto !important;
      max-width: none !important;
      height: auto !important;
      padding: 0 !important;
      margin: 0 !important;
      border: 0 !important;
      border-radius: 0 !important;
      background: #fff !important;
    }
    #printable-id-card-container .id-card-item {
      width: 85.6mm !important;
      height: 54mm !important;
      margin: 0 auto !important;
      border: 0 !important;
      border-radius: 0 !important;
      background: #fff !important;
      box-shadow: none !important;
      break-inside: avoid !important;
      page-break-inside: avoid !important;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    #printable-id-card-container .id-card-item * {
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    .no-print { display: none !important; }
  }
`;

const BULK_PRINT_CSS = `
  @media print {
    @page { size: A4 portrait; margin: 8mm; }
    html, body {
      margin: 0 !important;
      padding: 0 !important;
      background: #fff !important;
    }
    body { padding: 0 !important; }
    #printable-id-card-container {
      max-height: none !important;
      overflow: visible !important;
      padding: 0 !important;
      background: #fff !important;
    }
    #printable-id-card-container .id-card-item {
      break-inside: avoid !important;
      page-break-inside: avoid !important;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    .no-print { display: none !important; }
  }
`;

function formatCardDate(value) {
  if (!value) return '—';
  const raw = String(value);
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(raw)) return raw;
  // Date-only columns must not shift a day when the browser is west of UTC.
  const dateOnly = /^\d{4}-\d{2}-\d{2}/.test(raw);
  const date = new Date(dateOnly ? `${raw.slice(0, 10)}T00:00:00` : raw);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
}

function endOfAcademicYear() {
  const now = new Date();
  const year = now.getMonth() >= 3 ? now.getFullYear() + 1 : now.getFullYear();
  return `${year}-03-31`;
}

function initialsOf(name) {
  return (name || 'Student')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join('') || 'S';
}

function CardField({ label, value }) {
  return (
    <div className="min-w-0">
      <p className="text-[1.72mm] font-mono uppercase leading-none tracking-[0.12em] text-ink-3">
        {label}
      </p>
      <p className="mt-[0.8mm] truncate text-[2.45mm] font-semibold leading-[1.15] text-ink-2" title={value || undefined}>
        {value || '—'}
      </p>
    </div>
  );
}

// Single CR80 identity card. `photo` is a public /uploads path; the signed URL
// is resolved by useFileUrl so the image works under the protected uploads
// route. `avatar` is the legacy free-text URL and remains the fallback.
export function StudentCR80Card({ student }) {
  const photoSrc = useFileUrl(student.photo || student.avatar || '');
  const validThrough = student.valid_through || student.valid_until || endOfAcademicYear();

  return (
    <div
      className="id-card-item relative flex h-[54mm] w-[85.6mm] select-none flex-col overflow-hidden rounded-card border border-hair bg-card text-ink shadow-e-card print:rounded-none print:border-0 print:shadow-none"
      aria-label={`Student identity card for ${student.name || 'student'}`}
    >
      {/* Navy identity band: the card title only. The institute name is never
          printed here, even though id-card-data still returns it. */}
      <div className="flex h-[12mm] shrink-0 items-center justify-center bg-brand px-[4mm]">
        <p className="truncate text-center text-[2.9mm] font-bold leading-none tracking-[0.12em] text-white">
          Student Identity Card
        </p>
      </div>

      {/* Photo block + 2-column data grid */}
      <div className="flex min-h-0 flex-1 items-center gap-[4mm] px-[4mm]">
        <div className="h-[25mm] w-[20mm] shrink-0 overflow-hidden rounded-[2mm] border border-hair bg-inset">
          {photoSrc ? (
            <img
              src={photoSrc}
              alt={student.name ? `${student.name} photo` : 'Student photo'}
              className="h-full w-full object-cover"
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center bg-acc-tint text-[6mm] font-bold tracking-wide text-acc">
              {initialsOf(student.name)}
            </div>
          )}
        </div>

        <div className="min-w-0 flex-1">
          <h3
            className="truncate text-[4.4mm] font-bold leading-[1.08] tracking-tight text-ink"
            title={student.name || 'Student'}
          >
            {student.name || 'Student'}
          </h3>

          <div className="mt-[2.4mm] grid grid-cols-2 gap-x-[4mm] gap-y-[1.7mm]">
            <CardField label="Roll Number" value={student.roll_number} />
            <CardField label="Batch" value={student.batch_name || student.course_title} />
            <CardField label="Blood Group" value={student.blood_group} />
            <CardField label="Date of Birth" value={formatCardDate(student.date_of_birth)} />
          </div>
        </div>
      </div>

      {/* Validity footer */}
      <div className="flex h-[8mm] shrink-0 items-center border-t border-hair px-[4mm]">
        <div className="min-w-0">
          <p className="text-[1.7mm] font-mono uppercase leading-none tracking-[0.12em] text-ink-3">
            Valid Through
          </p>
          <p className="mt-[0.7mm] truncate text-[2.45mm] font-semibold leading-none text-ink-2">
            {formatCardDate(validThrough)}
          </p>
        </div>
      </div>
    </div>
  );
}

export default function StudentIDCardModal({
  isOpen,
  onClose,
  studentId,
  batchId,
  mode = 'single', // 'single' | 'bulk'
}) {
  const user = useAuthStore((s) => s.user);
  const isAdmin = ['admin', 'sub_admin'].includes(user?.role);
  // Only institute staff may add or replace a student's photo.
  const canChangePhoto = mode === 'single' && isAdmin;

  const [loading, setLoading] = useState(true);
  const [singleData, setSingleData] = useState(null);
  const [bulkData, setBulkData] = useState(null);
  // A picked-but-not-saved file. The preview is a local object URL, so no
  // round trip happens until the admin presses Save.
  const [photoFile, setPhotoFile] = useState(null);
  const [photoPreview, setPhotoPreview] = useState('');
  const [photoBusy, setPhotoBusy] = useState(false);
  const [photoError, setPhotoError] = useState('');

  // Edit Meta State
  const [isEditing, setIsEditing] = useState(false);
  const [editRoll, setEditRoll] = useState('');
  const [editBlood, setEditBlood] = useState('O+');
  const [editDob, setEditDob] = useState('');
  const [savingMeta, setSavingMeta] = useState(false);

  useEffect(() => {
    if (!isOpen) return undefined;

    let cancelled = false;
    // The first statement is a promise, so nothing is set synchronously (a
    // synchronous setState in an effect cascades a render) and a response that
    // lands after the modal is closed is dropped.
    if (mode === 'single' && studentId) {
      api.get(`/admin/users/${studentId}/id-card-data`)
        .then((res) => {
          if (cancelled) return;
          const payload = res.data;
          // A fresh load must not show a preview left over from a prior student.
          setPhotoFile(null);
          setPhotoPreview('');
          setPhotoError('');
          setSingleData(payload);
          setEditRoll(payload.student.roll_number || '');
          setEditBlood(payload.student.blood_group || 'O+');
          setEditDob(payload.student.date_of_birth ? payload.student.date_of_birth.slice(0, 10) : '');
        })
        .catch((err) => {
          if (cancelled) return;
          console.error('Failed to load the ID card:', err);
          toast.error('Failed to load student ID card');
        })
        .finally(() => { if (!cancelled) setLoading(false); });
    } else if (mode === 'bulk' && batchId) {
      api.get(`/admin/batches/${batchId}/batch-id-cards`)
        .then((res) => { if (!cancelled) setBulkData(res.data); })
        .catch((err) => {
          if (cancelled) return;
          console.error('Failed to load the ID cards:', err);
          toast.error('Failed to load batch ID cards');
        })
        .finally(() => { if (!cancelled) setLoading(false); });
    }

    return () => { cancelled = true; };
  }, [isOpen, studentId, batchId, mode]);

  const loadSingleCard = async () => {
    setLoading(true);
    try {
      const res = await api.get(`/admin/users/${studentId}/id-card-data`);
      setSingleData(res.data);
      setEditRoll(res.data.student.roll_number || '');
      setEditBlood(res.data.student.blood_group || 'O+');
      setEditDob(res.data.student.date_of_birth ? res.data.student.date_of_birth.slice(0, 10) : '');
    } catch {
      toast.error('Failed to load student ID card');
    } finally {
      setLoading(false);
    }
  };

  const handleSaveMeta = async (e) => {
    e.preventDefault();
    if (!studentId) return;
    setSavingMeta(true);
    try {
      await api.put(`/admin/users/${studentId}/id-card-meta`, {
        roll_number: editRoll,
        blood_group: editBlood,
        date_of_birth: editDob || null,
      });
      toast.success('Student ID details updated!');
      setIsEditing(false);
      loadSingleCard();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to update metadata');
    } finally {
      setSavingMeta(false);
    }
  };

  // Release the previous local preview when it is replaced or the modal unmounts.
  useEffect(() => () => {
    if (photoPreview) URL.revokeObjectURL(photoPreview);
  }, [photoPreview]);

  const handlePhotoPick = (event) => {
    const file = event.target.files?.[0];
    // Reset so picking the same file again still fires onChange.
    event.target.value = '';
    setPhotoError('');
    if (!file) return;

    if (!file.type.startsWith('image/')) {
      setPhotoFile(null);
      setPhotoPreview('');
      setPhotoError('Choose an image file (JPG, PNG, WebP, GIF or BMP).');
      return;
    }
    if (file.size > PHOTO_MAX_BYTES) {
      setPhotoFile(null);
      setPhotoPreview('');
      setPhotoError('Photo must be 5 MB or smaller.');
      return;
    }

    setPhotoFile(file);
    // Replacing the preview revokes the previous object URL in the cleanup effect.
    setPhotoPreview(URL.createObjectURL(file));
  };

  const handlePhotoSave = async () => {
    if (!photoFile || !studentId || photoBusy) return;
    setPhotoBusy(true);
    setPhotoError('');
    try {
      const form = new FormData();
      form.append('photo', photoFile);
      // Admin-only: students cannot write photos from the profile page or here.
      // The axios instance sets Content-Type: application/json globally, which
      // made multer see no multipart body and answer "A photo file is required".
      // Clearing the header lets the browser set multipart/form-data with its
      // own boundary.
      const { data } = await api.post(`/admin/users/${studentId}/photo`, form, {
        headers: { 'Content-Type': undefined },
      });

      // Put the returned path straight into the card so it changes in this
      // render rather than waiting for another round trip.
      setSingleData((prev) => (
        prev && prev.student
          ? { ...prev, student: { ...prev.student, photo: data.photo } }
          : prev
      ));
      setPhotoFile(null);
      setPhotoPreview('');
      toast.success('Photo updated');
    } catch (err) {
      const message = err.response?.data?.error || 'Could not update the photo';
      setPhotoError(message);
      toast.error(message);
    } finally {
      setPhotoBusy(false);
    }
  };

  const handlePhotoDiscard = () => {
    setPhotoFile(null);
    setPhotoPreview('');
    setPhotoError('');
  };

  const handleClose = () => {
    setPhotoFile(null);
    setPhotoPreview('');
    setPhotoError('');
    onClose?.();
  };

  const handlePrint = () => {
    printElement('printable-id-card-container', { title: 'Student Identity Card' });
  };

  if (!isOpen) return null;

  return (
    <Modal
      open={isOpen}
      onClose={handleClose}
      title="Student Identity Card"
      subtitle={
        mode === 'bulk'
          ? `Batch sheet · ${bulkData?.batch?.batch_name || 'All students'} · ${bulkData?.total_students || 0} cards`
          : 'Landscape CR80 · 85.6 mm × 54 mm'
      }
      size={mode === 'bulk' ? '2xl' : 'lg'}
    >
      <div className="space-y-5">
        {/* Action Header bar */}
        <div className="no-print flex flex-col gap-3 border-b border-hair pb-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-xs text-ink-3">
            {mode === 'bulk'
              ? 'Cards print on A4, two per row, with the dashboard hidden.'
              : 'The card prints alone at physical CR80 size on a single page.'}
          </p>

          <div className="flex flex-wrap items-center gap-2">
            {mode === 'single' && isAdmin && (
              <Button size="xs" variant="secondary" onClick={() => setIsEditing((v) => !v)}>
                {isEditing ? 'Hide details' : 'Edit details'}
              </Button>
            )}
            <Button size="xs" variant="primary" onClick={handlePrint}>
              {mode === 'bulk' ? 'Print sheet' : 'Print ID card'}
            </Button>
          </div>
        </div>

        {/* Staff-only photo editor: pick a local file, preview it, then save. */}
        {canChangePhoto && (
          <div className="no-print rounded-inner border border-hair bg-card p-3">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold text-ink-2">Student photo</p>
                <p className="mt-0.5 text-micro text-ink-4">
                  JPG, PNG, WebP, GIF or BMP · max 5 MB. Only institute staff can change this.
                </p>
                <div className="mt-2 flex items-center gap-2">
                  {photoPreview && (
                    <img
                      src={photoPreview}
                      alt="Selected photo preview"
                      className="h-12 w-12 shrink-0 rounded-ctrl border border-hair object-cover"
                    />
                  )}
                  <input
                    type="file"
                    accept="image/*"
                    onChange={handlePhotoPick}
                    disabled={photoBusy}
                    aria-label="Choose student photo"
                    className="block w-full max-w-[240px] text-micro text-ink-3 file:mr-2 file:cursor-pointer file:rounded-full file:border file:border-hair file:bg-card file:px-2.5 file:py-1 file:text-micro file:font-semibold file:text-ink-2 hover:file:bg-inset disabled:cursor-not-allowed disabled:opacity-60"
                  />
                </div>
                {photoError && (
                  <p role="alert" className="mt-1.5 text-micro font-semibold text-bad">
                    {photoError}
                  </p>
                )}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Button
                  size="xs"
                  onClick={handlePhotoSave}
                  disabled={!photoFile || photoBusy}
                  aria-busy={photoBusy}
                >
                  {photoBusy ? 'Saving…' : 'Save photo'}
                </Button>
                {photoFile && (
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={handlePhotoDiscard}
                    disabled={photoBusy}
                  >
                    Cancel
                  </Button>
                )}
              </div>
            </div>
          </div>
        )}

        {loading ? (
          <div className="py-12 text-center text-xs text-ink-3">
            Preparing ID card…
          </div>
        ) : mode === 'single' && singleData ? (
          <div className="space-y-4">
            {/* Single Card Preview Center */}
            <div
              id="printable-id-card-container"
              className="flex flex-col items-center justify-center rounded-card border border-hair bg-ink/[0.02] p-4"
            >
              <style dangerouslySetInnerHTML={{ __html: SINGLE_PRINT_CSS }} />
              <StudentCR80Card
                student={
                  // The local preview replaces the stored photo until Save.
                  photoPreview
                    ? { ...singleData.student, photo: photoPreview, avatar: '' }
                    : singleData.student
                }
              />
            </div>

            {/* Quick Edit Drawer if enabled */}
            {isEditing && isAdmin && (
              <form onSubmit={handleSaveMeta} className="no-print space-y-3 rounded-inner border border-hair bg-card p-4">
                <h4 className="text-fine font-bold uppercase tracking-wider text-ink">
                  Update ID Card Details
                </h4>

                <div className="grid grid-cols-1 gap-3 text-xs sm:grid-cols-3">
                  <div>
                    <label className="mb-1 block text-micro font-medium text-ink-2">
                      Roll Number
                    </label>
                    <input
                      type="text"
                      className="w-full rounded-ctrl border border-hair bg-card px-2.5 py-1.5 text-ink"
                      value={editRoll}
                      onChange={(e) => setEditRoll(e.target.value)}
                    />
                  </div>

                  <div>
                    <Select
                      label="Blood Group"
                      value={editBlood}
                      onChange={(e) => setEditBlood(e.target.value)}
                      options={['A+', 'A-', 'B+', 'B-', 'O+', 'O-', 'AB+', 'AB-']}
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-micro font-medium text-ink-2">
                      Date of Birth
                    </label>
                    <input
                      type="date"
                      className="w-full rounded-ctrl border border-hair bg-card px-2.5 py-1.5 text-ink"
                      value={editDob}
                      onChange={(e) => setEditDob(e.target.value)}
                    />
                  </div>
                </div>

                <div className="flex justify-end gap-2 border-t border-hair pt-2">
                  <Button size="xs" variant="ghost" onClick={() => setIsEditing(false)}>
                    Cancel
                  </Button>
                  <Button size="xs" type="submit" disabled={savingMeta}>
                    {savingMeta ? 'Saving…' : 'Save & Update Card'}
                  </Button>
                </div>
              </form>
            )}
          </div>
        ) : mode === 'bulk' && bulkData ? (
          <div id="printable-id-card-container" className="max-h-[70dvh] space-y-4 overflow-y-auto p-2">
            <style dangerouslySetInnerHTML={{ __html: BULK_PRINT_CSS }} />
            <div className="grid grid-cols-1 justify-items-center gap-4 md:grid-cols-2">
              {bulkData.cards?.map((std) => (
                <StudentCR80Card key={std.id} student={std} />
              ))}
            </div>
          </div>
        ) : null}

        <div className="no-print flex justify-end gap-2 border-t border-hair pt-2">
          <Button size="xs" variant="secondary" onClick={handleClose}>
            Close
          </Button>
        </div>
      </div>
    </Modal>
  );
}
