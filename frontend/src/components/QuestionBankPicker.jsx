import { useState, useEffect, useCallback, useMemo } from 'react';
import Button from './Button';
import Badge from './Badge';
import Modal from './Modal';
import Card from './Card';
import Select from './ui/Select';
import EmptyState from './EmptyState';
import { SkeletonListPage } from './Skeleton';
import api from '../services/api';
import toast from 'react-hot-toast';
import MathText from './MathText';

/**
 * QuestionBankPicker — browse what already exists and pick it into a paper.
 *
 * This is the "reuse before retype" surface: the same filters a coaching
 * teacher thinks in (subject → chapter → difficulty → MCQ/multi-correct), an
 * owner filter for "my questions" vs the shared pile, and a checkbox per item
 * that copies it onto the paper without consuming it from the bank.
 *
 * `variant="modal"` is the composer's picker; `variant="inline"` is the
 * Question Bank tab. One list, one rule about what the caller may see — the
 * server decides that (see bankVisibilitySql), this component only asks.
 */

const DIFFICULTIES = ['easy', 'medium', 'hard'];
const TYPES = [
  { id: 'single', label: 'MCQ (one correct)' },
  { id: 'multiple', label: 'Multi-correct' },
];
const OWNERS = [
  { id: 'all', label: 'All I can reach' },
  { id: 'mine', label: 'My questions' },
  { id: 'shared', label: 'Shared by faculty' },
];

function QuestionRow({ q, selectable, checked, onToggle, onShare, sharing }) {
  const inPaper = q.already_in_paper === true;
  const correct = Array.isArray(q.correct_options) ? q.correct_options : [];

  return (
    <div className={`flex items-start gap-3 p-3 rounded-ctrl border bg-card ${
      inPaper ? 'border-hair opacity-70' : 'border-hair hover:bg-inset'
    }`}>
      {selectable && (
        <input
          type="checkbox"
          aria-label={`Select question ${q.id}`}
          className="mt-1.5 h-4 w-4 shrink-0 accent-acc cursor-pointer disabled:cursor-not-allowed"
          checked={checked}
          disabled={inPaper}
          onChange={() => onToggle(q.id)}
        />
      )}
      <div className="min-w-0 flex-1">
        <p className="text-label-sm text-ink leading-snug break-words"><MathText text={q.question_text} /></p>
        <ol className="mt-1.5 space-y-0.5">
          {(q.options || []).map((o, idx) => (
            <li
              key={idx}
              className={`text-micro flex gap-1.5 ${correct.includes(idx) ? 'text-ok font-semibold' : 'text-ink-3'}`}
            >
              <span className="font-mono shrink-0">{String.fromCharCode(65 + idx)}.</span>
              <span className="min-w-0 break-words"><MathText text={o.text} /></span>
            </li>
          ))}
        </ol>
        <div className="flex flex-wrap items-center gap-1.5 mt-2">
          {q.subject && <Badge variant="neutral">{q.subject}</Badge>}
          {q.chapter && <Badge variant="neutral">{q.chapter}</Badge>}
          <Badge variant="neutral">{q.difficulty}</Badge>
          <Badge variant="neutral">{q.answer_type === 'multiple' ? 'multi-correct' : 'MCQ'}</Badge>
          <span className="text-micro font-mono tabular-nums text-ink-4">
            +{Number(q.marks)} / −{Number(q.negative_marks)}
          </span>
          {q.is_shared && <Badge variant="info">shared</Badge>}
          {q.status !== 'published' && <Badge variant="warn">{q.status}</Badge>}
          {inPaper && <span className="text-micro font-semibold text-warn">already on this paper</span>}
        </div>
        {q.explanation_text && (
          <p className="text-micro text-ink-3 mt-1.5 border-l-4 border-l-acc bg-inset rounded-r-ctrl px-2 py-1">
            {q.explanation_text}
          </p>
        )}
      </div>
      {onShare && (
        <button
          type="button"
          disabled={sharing}
          onClick={() => onShare(q)}
          title={q.is_shared
            ? 'Shared: other teachers in this institute can pick it. Click to make it private again.'
            : 'Share this question with your colleagues in the same institute'}
          className="h-8 shrink-0 rounded-full px-2.5 text-micro font-semibold border border-hair text-ink-3 bg-card transition-colors hover:bg-inset hover:text-ink disabled:opacity-50 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
        >
          {q.is_shared ? 'Unshare' : 'Share'}
        </button>
      )}
    </div>
  );
}

