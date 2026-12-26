import { useState } from 'react';
import Button from './Button';
import Modal from './Modal';
import Input from './Input';
import Select from './ui/Select';
import Textarea from './ui/Textarea';
import Checkbox from './ui/Checkbox';
import api from '../services/api';
import toast from 'react-hot-toast';

/**
 * QuestionAuthorForm — author one question, fast, into a paper or into the
 * reusable bank.
 *
 * Everything a coaching teacher types daily is on one screen without a page
 * change: text, options, the key (tap the letter), explanation, marks and
 * negative marking, chapter and section.
 *
 * The duplicate guard is a 409 from the server, surfaced here as a warning with
 * an explicit "add it anyway" — a guard, not a wall, and never a silent second
 * copy of the same question.
 */

const blankDraft = (defaults = {}) => ({
  question_text: '',
  answer_type: 'single',
  options: [{ text: '' }, { text: '' }, { text: '' }, { text: '' }],
  correct_options: [],
  subject: defaults.subject || '',
  chapter: defaults.chapter || '',
  difficulty: 'medium',
  bloom_level: 'apply',
  marks: defaults.marks ?? 4,
  negative_marks: defaults.negative_marks ?? 1,
  time_seconds: 60,
  explanation_text: '',
  section_name: defaults.section_name || '',
  status: 'published',
  is_shared: false,
});

