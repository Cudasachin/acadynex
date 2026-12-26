import { useState, useRef } from 'react';
import toast from 'react-hot-toast';
import { Upload, Folder, CheckCircle } from 'lucide-react';
import api from '../services/api';
import Modal from './Modal';
import Button from './Button';
import Select from './ui/Select';
import { SkeletonLine } from './Skeleton';

// The spreadsheet is parsed BY THE SERVER.
//
// It used to be parsed here, in the browser, with SheetJS (npm xlsx@0.18.5).
// That package's npm release is unpatched — it carries a prototype-pollution
// advisory (CVE-2023-30533) and a ReDoS, and SheetJS only publishes the
// fixed builds on their own CDN, so a self-hosted and possibly offline
// deployment could never get the fix. The file is staff-supplied, so it is
// untrusted input.
//
// Server-side parsing also keeps a ~430 KB parser out of the bundle of every
// student and parent who will never open this modal, and puts the size limit
// and the row limit where they cannot be bypassed.
//
// The server also does the validation, so the rules live in ONE place
// (backend/src/services/features/bulkImportParser.js) instead of being
// duplicated here and drifting.

const MAX_ROWS = 500;

export default function BulkStudentImportModal({ open, onClose, onImportSuccess, batches = [] }) {
  const [file, setFile] = useState(null);
  const [parsedRows, setParsedRows] = useState([]);
  const [defaultBatchId, setDefaultBatchId] = useState('');
  const [importing, setImporting] = useState(false);
  const [resultSummary, setResultSummary] = useState(null);
  const [reading, setReading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef(null);

  const resetState = () => {
    setFile(null);
    setParsedRows([]);
    setDefaultBatchId('');
    setImporting(false);
    setResultSummary(null);
    setReading(false);
    setProgress(0);
    setDragActive(false);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const downloadSampleTemplate = () => {
    // The apostrophe row is deliberate: it is the case the old hand-rolled CSV
    // splitter corrupted, so it doubles as the regression test for a template.
    const sampleCsv = [
      'name,email,phone,password,batch_id',
      'Aarav Sharma,aarav.sharma@example.com,+919876543210,Student@2026,',
      'Priya Patel,priya.patel@example.com,+919876543211,Student@2026,',
      '"Fernando D\'Souza",fernando.dsouza@example.com,+919876543212,Student@2026,',
      'Ananya Verma,ananya.verma@example.com,+919876543213,Student@2026,',
    ].join('\r\n');

    const blob = new Blob(['\uFEFF' + sampleCsv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'Acadynex_Students_Bulk_Import_Template.csv';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    toast.success('Sample template downloaded');
  };

  // Send the file to the server and get back the normalised, validated rows.
  // The server enforces the row limit and the column detection, and it owns
  // the CSV quoting rules — the hand-rolled splitter this replaces treated a
  // single quote as a quote toggle, so `D'Souza` flipped quoting mid-field
  // and every later column on that row shifted by one.
  const parseWorkbook = async (selected) => {
    const form = new FormData();
    form.append('file', selected);

    // Deliberately NO explicit Content-Type. The api instance sets
    // application/json by default; axios detects a FormData body and clears
    // the header so the BROWSER can set `multipart/form-data; boundary=…`.
    // Setting it by hand without a boundary is the classic cause of a 400
    // from a server that never sees the file.
    const res = await api.post('/admin/users/bulk-import/parse', form);

    const rows = res.data?.rows || [];
    if (rows.length === 0) throw new Error('The selected file has no data rows.');
    return rows;
  };

  const handleFile = async (selected) => {
    if (!selected) return;
    if (!/\.(csv|xlsx)$/i.test(selected.name)) {
      toast.error('Choose a .csv or .xlsx file');
      return;
    }
    setFile(selected);
    setResultSummary(null);
    setParsedRows([]);
    setReading(true);
    try {
      setParsedRows(await parseWorkbook(selected));
    } catch (err) {
      setFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      toast.error(err?.response?.data?.error || err?.message || 'Could not read that file');
    } finally {
      setReading(false);
    }
  };

  const handleFileChange = (e) => handleFile(e.target.files?.[0]);

  // The drop zone advertised dragging for as long as the modal has existed and
  // never had an onDrop handler, so a dropped file did nothing at all.
  const onDrop = (e) => {
    e.preventDefault();
    setDragActive(false);
    const dropped = e.dataTransfer?.files?.[0];
    if (dropped) handleFile(dropped);
  };

  const handleImportSubmit = async () => {
    const validRows = parsedRows.filter(r => r.isValid);
    if (validRows.length === 0) {
      return toast.error('No valid rows available to import');
    }

    setImporting(true);
    setProgress(0);
    try {
      const payload = {
        students: validRows.map(r => ({
          name: r.name,
          email: r.email,
          phone: r.phone,
          password: r.password,
          batch_id: r.batch_id || defaultBatchId || null,
        })),
        default_batch_id: defaultBatchId || null,
      };

      const res = await api.post('/admin/users/bulk-import', payload, {
        onUploadProgress: (e) => {
          const total = e.total || (e.loaded / Math.max(e.progress || 0, 0.01));
          setProgress(Math.min(99, Math.round((e.loaded / total) * 100)));
        },
      });
      setProgress(100);
      setResultSummary(res.data);
      toast.success(`Successfully imported ${res.data.imported} student(s)!`);
      if (onImportSuccess) onImportSuccess();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Bulk import failed');
    } finally {
      setImporting(false);
    }
  };

  const validCount = parsedRows.filter(r => r.isValid).length;
  const invalidCount = parsedRows.filter(r => !r.isValid).length;

  return (
    <Modal
      open={open}
      onClose={() => { resetState(); onClose(); }}
      title="Bulk Import Students (CSV / Excel)"
      subtitle="Quickly enroll multiple student accounts with automated credentials"
      size="lg"
    >
      <div className="space-y-4">
        {/* Step 1: Template and File Drop */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 bg-slab rounded-inner border border-hair">
          <div className="space-y-0.5">
            <h4 className="text-fine font-bold text-ink">Need a starter template?</h4>
            <p className="text-micro text-ink-3">Download a pre-formatted sheet with the standard columns. Excel (.xlsx) works too.</p>
          </div>
          <Button size="xs" variant="secondary" onClick={downloadSampleTemplate}>
            ⬇️ Download sample template
          </Button>
        </div>

        {/* Upload Zone */}
        {!resultSummary && (
          <div>
            <div
              role="button"
              tabIndex={0}
              onClick={() => fileInputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              onDragEnter={(e) => { e.preventDefault(); setDragActive(true); }}
              onDragOver={(e) => { e.preventDefault(); if (!dragActive) setDragActive(true); }}
              onDragLeave={(e) => {
                e.preventDefault();
                if (e.currentTarget.contains(e.relatedTarget)) return;
                setDragActive(false);
              }}
              onDrop={onDrop}
              aria-label="Choose a CSV or Excel file, or drop one here"
              className={`border-2 border-dashed rounded-inner p-6 text-center cursor-pointer transition-all ${
                dragActive
                  ? 'border-acc bg-acc-tint'
                  : 'border-hair hover:border-acc/50 bg-card hover:bg-tile'
              }`}
            >
              <input
                ref={fileInputRef}
                type="file"
                accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                onChange={handleFileChange}
                className="hidden"
              />
              <div className="flex items-center justify-center mb-1.5 text-acc">
                {dragActive ? <Upload className="w-8 h-8 animate-bounce" /> : <Folder className="w-8 h-8 text-ink-3" />}
              </div>
              <p className="text-xs font-bold text-ink">
                {reading ? 'Reading file…' : file ? file.name : (dragActive ? 'Drop to upload' : 'Click to select or drop a CSV / Excel file')}
              </p>
              <p className="text-micro text-ink-4 mt-0.5">Supports .csv and .xlsx — up to {MAX_ROWS} rows per import</p>
            </div>

            {/* Batch Provisioning Selector */}
            {parsedRows.length > 0 && (
              <div className="mt-3.5 p-3 rounded-inner bg-card border border-hair space-y-1.5">
                <Select
                  id="bulk-import-batch"
                  label="Assign All Students to Course / Sub-Course Batch (Optional)"
                  size="sm"
                  value={defaultBatchId}
                  onChange={(e) => setDefaultBatchId(e.target.value)}
                  hint="Note: If a student row specifies a batch_id, it will take precedence."
                >
                  <option value="">No Batch Assignment (Create Accounts Only)</option>
                  {batches.map(b => (
                    <option key={b.id} value={b.id}>
                      {b.name} — Course: {b.language || 'General'}{b.level ? ` • Sub-Course: ${b.level}` : ''}
                    </option>
                  ))}
                </Select>
              </div>
            )}
          </div>
        )}

        {/* Live Validation & Preview Table */}
        {!resultSummary && reading && (
          <div className="space-y-2 py-2">
            <SkeletonLine width="w-40" height="h-3" />
            <SkeletonLine height="h-9" className="rounded-ctrl" />
            <SkeletonLine height="h-9" className="rounded-ctrl" />
          </div>
        )}

        {!resultSummary && !reading && parsedRows.length > 0 && (
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-bold text-ink">
                File Preview ({parsedRows.length} rows detected)
              </span>
              <div className="flex items-center gap-2">
                <span className="text-ok font-semibold font-mono text-micro">
                  ✓ {validCount} Ready
                </span>
                {invalidCount > 0 && (
                  <span className="text-bad font-semibold font-mono text-micro">
                    ✗ {invalidCount} Invalid
                  </span>
                )}
              </div>
            </div>

            <div className="border border-hair rounded-inner overflow-x-auto max-h-56 overflow-y-auto overscroll-contain">
              <table className="w-full min-w-[520px] text-left text-xs border-collapse">
                <thead className="bg-slab text-micro uppercase font-bold text-ink-4 sticky top-0 border-b border-hair">
                  <tr>
                    <th className="py-2 px-2.5">Row</th>
                    <th className="py-2 px-2.5">Name</th>
                    <th className="py-2 px-2.5">Email</th>
                    <th className="py-2 px-2.5">Phone</th>
                    <th className="py-2 px-2.5 text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-hair">
                  {parsedRows.map((r) => (
                    <tr key={r.rowNum} className={r.isValid ? 'hover:bg-slab/50' : 'bg-bad-tint/20'}>
                      <td className="py-2 px-2.5 font-mono text-micro text-ink-4">{r.rowNum}</td>
                      <td className="py-2 px-2.5 font-semibold text-ink">{r.name || '—'}</td>
                      <td className="py-2 px-2.5 font-mono text-micro text-ink-3">{r.email || '—'}</td>
                      <td className="py-2 px-2.5 font-mono text-micro text-ink-4">{r.phone || '—'}</td>
                      <td className="py-2 px-2.5 text-right">
                        {r.isValid ? (
                          <span className="text-micro font-bold text-ok px-2 py-0.5 rounded-full bg-ok-tint">
                            Valid
                          </span>
                        ) : (
                          <span className="text-micro font-bold text-bad px-2 py-0.5 rounded-full bg-bad-tint" title={r.error}>
                            {r.error}
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Import Results Summary (Shown after submission) */}
        {resultSummary && (
          <div className="p-4 rounded-inner bg-ok-tint/30 border border-ok/30 space-y-3 text-xs">
            <div className="flex items-center gap-2 text-ok-ink font-bold text-sm">
              <CheckCircle className="w-4 h-4 text-ok" />
              <span>Import Completed Successfully!</span>
            </div>

            <div className="grid grid-cols-3 gap-2 text-center">
              <div className="p-2.5 rounded-ctrl bg-card border border-hair">
                <span className="text-micro text-ink-4 uppercase font-bold">Total Processed</span>
                <p className="text-lg font-bold font-mono text-ink mt-0.5">{resultSummary.total}</p>
              </div>
              <div className="p-2.5 rounded-ctrl bg-card border border-ok/40">
                <span className="text-micro text-ok font-bold uppercase">Imported</span>
                <p className="text-lg font-bold font-mono text-ok-ink mt-0.5">{resultSummary.imported}</p>
              </div>
              <div className="p-2.5 rounded-ctrl bg-card border border-warn/40">
                <span className="text-micro text-warn font-bold uppercase">Skipped / Exists</span>
                <p className="text-lg font-bold font-mono text-warn-ink mt-0.5">{resultSummary.skipped}</p>
              </div>
            </div>

            {/* The generated passwords. The server creates a RANDOM password per
                student when the sheet has none, and returns them ONCE, here. The
                admin has to be able to hand them out — and the students can also
                use the public "forgot password" flow to set their own. */}
            {resultSummary.generatedPasswords && resultSummary.generatedPasswords.length > 0 && (
              <div className="p-2.5 bg-card rounded-ctrl border border-ok/40 space-y-2">
                <p className="text-micro font-bold text-ok-ink flex items-center justify-between gap-2">
                  <span>Generated passwords — shown once, copy them now</span>
                  <button
                    type="button"
                    onClick={() => {
                      const text = resultSummary.generatedPasswords
                        .map((p) => `${p.email}\t${p.password}`)
                        .join('\n');
                      navigator.clipboard?.writeText(text);
                      toast.success('Passwords copied to the clipboard');
                    }}
                    className="text-micro font-semibold text-acc-ink hover:underline cursor-pointer"
                  >
                    Copy all
                  </button>
                </p>
                <div className="max-h-40 overflow-y-auto space-y-1">
                  {resultSummary.generatedPasswords.map((p) => (
                    <div key={p.email} className="flex items-center justify-between gap-2 font-mono text-micro">
                      <span className="truncate text-ink-3">{p.email}</span>
                      <span className="text-ink font-bold shrink-0">{p.password}</span>
                    </div>
                  ))}
                </div>
                <p className="text-micro text-ink-4">
                  These are not stored in plain text and are not shown again. Students
                  can also reset their own password from the login screen.
                </p>
              </div>
            )}

            {resultSummary.duplicates && resultSummary.duplicates.length > 0 && (
              <div className="p-2.5 bg-card rounded-ctrl border border-hair text-micro text-ink-3 space-y-1">
                <p className="font-semibold text-warn-ink">Existing Accounts Skipped:</p>
                <div className="max-h-24 overflow-y-auto font-mono text-micro text-ink-4 space-y-0.5">
                  {resultSummary.duplicates.map((d, i) => (
                    <div key={i}>• {d.email} ({d.error})</div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Upload progress — the old flow could sit on "Importing Accounts…" for
            a minute with 500 rows and no indication of whether it had started. */}
        {importing && (
          <div>
            <div className="flex items-center justify-between text-micro font-medium text-ink-3 mb-1">
              <span>Uploading {validCount} student{validCount === 1 ? '' : 's'}…</span>
              <span className="font-mono tabular-nums">{progress}%</span>
            </div>
            <div className="h-2 bg-tile rounded-full overflow-hidden border border-hair">
              <div
                className="h-full bg-acc rounded-full transition-[width] duration-200 ease-soft"
                style={{ width: `${progress}%` }}
              />
            </div>
          </div>
        )}

        {/* Action Buttons */}
        <div className="flex gap-2.5 pt-2 border-t border-hair">
          {!resultSummary ? (
            <>
              <Button
                size="sm"
                className="flex-1"
                disabled={validCount === 0 || importing || reading}
                onClick={handleImportSubmit}
              >
                {importing ? 'Importing Accounts...' : `Import ${validCount} Student${validCount === 1 ? '' : 's'}`}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => { resetState(); onClose(); }}>
                Cancel
              </Button>
            </>
          ) : (
            <Button size="sm" variant="primary" className="w-full" onClick={() => { resetState(); onClose(); }}>
              Done
            </Button>
          )}
        </div>
      </div>
    </Modal>
  );
}
