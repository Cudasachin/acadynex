import { useState, useMemo } from 'react';
import Button from './Button';
import Modal from './Modal';
import Alert from './ui/Alert';
import Badge from './Badge';
import { parseCoachingSheet } from './QuestionSheetParser';
import api from '../services/api';
import toast from 'react-hot-toast';

/**
 * QuestionBulkImport — paste a coaching sheet in plain text and get questions.
 *
 * The parsing itself lives in QuestionSheetParser.js so it can be tested (and
 * reasoned about) without React; this file is the paste box, the live preview,
 * and the import call.
 *
 * Nothing here is silent: rows the parser cannot resolve are listed and NOT
 * sent, and the server validates every row again and skips what it cannot take
 * (including a duplicate of something already in the bank), so a bad paste
 * never lands a half-built paper.
 */

export default function QuestionBulkImport({ open, onClose, onSaved, target = {} }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [importErrors, setImportErrors] = useState([]);

  const { questions, problems, json } = useMemo(() => parseCoachingSheet(text), [text]);

  const run = async () => {
    if (!questions.length) return toast.error('Nothing usable in that paste yet');
    setBusy(true);
    // Row-level failures used to fan out as one toast per row — a 500-row
    // paste with 40 bad rows buried the screen in toasts that vanished before
    // anyone could read them. They are a capped inline list now.
    setImportErrors([]);
    try {
      const { data } = await api.post('/assessments/questions/bulk', {
        assessment_id: target.assessment_id || undefined,
        batch_id: target.batch_id || undefined,
        questions: questions.map((q) => q.question),
      });
      const rowErrors = data.errors || [];
      if (rowErrors.length) setImportErrors(rowErrors);
      else {
        toast.success(`${data.imported} imported${data.skipped ? `, ${data.skipped} skipped` : ''}`);
        setText('');
      }
      if (onSaved) onSaved();
      if (!rowErrors.length && onClose) onClose();
    } catch (err) {
      const d = err.response?.data;
      setImportErrors(d?.errors?.length ? d.errors : [{ row: '—', error: d?.error || 'Import failed' }]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      title="Paste questions"
      subtitle="Plain text out of a Word sheet — numbered Q1 / Q2, or one question per blank-line block"
    >
      <div className="space-y-3">
        <textarea
          rows={12}
          spellCheck={false}
          data-autofocus
          className="w-full rounded-ctrl border border-hair bg-inset text-ink px-3 py-2 font-mono text-xs focus:outline-none focus:ring-2 focus:ring-acc/30 focus:border-acc"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={'Q1. The dimensional formula of Planck\'s constant is\n(a) [ML^2T^-1] (b) [ML^2T^-2]\n(c) [M^2LT^-1] (d) [MLT^-1]\nAns: (a)\nSol: h = E x t\nMarks: 4  Neg: 1\nChapter: Units and Dimensions'}
        />

        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={questions.length ? 'ok' : 'neutral'}>
            {questions.length} ready
          </Badge>
          <Badge variant={problems.length ? 'warn' : 'neutral'}>
            {problems.length} not understood
          </Badge>
          {json && <Badge variant="info">JSON array detected</Badge>}
          <span className="text-micro text-ink-4">Up to 500 per paste.</span>
        </div>

        {/* The dialog itself is the only scroller: two inner overflow regions
            used to make a scrollbar inside a scrollbar. */}
        {importErrors.length > 0 && (
          <Alert tone="bad" title={`${importErrors.length} row${importErrors.length === 1 ? '' : 's'} rejected`}>
            <ul className="mt-1 space-y-0.5">
              {importErrors.slice(0, 12).map((e, i) => (
                <li key={i} className="font-mono">
                  Row {e.row}: {e.error}
                </li>
              ))}
            </ul>
            {importErrors.length > 12 && (
              <p className="mt-1">…and {importErrors.length - 12} more. Fix the paste and retry.</p>
            )}
          </Alert>
        )}

        {problems.length > 0 && (
          <div className="rounded-ctrl border border-hair border-l-4 border-l-warn bg-inset p-3">
            <p className="text-fine font-semibold text-warn mb-1">Not imported</p>
            <ul className="space-y-0.5">
              {problems.slice(0, 40).map((p, i) => (
                <li key={i} className="text-micro text-ink-2 font-mono">{p}</li>
              ))}
            </ul>
          </div>
        )}

        {questions.length > 0 && (
          <div className="rounded-ctrl border border-hair bg-card p-3 space-y-2">
            {questions.slice(0, 12).map((q) => (
              <div key={q.number} className="text-fine">
                <p className="text-ink font-semibold">
                  <span className="font-mono text-ink-4 mr-1">Q{q.number}</span>
                  {q.question.question_text.length > 120
                    ? `${q.question.question_text.slice(0, 120)}…`
                    : q.question.question_text}
                </p>
                <p className="text-ink-3 mt-0.5">
                  {(q.question.options || []).length} options · key{' '}
                  <span className="font-mono">
                    {(q.question.correct_options || []).map((i) => String.fromCharCode(65 + i)).join(', ') || '—'}
                  </span>{' '}
                  · +{q.question.marks}/−{q.question.negative_marks}
                  {q.question.chapter ? ` · ${q.question.chapter}` : ''}
                </p>
              </div>
            ))}
            {questions.length > 12 && (
              <p className="text-micro text-ink-4">…and {questions.length - 12} more</p>
            )}
          </div>
        )}
      </div>

      <div className="flex flex-col-reverse gap-2 mt-4 sm:flex-row sm:justify-end">
        <Button variant="secondary" className="h-10 w-full sm:w-auto" onClick={onClose}>Cancel</Button>
        <Button className="h-10 w-full sm:w-auto" onClick={run} disabled={busy || !questions.length}>
          {busy ? 'Importing…' : `Import ${questions.length || ''} question${questions.length === 1 ? '' : 's'}`}
        </Button>
      </div>
    </Modal>
  );
}