export default function QuestionAuthorForm({ open, onClose, onSaved, target = {}, defaults = {}, title }) {
  // Fresh draft every time it opens: callers key this component on `open`, so
  // a saved question never reappears half-typed on the next go.
  const [draft, setDraft] = useState(() => blankDraft(defaults));
  const [busy, setBusy] = useState(false);
  const [duplicate, setDuplicate] = useState(null);

  const set = (patch) => setDraft((d) => ({ ...d, ...patch }));

  const toggleCorrect = (idx) => {
    setDraft((d) => ({
      ...d,
      correct_options: d.answer_type === 'single'
        ? (d.correct_options.includes(idx) ? [] : [idx])
        : (d.correct_options.includes(idx)
          ? d.correct_options.filter((i) => i !== idx)
          : [...d.correct_options, idx]),
    }));
  };

  const save = async () => {
    const filled = draft.options.filter((o) => o.text.trim());
    if (!draft.question_text.trim()) return toast.error('Write the question first');
    if (filled.length < 2) return toast.error('At least two options are needed');
    // Options are compacted before they are sent, so the saved key indexes the
    // saved options — the old bug of a blank row in the middle shifting the key.
    const remap = [...new Set(draft.correct_options
      .map((idx) => draft.options.slice(0, idx).filter((o) => o.text.trim()).length)
      .filter((v) => Number.isFinite(v)))];
    if (!remap.length) return toast.error('Mark the correct option(s)');
    if (draft.answer_type === 'single' && remap.length !== 1) return toast.error('One correct option for an MCQ');

    setBusy(true);
    try {
      const url = target.assessment_id
        ? `/assessments/${target.assessment_id}/questions`
        : '/assessments/questions';
      await api.post(url, {
        ...draft,
        options: filled,
        correct_options: remap,
        assessment_id: target.assessment_id || undefined,
        batch_id: target.batch_id || undefined,
        allow_duplicate: duplicate ? true : undefined,
      });
      toast.success(target.assessment_id ? 'Question added to the paper' : 'Question saved to the bank');
      setDuplicate(null);
      if (onSaved) onSaved();
      if (onClose) onClose();
    } catch (err) {
      const data = err.response?.data;
      if (data?.code === 'DUPLICATE_QUESTION') {
        setDuplicate(data);
      } else {
        toast.error(data?.error || 'Could not save the question');
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} size="lg" title={title || (target.assessment_id ? 'Add a question' : 'Add to the question bank')}>
      <div className="space-y-5">
        {/* One job per section: the stem and key first, because everything
            else describes them — twenty-three controls on one plane read as
            a wall, the same controls under three headings read as a form. */}
        <fieldset className="space-y-3">
          <legend className="eyebrow mb-2 text-ink-3">Question &amp; answer key</legend>
        <Textarea
          label="Question"
          rows={3}
          data-autofocus
          value={draft.question_text}
          onChange={(e) => set({ question_text: e.target.value })}
          placeholder="A particle of mass m is projected…  (LaTeX or plain text both paste in)"
        />

        <div className="flex flex-wrap gap-2 text-sm">
          {[['single', 'MCQ — one correct'], ['multiple', 'Multi-correct']].map(([t, label]) => (
            <button
              key={t}
              type="button"
              onClick={() => set({ answer_type: t, correct_options: [] })}
              className={`h-9 px-3 rounded-ctrl border text-label-sm cursor-pointer transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 ${
                draft.answer_type === t
                  ? 'border-acc bg-acc text-on-acc font-semibold'
                  : 'border-hair text-ink-3 bg-card hover:bg-inset hover:text-ink'
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {draft.options.map((opt, idx) => {
          const marked = draft.correct_options.includes(idx);
          return (
            <div key={idx} className="flex items-center gap-2">
              <button
                type="button"
                aria-pressed={marked}
                title={marked ? 'Correct answer — tap to unmark' : 'Tap to mark as correct'}
                onClick={() => toggleCorrect(idx)}
                className={`w-9 h-9 shrink-0 rounded-ctrl border text-xs font-bold font-mono cursor-pointer transition-colors active:scale-[0.98] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 ${
                  marked ? 'border-ok bg-ok text-on-ok' : 'border-hair text-ink-3 bg-card hover:bg-inset hover:text-ink'
                }`}
              >
                {String.fromCharCode(65 + idx)}
              </button>
              <input
                className="flex-1 min-w-0 rounded-ctrl border border-hair bg-card text-ink px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-acc/30 focus:border-acc"
                value={opt.text}
                placeholder={`Option ${String.fromCharCode(65 + idx)}`}
                onChange={(e) => set({
                  options: draft.options.map((o, i) => (i === idx ? { ...o, text: e.target.value } : o)),
                })}
              />
            </div>
          );
        })}

        {draft.options.length < 8 && (
          <button
            type="button"
            onClick={() => set({ options: [...draft.options, { text: '' }] })}
            className="h-8 text-fine font-semibold text-acc hover:underline cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 rounded"
          >
            + Add option (max 8)
          </button>
        )}

        <p className="text-micro text-ink-4">
          The key is stored server-side and is never sent to a student, published or not.
        </p>
        </fieldset>

        <fieldset>
          <legend className="eyebrow mb-2 text-ink-3">Classification</legend>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <Input label="Subject" value={draft.subject} onChange={(e) => set({ subject: e.target.value })} placeholder="Physics" />
          <Input label="Chapter / topic" value={draft.chapter} onChange={(e) => set({ chapter: e.target.value })} placeholder="Rotational Motion" />
          <Input label="Marks" type="number" step="0.25" value={draft.marks} onChange={(e) => set({ marks: e.target.value })} />
          <Input label="Negative marking" type="number" step="0.25" value={draft.negative_marks} onChange={(e) => set({ negative_marks: e.target.value })} />
          <Select
            label="Difficulty"
            value={draft.difficulty}
            onChange={(e) => set({ difficulty: e.target.value })}
            options={['easy', 'medium', 'hard']}
          />
          <Input
            label="Section on the paper (optional)"
            value={draft.section_name}
            maxLength={80}
            onChange={(e) => set({ section_name: e.target.value })}
            placeholder="Section A"
          />
        </div>
        </fieldset>

        <fieldset className="border-t border-hair pt-4">
          <legend className="eyebrow mb-2 text-ink-3">Solution &amp; visibility</legend>
        <Textarea
          label="Explanation / solution"
          rows={2}
          value={draft.explanation_text}
          onChange={(e) => set({ explanation_text: e.target.value })}
          placeholder="Shown to students only if you enable solutions on the paper"
        />

        <div className="flex flex-wrap gap-x-6 gap-y-2.5 pt-1">
          <Checkbox
            checked={draft.status === 'published'}
            onChange={(e) => set({ status: e.target.checked ? 'published' : 'draft' })}
            label="Published"
            helper="Students can be given this item."
          />
          {!target.assessment_id && (
            <Checkbox
              checked={draft.is_shared}
              onChange={(e) => set({ is_shared: e.target.checked })}
              label="Shared bank item"
              helper="Faculty in this institute can reuse it."
            />
          )}
        </div>
        </fieldset>

        {duplicate && (
          <div className="rounded-ctrl border-hair border-l-4 border-l-warn bg-inset p-3">
            <p className="text-label-sm font-semibold text-warn">Already in the bank</p>
            <p className="text-fine text-ink-2 mt-1">{duplicate.error}</p>
            <p className="text-fine text-ink-3 mt-1.5 font-mono break-words">
              #{duplicate.duplicate_of} · {duplicate.in_paper ? 'on a paper' : 'in the bank'}
            </p>
          </div>
        )}
      </div>

      <div className="flex flex-col-reverse gap-2 mt-4 sm:flex-row sm:justify-end">
        <Button variant="secondary" className="h-10 w-full sm:w-auto" onClick={onClose}>Cancel</Button>
        <Button className="h-10 w-full sm:w-auto" onClick={save} loading={busy}>
          {duplicate ? 'Add it anyway' : 'Save question'}
        </Button>
      </div>
    </Modal>
  );
}
