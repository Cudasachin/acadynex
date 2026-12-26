import { useCallback, useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api from '../services/api';
import Modal from './Modal';
import Button from './Button';
import Badge from './Badge';
import Select from './ui/Select';

/**
 * PaymentLinkModal — create and share a tokenised payment link.
 *
 * The link is what an institute actually sends on WhatsApp to whoever pays
 * (usually a parent). It needs no account, exposes only the student's name, the
 * cohort and the amount, and expires. Creating one is an admin action because it
 * moves money.
 */

const fieldClass = 'h-10 w-full rounded-inner border border-hair bg-card px-3 text-label-sm text-ink focus:outline-none focus:border-acc focus:ring-2 focus:ring-acc/25';

function money(value) {
  return '₹' + Number(value || 0).toLocaleString('en-IN');
}

export default function PaymentLinkModal({ open, onClose }) {
  const [batches, setBatches] = useState([]);
  const [students, setStudents] = useState([]);
  const [links, setLinks] = useState([]);
  const [batchId, setBatchId] = useState('');
  const [studentId, setStudentId] = useState('');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [days, setDays] = useState(7);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState(null);

  // Clear the previous "link created" panel when the modal reopens — during
  // render via the previous-value comparison, not in the effect (setState
  // right after render is what set-state-in-effect flags).
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setCreated(null);
  }

  useEffect(() => {
    if (!open) return;
    api.get('/batches')
      .then((res) => setBatches(res.data.batches || []))
      .catch(() => toast.error('Could not load cohorts'));
  }, [open]);

  const loadStudents = useCallback(async (id) => {
    if (!id) { setStudents([]); return; }
    try {
      const res = await api.get('/batches/' + id + '/students');
      setStudents(res.data.students || []);
    } catch {
      setStudents([]);
      toast.error('Could not load the roster');
    }
  }, []);

  const loadLinks = useCallback(async (id) => {
    if (!id) { setLinks([]); return; }
    try {
      const res = await api.get('/payment-links?batch_id=' + id);
      setLinks(res.data.links || []);
    } catch {
      setLinks([]);
    }
  }, []);

  const onBatch = (id) => {
    setBatchId(id);
    setStudentId('');
    setAmount('');
    loadStudents(id);
    loadLinks(id);
  };

  const onStudent = (id) => {
    setStudentId(id);
    const student = students.find((s) => String(s.id) === String(id));
    const pending = student ? Number(student.pending_amount || student.due_amount || 0) : 0;
    setAmount(pending > 0 ? String(pending) : '');
  };

  const create = async () => {
    setBusy(true);
    try {
      const res = await api.post('/payment-links', {
        student_id: Number(studentId),
        batch_id: batchId ? Number(batchId) : null,
        amount: amount ? Number(amount) : undefined,
        note: note || undefined,
        expires_in_days: days,
      });
      setCreated(res.data.link);
      toast.success('Payment link created');
      loadLinks(batchId);
    } catch (error) {
      toast.error(error.response?.data?.error || 'Could not create the link');
    } finally {
      setBusy(false);
    }
  };

  const copy = async (url) => {
    try {
      await navigator.clipboard.writeText(url);
      toast.success('Link copied');
    } catch {
      toast.error('Copy failed — select the link and copy it manually');
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Payment link" subtitle="Send a link; no account needed to pay" size="lg">
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Select label="Cohort" wrapperClassName="block" value={batchId} onChange={(e) => onBatch(e.target.value)}>
            <option value="">Select a cohort…</option>
            {batches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </Select>

          <Select label="Student" wrapperClassName="block" value={studentId} onChange={(e) => onStudent(e.target.value)} disabled={!batchId}>
            <option value="">{batchId ? 'Select a student…' : 'Pick a cohort first'}</option>
            {students.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}{s.roll_number ? ' · ' + s.roll_number : ''}
              </option>
            ))}
          </Select>

          <label className="block">
            <span className="mb-1 block text-micro font-semibold text-ink-3">Amount (₹)</span>
            <input
              type="number"
              min="1"
              step="1"
              className={fieldClass}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="What is due"
            />
          </label>

          <Select label="Expires in (days)" wrapperClassName="block" value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {[1, 3, 7, 14, 30].map((d) => <option key={d} value={d}>{d} day{d === 1 ? '' : 's'}</option>)}
          </Select>
        </div>

        <label className="block">
          <span className="mb-1 block text-micro font-semibold text-ink-3">Note for the payer (optional)</span>
          <input
            type="text"
            className={fieldClass}
            value={note}
            maxLength={200}
            onChange={(e) => setNote(e.target.value)}
            placeholder="e.g. November instalment"
          />
        </label>

        <div className="flex justify-end">
          <Button onClick={create} disabled={busy || !studentId || !amount}>
            {busy ? 'Creating…' : 'Create link'}
          </Button>
        </div>

        {created && (
          <div className="rounded-inner border border-ok/30 bg-ok-tint p-3">
            <p className="text-fine font-semibold text-ok-ink">
              Link for {created.student_name} · {money(created.amount)}
            </p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 truncate rounded-ctrl bg-card px-2 py-1.5 text-micro text-ink-2">
                {created.url}
              </code>
              <Button size="sm" variant="secondary" onClick={() => copy(created.url)}>Copy</Button>
            </div>
            <p className="mt-1.5 text-micro text-ok-ink/90">
              Anyone with this link can pay it. It expires in {days} day{days === 1 ? '' : 's'} and can be cancelled below.
            </p>
          </div>
        )}

        {batchId && (
          <div>
            <p className="mb-1.5 text-micro font-mono uppercase tracking-[0.12em] text-ink-4">Recent links</p>
            {links.length === 0 ? (
              <p className="text-fine text-ink-4">No links created for this cohort yet.</p>
            ) : (
              <ul className="max-h-52 space-y-1.5 overflow-y-auto pr-1">
                {links.map((link) => (
                  <li key={link.id} className="flex flex-wrap items-center justify-between gap-2 rounded-ctrl border border-hair bg-inset px-2.5 py-1.5">
                    <span className="min-w-0 truncate text-fine text-ink-2">
                      <span className="font-semibold">{link.student_name}</span>
                      {' · '}{money(link.amount)}
                      {' · '}{new Date(link.created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      <Badge variant={link.status === 'paid' ? 'ok' : link.status === 'active' ? 'accent' : 'neutral'}>
                        {link.status}
                      </Badge>
                      {link.status === 'active' && (
                        <button
                          type="button"
                          onClick={() => copy(link.url)}
                          className="rounded-seg px-1.5 py-0.5 text-micro font-semibold text-acc-ink hover:bg-card cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
                        >
                          Copy
                        </button>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
