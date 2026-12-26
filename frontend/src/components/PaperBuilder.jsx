import { useState, useEffect, useMemo } from 'react';
import { ArrowLeft, ArrowDown, ArrowUp, Plus } from 'lucide-react';
import Button from './Button';
import Badge from './Badge';
import Card from './Card';
import EmptyState from './EmptyState';
import Modal from './Modal';
import { fieldClass } from './ui/control';
import QuestionBankPicker from './QuestionBankPicker';
import QuestionAuthorForm from './QuestionAuthorForm';
import QuestionBulkImport from './QuestionBulkImport';
import api from '../services/api';
import toast from 'react-hot-toast';
import { useConfirm } from '../hooks/useConfirm';
import MathText from './MathText';

/**
 * PaperBuilder — compose the paper, then publish it.
 *
 * What a teacher is doing here is assembling, not typing: the header shows what
 * the paper is worth (marks, duration, sections) before it goes live, questions
 * group into sections, and the printed order is drag-free but explicit (▲▼), so
 * a reorder is one click and one save rather than deleting and retyping.
 *
 * Safety nets:
 *   * unsaved ordering/section edits are held locally and the page says so;
 *     leaving the paper or closing the tab asks first.
 *   * publishing is a server call that refuses an empty paper, reports the
 *     totals it is publishing with, and refuses a window that has already
 *     closed.
 *   * a paper that has been sat is frozen by the server (409), and this UI
 *     shows why instead of letting a teacher click into an error.
 */

function groupBySection(rows) {
  const groups = [];
  const index = new Map();
  rows.forEach((q, i) => {
    const key = q.section_name || '';
    if (!index.has(key)) {
      index.set(key, groups.length);
      groups.push({ key, label: key, items: [] });
    }
    groups[index.get(key)].items.push({ q, position: i + 1 });
  });
  return groups;
}

