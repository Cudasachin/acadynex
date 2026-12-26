import { useCallback, useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { Layers, Pencil, Plus, Trash2, FileQuestion, Link2 } from 'lucide-react';
import api from '../services/api';
import Modal from './Modal';
import Button from './Button';
import Input from './Input';
import DataGrid from './data/DataGrid';
import LoadingSpinner from './LoadingSpinner';
import EmptyState from './EmptyState';

const STRINGS = {
  title: 'Paper sections',
  subtitle: 'Timed blocks inside one paper. Order runs top to bottom.',
  paperMissing: 'Pass a paperId to manage its sections.',
  loading: 'Loading sections…',
  loadFailed: 'Could not load sections.',
  retry: 'Try again',
  add: 'Add section',
  edit: 'Edit section',
  save: 'Save section',
  cancel: 'Cancel',
  name: 'Section name',
  namePlaceholder: 'e.g. Listening — Part A',
  nameRequired: 'A section name is required.',
  timeLimit: 'Time limit (seconds)',
  marks: 'Marks',
  cutoff: 'Cutoff',
  instructions: 'Instructions',
  instructionsPlaceholder: 'Shown to the student before this section starts.',
  order: 'Order',
  deleteConfirm: 'Delete this section? Its questions keep their paper but lose the section link.',
  delete: 'Delete',
  deleted: 'Section deleted.',
  saved: 'Section saved.',
  saveFailed: 'Could not save the section.',
  deleteFailed: 'Could not delete the section.',
  colName: 'Section',
  colOrder: 'Order',
  colTime: 'Time',
  colMarks: 'Marks',
  colCutoff: 'Cutoff',
  colActions: 'Actions',
  noSections: 'No sections yet',
  noSectionsHelper: 'Add the first timed block for this paper.',
  newQuestion: 'New question',
  questionTitle: 'Add a question to this paper',
  questionText: 'Question text',
  questionTextRequired: 'Question text is required.',
  qtype: 'Question type',
  qtypeNumeric: 'Numeric',
  qtypeFib: 'Fill in the blank',
  qtypeMatching: 'Matching',
  qtypeShort: 'Short answer',
  qtypeEssay: 'Essay',
  expected: 'Expected value',
  tolerance: 'Tolerance',
  accepted: 'Accepted answers (one per line)',
  matchingKey: 'Answer key (one pair per line, left = right)',
  sectionOptional: 'Section (optional)',
  noSection: 'Whole paper',
  negativeMarks: 'Negative marks',
  rubricId: 'Rubric ID (optional)',
  rubricHint: 'Attach a grading rubric from the rubric library by ID.',
  create: 'Create question',
  created: 'Question created.',
  createFailed: 'Could not create the question.',
  attachRubric: 'Attach rubric',
  attachTitle: 'Attach a rubric to an existing question',
  questionId: 'Question ID',
  attach: 'Attach',
  attached: 'Rubric attached.',
  attachFailed: 'Could not attach the rubric.',
  matchingInvalid: 'Add at least one “left = right” pair.',
  fibInvalid: 'Add at least one accepted answer.',
  numericInvalid: 'Enter a numeric expected value and a tolerance of 0 or more.',
  secSuffix: 's',
  minSuffix: 'm',
};

const QTYPES = ['numeric', 'fib', 'matching', 'short', 'essay'];

const EMPTY_FORM = { name: '', time_limit_sec: '', marks: '', cutoff: '', instructions: '', order_index: '' };
const EMPTY_QUESTION = {
  question_text: '', type: 'numeric', section_id: '', marks: '1', negative_marks: '0',
  expected: '', tolerance: '0', accepted: '', matchingKey: '', rubric_id: '',
};

function numOrNull(v) {
  if (v === '' || v === undefined || v === null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function fmtSecs(v) {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  if (n >= 60 && n % 60 === 0) return `${n / 60}${STRINGS.minSuffix}`;
  return `${n}${STRINGS.secSuffix}`;
}

export default function SectionEditor({ paperId, embeddable = false }) {
  const [sections, setSections] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState(null);
  const [form, setForm] = useState(EMPTY_FORM);
  const [deleting, setDeleting] = useState(null);
  const [questionOpen, setQuestionOpen] = useState(false);
  const [question, setQuestion] = useState(EMPTY_QUESTION);
  const [creating, setCreating] = useState(false);
  const [rubricOpen, setRubricOpen] = useState(false);
  const [rubricForm, setRubricForm] = useState({ question_id: '', rubric_id: '' });
  const [attaching, setAttaching] = useState(false);

  // Pure fetch — no setState. The mount effect awaits it behind a cancellation
  // guard (AdminRevenuePage pattern); event handlers drive the spinner.
  const fetchSections = useCallback(async () => {
    const { data } = await api.get('/exams/sections', { params: { paper_id: paperId } });
    return Array.isArray(data) ? data : [];
  }, [paperId]);

  useEffect(() => {
    if (!paperId) return undefined;
    let cancelled = false;
    fetchSections()
      .then((rows) => { if (!cancelled) setSections(rows); })
      .catch(() => { if (!cancelled) toast.error(STRINGS.loadFailed); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [fetchSections, paperId]);

  const refresh = useCallback(() => {
    setLoading(true);
    fetchSections()
      .then(setSections)
      .catch(() => toast.error(STRINGS.loadFailed))
      .finally(() => setLoading(false));
  }, [fetchSections]);

  const openCreate = () => { setEditing(null); setForm(EMPTY_FORM); setModalOpen(true); };
  const openEdit = (row) => {
    setEditing(row);
    setForm({
      name: row.name || '',
      time_limit_sec: row.time_limit_sec ?? '',
      marks: row.marks ?? '',
      cutoff: row.cutoff ?? '',
      instructions: row.instructions || '',
      order_index: row.order_index ?? '',
    });
    setModalOpen(true);
  };

  const save = async () => {
    if (!String(form.name || '').trim()) { toast.error(STRINGS.nameRequired); return; }
    setSaving(true);
    try {
      const payload = {
        name: String(form.name).trim(),
        time_limit_sec: numOrNull(form.time_limit_sec),
        marks: numOrNull(form.marks),
        cutoff: numOrNull(form.cutoff),
        instructions: String(form.instructions || '').trim() || null,
        order_index: numOrNull(form.order_index) ?? 0,
      };
      if (editing) {
        await api.put(`/exams/sections/${editing.id}`, payload);
      } else {
        await api.post('/exams/sections', { paper_id: Number(paperId), ...payload });
      }
      toast.success(STRINGS.saved);
      setModalOpen(false);
      refresh();
    } catch (err) {
      toast.error(err?.response?.data?.error || STRINGS.saveFailed);
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!deleting) return;
    try {
      await api.delete(`/exams/sections/${deleting.id}`);
      toast.success(STRINGS.deleted);
      setDeleting(null);
      refresh();
    } catch {
      toast.error(STRINGS.deleteFailed);
    }
  };

  const buildExtra = () => {
    if (question.type === 'numeric') {
      const expected = Number(question.expected);
      const tolerance = Number(question.tolerance || 0);
      if (!Number.isFinite(expected) || !Number.isFinite(tolerance) || tolerance < 0) {
        toast.error(STRINGS.numericInvalid);
        return null;
      }
      return { expected, tolerance };
    }
    if (question.type === 'fib') {
      const accepted = String(question.accepted || '').split('\n').map((s) => s.trim()).filter(Boolean);
      if (!accepted.length) { toast.error(STRINGS.fibInvalid); return null; }
      return { accepted };
    }
    if (question.type === 'matching') {
      const key = {};
      for (const line of String(question.matchingKey || '').split('\n')) {
        const idx = line.indexOf('=');
        if (idx <= 0) continue;
        const left = line.slice(0, idx).trim();
        const right = line.slice(idx + 1).trim();
        if (left && right) key[left] = right;
      }
      if (!Object.keys(key).length) { toast.error(STRINGS.matchingInvalid); return null; }
      return { key };
    }
    return {};
  };

  const createQuestion = async () => {
    if (!String(question.question_text || '').trim()) { toast.error(STRINGS.questionTextRequired); return; }
    const extra = buildExtra();
    if (!extra) return;
    setCreating(true);
    try {
      await api.post('/exams/questions', {
        assessment_id: Number(paperId),
        section_id: question.section_id ? Number(question.section_id) : null,
        question_text: String(question.question_text).trim(),
        type: question.type,
        marks: Number(question.marks || 1),
        negative_marks: Number(question.negative_marks || 0),
        rubric_id: question.rubric_id ? Number(question.rubric_id) : null,
        ...extra,
      });
      toast.success(STRINGS.created);
      setQuestionOpen(false);
      setQuestion(EMPTY_QUESTION);
    } catch (err) {
      toast.error(err?.response?.data?.error || STRINGS.createFailed);
    } finally {
      setCreating(false);
    }
  };

  const attachRubric = async () => {
    const qid = Number(rubricForm.question_id);
    const rid = Number(rubricForm.rubric_id);
    if (!qid || !rid) { toast.error(STRINGS.attachFailed); return; }
    setAttaching(true);
    try {
      await api.post(`/exams/questions/${qid}/rubric`, { rubric_id: rid });
      toast.success(STRINGS.attached);
      setRubricOpen(false);
      setRubricForm({ question_id: '', rubric_id: '' });
    } catch (err) {
      toast.error(err?.response?.data?.error || STRINGS.attachFailed);
    } finally {
      setAttaching(false);
    }
  };

  const columns = useMemo(() => ([
    {
      key: 'name',
      header: STRINGS.colName,
      sortable: true,
      render: (s) => (
        <div className="min-w-0">
          <div className="truncate font-medium text-ink">{s.name}</div>
          {s.instructions && <div className="truncate text-body-sm text-ink-3">{s.instructions}</div>}
        </div>
      ),
    },
    { key: 'order_index', header: STRINGS.colOrder, sortable: true, render: (s) => s.order_index ?? 0 },
    { key: 'time_limit_sec', header: STRINGS.colTime, render: (s) => fmtSecs(s.time_limit_sec) },
    { key: 'marks', header: STRINGS.colMarks, render: (s) => s.marks ?? '—' },
    { key: 'cutoff', header: STRINGS.colCutoff, render: (s) => s.cutoff ?? '—' },
    {
      key: '__actions',
      header: STRINGS.colActions,
      render: (s) => (
        <div className="flex items-center gap-1">
          <Button variant="ghost" size="sm" onClick={() => openEdit(s)} aria-label={`${STRINGS.edit}: ${s.name}`}>
            <Pencil className="h-4 w-4" aria-hidden="true" />
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setDeleting(s)} aria-label={`${STRINGS.delete}: ${s.name}`}>
            <Trash2 className="h-4 w-4 text-bad" aria-hidden="true" />
          </Button>
        </div>
      ),
    },
  ]), []);

  if (!paperId) {
    return (
      <div className="rounded-card border border-hair bg-card p-6">
        <EmptyState icon={Layers} title={STRINGS.title} helper={STRINGS.paperMissing} />
      </div>
    );
  }

  const body = (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-h5 font-semibold text-ink">{STRINGS.title}</h3>
          <p className="text-body-sm text-ink-3">{STRINGS.subtitle}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" size="sm" onClick={() => setRubricOpen(true)}>
            <Link2 className="h-4 w-4" aria-hidden="true" /> {STRINGS.attachRubric}
          </Button>
          <Button variant="secondary" size="sm" onClick={() => setQuestionOpen(true)}>
            <FileQuestion className="h-4 w-4" aria-hidden="true" /> {STRINGS.newQuestion}
          </Button>
          <Button variant="primary" size="sm" onClick={openCreate}>
            <Plus className="h-4 w-4" aria-hidden="true" /> {STRINGS.add}
          </Button>
        </div>
      </div>

      {loading ? (
        <LoadingSpinner message={STRINGS.loading} />
      ) : sections.length === 0 ? (
        <EmptyState
          icon={Layers}
          title={STRINGS.noSections}
          helper={STRINGS.noSectionsHelper}
          action={<Button variant="primary" size="sm" onClick={openCreate}>{STRINGS.add}</Button>}
        />
      ) : (
        <DataGrid columns={columns} rows={sections} rowKey="id" ariaLabel={STRINGS.title} />
      )}

      <Modal open={modalOpen} onClose={() => setModalOpen(false)} title={editing ? STRINGS.edit : STRINGS.add} size="lg">
        <div className="grid gap-4 sm:grid-cols-2">
          <Input label={STRINGS.name} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder={STRINGS.namePlaceholder} required wrapperClassName="sm:col-span-2" />
          <Input label={STRINGS.timeLimit} type="number" min="0" value={form.time_limit_sec} onChange={(e) => setForm({ ...form, time_limit_sec: e.target.value })} />
          <Input label={STRINGS.order} type="number" min="0" value={form.order_index} onChange={(e) => setForm({ ...form, order_index: e.target.value })} />
          <Input label={STRINGS.marks} type="number" min="0" step="any" value={form.marks} onChange={(e) => setForm({ ...form, marks: e.target.value })} />
          <Input label={STRINGS.cutoff} type="number" min="0" step="any" value={form.cutoff} onChange={(e) => setForm({ ...form, cutoff: e.target.value })} />
          <label className="grid gap-1 sm:col-span-2" htmlFor="section-instructions">
            <span className="text-label-sm font-medium text-ink-2">{STRINGS.instructions}</span>
            <textarea
              id="section-instructions"
              rows={3}
              value={form.instructions}
              onChange={(e) => setForm({ ...form, instructions: e.target.value })}
              placeholder={STRINGS.instructionsPlaceholder}
              className="w-full rounded-ctrl border border-hair bg-card px-3 py-2 text-body text-ink placeholder:text-ink-4 focus-visible:outline-2 focus-visible:outline-acc"
            />
          </label>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setModalOpen(false)}>{STRINGS.cancel}</Button>
          <Button variant="primary" loading={saving} onClick={save}>{STRINGS.save}</Button>
        </div>
      </Modal>

      <Modal open={questionOpen} onClose={() => setQuestionOpen(false)} title={STRINGS.questionTitle} size="lg">
        <div className="grid gap-4">
          <label className="grid gap-1" htmlFor="q-text">
            <span className="text-label-sm font-medium text-ink-2">{STRINGS.questionText}</span>
            <textarea
              id="q-text"
              rows={3}
              value={question.question_text}
              onChange={(e) => setQuestion({ ...question, question_text: e.target.value })}
              className="w-full rounded-ctrl border border-hair bg-card px-3 py-2 text-body text-ink focus-visible:outline-2 focus-visible:outline-acc"
            />
          </label>
          <div className="grid gap-4 sm:grid-cols-2">
            <label className="grid gap-1" htmlFor="q-type">
              <span className="text-label-sm font-medium text-ink-2">{STRINGS.qtype}</span>
              <select
                id="q-type"
                value={question.type}
                onChange={(e) => setQuestion({ ...question, type: e.target.value })}
                className="w-full rounded-ctrl border border-hair bg-card px-3 py-2 text-body text-ink focus-visible:outline-2 focus-visible:outline-acc"
              >
                {QTYPES.map((t) => (
                  <option key={t} value={t}>{STRINGS[`qtype${t[0].toUpperCase()}${t.slice(1)}`] || t}</option>
                ))}
              </select>
            </label>
            <label className="grid gap-1" htmlFor="q-section">
              <span className="text-label-sm font-medium text-ink-2">{STRINGS.sectionOptional}</span>
              <select
                id="q-section"
                value={question.section_id}
                onChange={(e) => setQuestion({ ...question, section_id: e.target.value })}
                className="w-full rounded-ctrl border border-hair bg-card px-3 py-2 text-body text-ink focus-visible:outline-2 focus-visible:outline-acc"
              >
                <option value="">{STRINGS.noSection}</option>
                {sections.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </label>
          </div>
          {question.type === 'numeric' && (
            <div className="grid gap-4 sm:grid-cols-2">
              <Input label={STRINGS.expected} type="number" step="any" value={question.expected} onChange={(e) => setQuestion({ ...question, expected: e.target.value })} />
              <Input label={STRINGS.tolerance} type="number" step="any" min="0" value={question.tolerance} onChange={(e) => setQuestion({ ...question, tolerance: e.target.value })} />
            </div>
          )}
          {question.type === 'fib' && (
            <label className="grid gap-1" htmlFor="q-accepted">
              <span className="text-label-sm font-medium text-ink-2">{STRINGS.accepted}</span>
              <textarea id="q-accepted" rows={3} value={question.accepted} onChange={(e) => setQuestion({ ...question, accepted: e.target.value })} className="w-full rounded-ctrl border border-hair bg-card px-3 py-2 text-body text-ink focus-visible:outline-2 focus-visible:outline-acc" />
            </label>
          )}
          {question.type === 'matching' && (
            <label className="grid gap-1" htmlFor="q-matching">
              <span className="text-label-sm font-medium text-ink-2">{STRINGS.matchingKey}</span>
              <textarea id="q-matching" rows={3} value={question.matchingKey} onChange={(e) => setQuestion({ ...question, matchingKey: e.target.value })} placeholder="Paris = France" className="w-full rounded-ctrl border border-hair bg-card px-3 py-2 font-mono text-body text-ink focus-visible:outline-2 focus-visible:outline-acc" />
            </label>
          )}
          <div className="grid gap-4 sm:grid-cols-3">
            <Input label={STRINGS.marks} type="number" step="any" min="0" value={question.marks} onChange={(e) => setQuestion({ ...question, marks: e.target.value })} />
            <Input label={STRINGS.negativeMarks} type="number" step="any" min="0" value={question.negative_marks} onChange={(e) => setQuestion({ ...question, negative_marks: e.target.value })} />
            <Input label={STRINGS.rubricId} type="number" min="1" hint={STRINGS.rubricHint} value={question.rubric_id} onChange={(e) => setQuestion({ ...question, rubric_id: e.target.value })} />
          </div>
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setQuestionOpen(false)}>{STRINGS.cancel}</Button>
          <Button variant="primary" loading={creating} onClick={createQuestion}>{STRINGS.create}</Button>
        </div>
      </Modal>

      <Modal open={rubricOpen} onClose={() => setRubricOpen(false)} title={STRINGS.attachTitle} size="sm">
        <div className="grid gap-4">
          <Input label={STRINGS.questionId} type="number" min="1" value={rubricForm.question_id} onChange={(e) => setRubricForm({ ...rubricForm, question_id: e.target.value })} />
          <Input label={STRINGS.rubricId} type="number" min="1" hint={STRINGS.rubricHint} value={rubricForm.rubric_id} onChange={(e) => setRubricForm({ ...rubricForm, rubric_id: e.target.value })} />
        </div>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setRubricOpen(false)}>{STRINGS.cancel}</Button>
          <Button variant="primary" loading={attaching} onClick={attachRubric}>{STRINGS.attach}</Button>
        </div>
      </Modal>

      <Modal open={!!deleting} onClose={() => setDeleting(null)} title={STRINGS.delete} size="sm">
        <p className="text-body text-ink-2">{STRINGS.deleteConfirm}</p>
        <div className="mt-5 flex justify-end gap-2">
          <Button variant="secondary" onClick={() => setDeleting(null)}>{STRINGS.cancel}</Button>
          <Button variant="danger" onClick={remove}>{STRINGS.delete}</Button>
        </div>
      </Modal>
    </>
  );

  if (embeddable) return <div>{body}</div>;
  return <section className="rounded-card border border-hair bg-card p-5 sm:p-6">{body}</section>;
}