export default function QuestionBankPicker({
  open,
  onClose,
  variant = 'modal',
  paper = null,
  allowPick = true,
  onPicked,
  onAuthor,
  onBulk,
  canShare = true,
  refreshKey = 0,
}) {
  const [filters, setFilters] = useState({
    search: '', subject: '', chapter: '', difficulty: '', answer_type: '', owner: 'all',
  });
  const [debounced, setDebounced] = useState(filters);
  const [facets, setFacets] = useState(null);
  const [items, setItems] = useState([]);
  const [page, setPage] = useState(1);
  const [pages, setPages] = useState(1);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState([]);
  const [section, setSection] = useState('');
  const [busy, setBusy] = useState(false);
  const [sharingId, setSharingId] = useState(null);

  // Typing in a search box should not fire a query per keystroke.
  useEffect(() => {
    const t = setTimeout(() => setDebounced(filters), 260);
    return () => clearTimeout(t);
  }, [filters]);

  // A filter change goes back to page one. Done at the call site rather than in
  // an effect, so it cannot cascade a second render.
  const applyFilters = (patch) => {
    setFilters((prev) => ({ ...prev, ...patch }));
    setPage(1);
  };

  // Pure loader: it returns data and touches no state, so the effect below can
  // await it and still never set state synchronously (or after unmount).
  const paperId = paper?.id;
  const fetchBank = useCallback(async () => {
    const params = { per_page: 30, page };
    Object.entries(debounced).forEach(([k, v]) => { if (v) params[k] = v; });
    if (allowPick && paperId) params.for_assessment = paperId;
    const { data } = await api.get('/assessments/questions', { params });
    return {
      items: data.questions || [],
      total: data.pagination?.total ?? (data.questions || []).length,
      pages: data.pagination?.total_pages || 1,
    };
  }, [debounced, page, allowPick, paperId]);

  useEffect(() => {
    if (open === false) return undefined;
    let cancelled = false;
    fetchBank()
      .then((payload) => {
        if (cancelled) return;
        setItems(payload.items);
        setTotal(payload.total);
        setPages(payload.pages);
      })
      .catch((err) => { if (!cancelled) { setItems([]); toast.error(err.response?.data?.error || 'Could not load the question bank'); } })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
    // refreshKey is the parent's "something was authored, read it again".
  }, [open, fetchBank, refreshKey]);

  // Called from event handlers only, where setting state is the point.
  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const payload = await fetchBank();
      setItems(payload.items);
      setTotal(payload.total);
      setPages(payload.pages);
    } catch (err) {
      setItems([]);
      toast.error(err.response?.data?.error || 'Could not load the question bank');
    } finally {
      setLoading(false);
    }
  }, [fetchBank]);

  useEffect(() => {
    if (open === false) return undefined;
    let cancelled = false;
    api.get('/assessments/questions/facets')
      .then(({ data }) => { if (!cancelled) setFacets(data); })
      .catch(() => { if (!cancelled) setFacets(null); });
    return () => { cancelled = true; };
  }, [open]);

  const toggle = (id) => {
    setSelected((prev) => (prev.includes(id) ? prev.filter((v) => v !== id) : [...prev, id]));
  };

  const pick = async () => {
    if (!paper?.id) return toast.error('Open a paper first');
    if (!selected.length) return toast.error('Select at least one question');
    setBusy(true);
    try {
      const { data } = await api.post(`/assessments/${paper.id}/questions/from-bank`, {
        question_ids: selected,
        section_name: section.trim() || null,
      });
      const skipped = (data.skipped_already || []).length;
      const hidden = (data.not_visible || []).length;
      toast.success(
        `${data.attached} added from the bank`
        + (skipped ? ` · ${skipped} already on the paper` : '')
        + (hidden ? ` · ${hidden} you cannot reach` : '')
      );
      setSelected([]);
      setSection('');
      await refresh();
      if (onPicked) onPicked(data);
      if (variant === 'modal' && onClose) onClose();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not add those questions to the paper');
    } finally {
      setBusy(false);
    }
  };

  const share = async (q) => {
    setSharingId(q.id);
    try {
      await api.put(`/assessments/questions/${q.id}`, { is_shared: !q.is_shared });
      toast.success(q.is_shared ? 'Made private — only you and your batches can see it' : 'Shared with your institute');
      await refresh();
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not change the sharing of that question');
    } finally {
      setSharingId(null);
    }
  };

  const subjectOptions = useMemo(() => facets?.subjects || [], [facets]);
  const chapterOptions = useMemo(() => facets?.chapters || [], [facets]);

  const body = (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <input
          className="h-9 min-w-0 flex-1 rounded-ctrl border border-hair bg-card text-ink px-3 text-sm focus:outline-none focus:ring-2 focus:ring-acc/30 focus:border-acc placeholder:text-ink-4"
          placeholder="Search the question text…"
          value={filters.search}
          onChange={(e) => applyFilters({ search: e.target.value })}
        />
        <Select
          size="sm"
          aria-label="Subject"
          value={filters.subject}
          onChange={(e) => applyFilters({ subject: e.target.value, chapter: '' })}
        >
          <option value="">Any subject</option>
          {subjectOptions.map((s) => (
            <option key={s.name} value={s.name}>{s.name} ({s.count})</option>
          ))}
        </Select>
        <Select
          size="sm"
          aria-label="Chapter"
          value={filters.chapter}
          onChange={(e) => applyFilters({ chapter: e.target.value })}
        >
          <option value="">Any chapter</option>
          {chapterOptions.map((c) => <option key={c.name} value={c.name}>{c.name} ({c.count})</option>)}
        </Select>
        <Select
          size="sm"
          aria-label="Difficulty"
          value={filters.difficulty}
          onChange={(e) => applyFilters({ difficulty: e.target.value })}
        >
          <option value="">Any difficulty</option>
          {DIFFICULTIES.map((d) => <option key={d} value={d}>{d}</option>)}
        </Select>
        <Select
          size="sm"
          aria-label="Question type"
          value={filters.answer_type}
          onChange={(e) => applyFilters({ answer_type: e.target.value })}
        >
          <option value="">Any type</option>
          {TYPES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
        </Select>
        <Select
          size="sm"
          aria-label="Whose questions"
          value={filters.owner}
          onChange={(e) => applyFilters({ owner: e.target.value })}
        >
          {OWNERS.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        </Select>
      </div>

      {facets && (
        <p className="text-fine text-ink-3">
          <span className="font-mono tabular-nums text-ink">{facets.total}</span> in the bank you can reach ·{' '}
          <span className="font-mono tabular-nums text-ink">{facets.mine}</span> yours ·{' '}
          <span className="font-mono tabular-nums text-ink">{facets.shared}</span> shared
        </p>
      )}

      {loading && <SkeletonListPage rows={4} />}

      {!loading && items.length === 0 && (
        <EmptyState
          title="Nothing matches yet"
          helper={facets?.total
            ? 'Loosen a filter — or author the question and share it with your colleagues.'
            : 'The bank is empty for now. Author a question, or paste a sheet of them.'}
          action={(onAuthor || onBulk) ? (
            <>
              {onAuthor && <Button size="sm" onClick={onAuthor}>Author a question</Button>}
              {onBulk && <Button size="sm" variant="secondary" onClick={onBulk}>Paste questions</Button>}
            </>
          ) : null}
        />
      )}

      {!loading && items.length > 0 && (
        <div className="space-y-2">
          {items.map((q) => (
            <QuestionRow
              key={q.id}
              q={q}
              selectable={allowPick}
              checked={selected.includes(q.id)}
              onToggle={toggle}
              onShare={canShare && q.assessment_id == null ? share : null}
              sharing={sharingId === q.id}
            />
          ))}
        </div>
      )}

      {!loading && pages > 1 && (
        <div className="flex items-center justify-between gap-2 pt-1">
          <Button size="xs" variant="secondary" onClick={() => setPage(Math.max(1, page - 1))} disabled={page <= 1}>
            Previous
          </Button>
          <span className="text-fine font-mono tabular-nums text-ink-3">
            page {page} / {pages} · {total} questions
          </span>
          <Button size="xs" variant="secondary" onClick={() => setPage(Math.min(pages, page + 1))} disabled={page >= pages}>
            Next
          </Button>
        </div>
      )}

      {allowPick && (
        <div className="flex flex-wrap items-end gap-2 pt-2 border-t border-hair">
          <label className="flex-1 min-w-40 text-xs font-semibold text-ink-2">
            Section (optional)
            <input
              className="mt-1 h-9 w-full rounded-ctrl border border-hair bg-card text-ink px-3 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-acc/30 focus:border-acc placeholder:text-ink-4"
              placeholder="e.g. Section A — Physics"
              value={section}
              onChange={(e) => setSection(e.target.value)}
              maxLength={80}
            />
          </label>
          {onAuthor && <Button size="sm" variant="secondary" onClick={onAuthor}>+ New question</Button>}
          {onBulk && <Button size="sm" variant="secondary" onClick={onBulk}>Paste sheet</Button>}
          <Button size="sm" onClick={pick} disabled={busy || !selected.length}>
            {busy ? 'Adding…' : `Add ${selected.length || ''} to paper`}
          </Button>
        </div>
      )}
    </div>
  );

  if (variant === 'inline') {
    return <Card className="p-4">{body}</Card>;
  }

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      title="Pick from the question bank"
      subtitle={paper ? `Into “${paper.title}” — the bank keeps its copy` : 'Browse the bank'}
    >
      {body}
    </Modal>
  );
}