export default function PaperBuilder({ detail, onReload, onBack, onEdit, onIntegrity, onCertificates }) {
  const confirm = useConfirm();
  // Local edits only. Un-touched, the layout is derived from the server's copy,
  // so a reload cannot clobber what the teacher is arranging and a cascading
  // "state synced from props" effect is not needed.
  const [edits, setEdits] = useState(null);
  const [busy, setBusy] = useState(false);
  const [publishOpen, setPublishOpen] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [authorOpen, setAuthorOpen] = useState(false);
  const [bulkOpen, setBulkOpen] = useState(false);

  const paper = detail.assessment;

  const serverRows = useMemo(
    () => (detail.questions || []).map((q) => ({
      id: q.id,
      section_name: q.section_name || '',
      sort_order: q.sort_order ?? null,
    })),
    [detail.questions]
  );

  const rows = edits ?? serverRows;
  const dirty = useMemo(() => JSON.stringify(rows) !== JSON.stringify(serverRows), [rows, serverRows]);

  // The browser will not ask on its own: without this, a tab close or a
  // back-navigation drops the re-order silently.
  useEffect(() => {
    if (!dirty) return undefined;
    const handler = (e) => {
      e.preventDefault();
      e.returnValue = '';
      return '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [dirty]);

  const move = (index, delta) => {
    setEdits((prev) => {
      const next = (prev ?? rows).slice();
      const target = index + delta;
      if (target < 0 || target >= next.length) return prev;
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
  };

  const setSection = (id, name) => {
    setEdits((prev) => (prev ?? rows).map((r) => (r.id === id ? { ...r, section_name: name } : r)));
  };

  const setWholeSection = (fromKey, toKey) => {
    setEdits((prev) => (prev ?? rows).map((r) => (r.section_name === fromKey ? { ...r, section_name: toKey } : r)));
  };

  const saveOrder = async () => {
    setBusy(true);
    try {
      await api.put(`/assessments/${paper.id}/questions/order`, {
        order: rows.map((r) => ({ id: r.id, section_name: r.section_name || null })),
      });
      toast.success('Order and sections saved');
      // Reload first, then drop the local copy: the two then agree.
      if (onReload) await onReload();
      setEdits(null);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not save the paper layout');
    } finally {
      setBusy(false);
    }
  };

  const revert = () => {
    setEdits(null);
    toast('Unsaved layout changes discarded');
  };

  const removeQuestion = async (q) => {
    if (!(await confirm('Remove this question from the paper?'))) return;
    try {
      await api.delete(`/assessments/questions/${q.id}`);
      toast('Question removed');
      if (onReload) onReload();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not remove that question');
    }
  };

  const doPublish = async () => {
    setBusy(true);
    try {
      const { data } = await api.post(`/assessments/${paper.id}/publish`, { publish_questions: true });
      toast.success(`Published · ${data.totals.published_count} questions · ${data.totals.total_marks} marks`);
      setPublishOpen(false);
      if (onReload) onReload();
    } catch (err) {
      const d = err.response?.data;
      toast.error(d?.error || 'Could not publish the paper');
    } finally {
      setBusy(false);
    }
  };

  const leave = async () => {
    if (dirty && !(await confirm('You have unsaved order/section changes on this paper. Leave without saving?'))) return;
    if (onBack) onBack();
  };

  const target = useMemo(() => ({ assessment_id: paper.id, batch_id: paper.batch_id }), [paper.id, paper.batch_id]);

  const groups = useMemo(() => groupBySection(rows), [rows]);
  const byId = useMemo(() => new Map((detail.questions || []).map((q) => [q.id, q])), [detail.questions]);
  const totals = detail.totals || {};
  const locked = (detail.attempt_count ?? paper.attempt_count ?? 0) > 0;

  const sectionMarks = (items) => items.reduce((sum, { q }) => sum + Number(q.marks || 0), 0).toFixed(2);

  return (
    <div className="space-y-4">
      <button
        type="button"
        onClick={leave}
        className="-ml-2 inline-flex h-10 items-center gap-1.5 rounded-ctrl px-2 text-sm font-medium text-acc transition-colors hover:bg-acc-tint active:bg-acc-tint focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc cursor-pointer"
      >
        <ArrowLeft className="h-4 w-4" aria-hidden="true" /> All papers
      </button>

      <Card className="p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-h4 font-bold text-ink break-words">{paper.title}</h2>
            <p className="text-sm text-ink-3 mt-0.5 break-words">
              {paper.batch_name}
              {paper.subject ? ` · ${paper.subject}` : ''} ·{' '}
              <span className="tabular-nums font-mono">{paper.duration_minutes} min</span> ·{' '}
              window <span className="tabular-nums font-mono">{new Date(paper.starts_at).toLocaleString('en-IN')}</span> →{' '}
              <span className="tabular-nums font-mono">{new Date(paper.ends_at).toLocaleString('en-IN')}</span>
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            {paper.results_published_at && onCertificates && (
              <Button size="sm" variant="secondary" onClick={onCertificates}>Issue certificates</Button>
            )}
            {paper.integrity_enabled && onIntegrity && (
              <Button size="sm" variant="secondary" onClick={onIntegrity}>Integrity signals</Button>
            )}
            {onEdit && (
              <Button size="sm" variant="secondary" onClick={onEdit}>Edit settings</Button>
            )}
            <Button size="sm" variant="secondary" onClick={() => setPickerOpen(true)}>Pick from bank</Button>
            <Button size="sm" onClick={() => setAuthorOpen(true)}>
              <Plus className="h-4 w-4" aria-hidden="true" /> New question
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setBulkOpen(true)}>Paste sheet</Button>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 mt-4">
          <div className="rounded-ctrl border border-hair bg-inset p-2.5">
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">Questions</p>
            <p className="text-h5 font-bold text-ink tabular-nums font-mono mt-0.5">
              {totals.question_count ?? rows.length}
              {totals.published_count != null && totals.published_count !== totals.question_count
                ? <span className="text-micro font-semibold text-warn"> ({totals.published_count} published)</span>
                : null}
            </p>
          </div>
          <div className="rounded-ctrl border border-hair bg-inset p-2.5">
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">Total marks</p>
            <p className="text-h5 font-bold text-ink tabular-nums font-mono mt-0.5">{Number(totals.total_marks ?? 0)}</p>
          </div>
          <div className="rounded-ctrl border border-hair bg-inset p-2.5">
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">Negative</p>
            <p className="text-h5 font-bold text-ink tabular-nums font-mono mt-0.5">−{Number(totals.total_negative ?? 0)}</p>
          </div>
          <div className="rounded-ctrl border border-hair bg-inset p-2.5">
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">Status</p>
            <p className="text-h5 font-bold text-ink mt-0.5">{paper.status}</p>
          </div>
        </div>

        {locked && (
          <p className="text-fine text-warn border-l-4 border-l-warn bg-inset rounded-r-ctrl px-2.5 py-1.5 mt-3">
            Students have already sat this paper, so its questions and order are frozen — that is what keeps
            every mark sheet consistent with what was actually asked.
          </p>
        )}
        {paper.results_published_at && (
          <p className="text-micro text-ok font-mono tabular-nums mt-2">
            Marks published {new Date(paper.results_published_at).toLocaleString('en-IN')}
          </p>
        )}
      </Card>

      {dirty && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-ctrl border border-hair border-l-4 border-l-warn bg-inset px-3 py-2.5">
          <p className="text-label-sm text-ink-2">
            <span className="font-semibold text-warn">Unsaved layout changes.</span> Sections and order stay on this
            screen until you save them.
          </p>
          <div className="flex gap-2">
            <Button size="xs" variant="secondary" onClick={revert} disabled={busy}>Revert</Button>
            <Button size="xs" onClick={saveOrder} disabled={busy}>{busy ? 'Saving…' : 'Save layout'}</Button>
          </div>
        </div>
      )}

      {rows.length === 0 ? (
        <Card className="p-4">
          <EmptyState
            title="Nothing on this paper yet"
            helper="Pick from the bank (fastest), author one, or paste a whole sheet."
            action={
              <>
                <Button size="sm" onClick={() => setPickerOpen(true)}>Pick from bank</Button>
                <Button size="sm" variant="secondary" onClick={() => setAuthorOpen(true)}>New question</Button>
              </>
            }
          />
        </Card>
      ) : (
        <div className="space-y-4">
          {groups.map((group, gi) => (
            <div key={`${group.key}-${gi}`} className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <div className="w-56 min-w-0 max-w-full">
                  <input
                    aria-label="Section name"
                    className={fieldClass({ size: 'sm', extra: 'font-semibold' })}
                    placeholder="Ungrouped — name this section"
                    value={group.label}
                    maxLength={80}
                    disabled={locked}
                    onChange={(e) => setWholeSection(group.key, e.target.value)}
                  />
                </div>
                <span className="text-micro font-mono tabular-nums text-ink-3">
                  {group.items.length} Q · {sectionMarks(group.items)} marks
                </span>
              </div>

              {group.items.map(({ q, position }) => {
                const full = byId.get(q.id) || q;
                const idx = rows.findIndex((r) => r.id === q.id);
                return (
                  <Card key={q.id} className="p-3.5">
                    <div className="flex items-start gap-3">
                      <div className="flex flex-col items-center gap-1 pt-0.5">
                        <span className="text-micro font-mono tabular-nums text-ink-4">Q{position}</span>
                        <button
                          type="button"
                          aria-label="Move up"
                          disabled={locked || idx === 0}
                          onClick={() => move(idx, -1)}
                          className="grid h-6 w-6 place-items-center rounded-full border border-hair text-ink-3 transition-colors hover:bg-inset hover:text-ink disabled:opacity-30 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
                        >
                          <ArrowUp className="h-3 w-3" aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          aria-label="Move down"
                          disabled={locked || idx >= rows.length - 1}
                          onClick={() => move(idx, 1)}
                          className="grid h-6 w-6 place-items-center rounded-full border border-hair text-ink-3 transition-colors hover:bg-inset hover:text-ink disabled:opacity-30 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
                        >
                          <ArrowDown className="h-3 w-3" aria-hidden="true" />
                        </button>
                      </div>

                      <div className="flex-1 min-w-0">
                        <p className="text-label-sm text-ink break-words"><MathText text={full.question_text} /></p>
                        <ul className="mt-1.5 space-y-0.5">
                          {(full.options || []).map((o, oi) => (
                            <li
                              key={oi}
                              className={`text-micro flex gap-2 ${(full.correct_options || []).includes(oi) ? 'text-ok font-semibold' : 'text-ink-3'}`}
                            >
                              <span className="font-mono">{String.fromCharCode(65 + oi)}.</span>
                              <span className="min-w-0 break-words"><MathText text={o.text} /></span>
                            </li>
                          ))}
                        </ul>
                        <div className="flex flex-wrap items-center gap-1.5 mt-2">
                          <Badge variant="neutral">{full.difficulty}</Badge>
                          <Badge variant="neutral">{full.answer_type === 'multiple' ? 'multi-correct' : 'MCQ'}</Badge>
                          {full.chapter && <Badge variant="neutral">{full.chapter}</Badge>}
                          <Badge variant={full.status === 'published' ? 'ok' : 'warn'}>{full.status}</Badge>
                          {full.origin_question_id && <span className="text-micro text-ink-4">from bank #{full.origin_question_id}</span>}
                          <span className="text-micro text-ink-4 font-mono tabular-nums">
                            +{Number(full.marks)} / −{Number(full.negative_marks)}
                          </span>
                        </div>
                        <div className="mt-2 w-44 max-w-full">
                          <input
                            aria-label={`Section for question ${position}`}
                            className={fieldClass({ size: 'sm' })}
                            placeholder="Section for this question"
                            value={q.section_name}
                            maxLength={80}
                            disabled={locked}
                            onChange={(e) => setSection(q.id, e.target.value)}
                          />
                        </div>
                      </div>

                      <button
                        type="button"
                        disabled={locked}
                        className="inline-flex h-9 shrink-0 items-center rounded-ctrl px-2 text-xs font-medium text-ink-3 transition-colors hover:text-bad disabled:opacity-30 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
                        onClick={() => removeQuestion(q)}
                      >
                        Remove
                      </button>
                    </div>
                  </Card>
                );
              })}
            </div>
          ))}
        </div>
      )}

      {rows.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
          <p className="text-micro text-ink-4">
            Publishing makes this paper open to the batch inside its window. Marks stay hidden until you run
            “Publish marks”.
          </p>
          <Button onClick={() => setPublishOpen(true)} disabled={locked}>Publish paper</Button>
        </div>
      )}

      <QuestionBankPicker
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        paper={paper}
        onPicked={() => onReload && onReload()}
        onAuthor={() => { setPickerOpen(false); setAuthorOpen(true); }}
        onBulk={() => { setPickerOpen(false); setBulkOpen(true); }}
      />

      <QuestionAuthorForm
        key={`author-${authorOpen ? 'open' : 'closed'}`}
        open={authorOpen}
        onClose={() => setAuthorOpen(false)}
        onSaved={() => onReload && onReload()}
        target={target}
        defaults={{ subject: paper.subject || '', chapter: '', section_name: '' }}
      />

      <QuestionBulkImport
        key={`bulk-${bulkOpen ? 'open' : 'closed'}`}
        open={bulkOpen}
        onClose={() => setBulkOpen(false)}
        onSaved={() => onReload && onReload()}
        target={target}
      />

      <Modal
        open={publishOpen}
        onClose={() => setPublishOpen(false)}
        title={`Publish “${paper.title}”?`}
      >
        <ul className="text-label-sm text-ink-2 space-y-1.5">
          <li>{totals.question_count ?? rows.length} questions · {totals.published_count ?? 0} already published</li>
          <li><span className="font-mono tabular-nums">{Number(totals.total_marks ?? 0)}</span> total marks,
            {' '}−<span className="font-mono tabular-nums">{Number(totals.total_negative ?? 0)}</span> negative</li>
          <li>{paper.duration_minutes} minutes, batch {paper.batch_name}</li>
          <li>Draft questions on this paper are published with it.</li>
        </ul>
        <div className="mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end pt-1">
          <Button variant="secondary" className="h-10 w-full sm:w-auto" onClick={() => setPublishOpen(false)}>Cancel</Button>
          <Button className="h-10 w-full sm:w-auto" onClick={doPublish} loading={busy}>
            {busy ? 'Publishing…' : 'Publish'}
          </Button>
        </div>
      </Modal>
    </div>
  );
}
