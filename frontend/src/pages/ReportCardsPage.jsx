import { useState, useEffect, useCallback } from 'react';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import Button from '../components/Button';
import Badge from '../components/Badge';
import Modal from '../components/Modal';
import StatBand from '../components/StatBand';
import EmptyState from '../components/EmptyState';
import { SkeletonListPage } from '../components/Skeleton';
import PrintSheet from '../components/print/PrintSheet';
import DataGrid from '../components/data/DataGrid';
import { IdentityCell, MetricCell, StatusCell } from '../components/data/cells';
import ProgressRing from '../components/gamify/ProgressRing';
import ReportCardTemplateEditor from '../components/ReportCardTemplateEditor';
import api from '../services/api';
import { useAuthStore } from '../stores/authStore';
import { printElement } from '../utils/print';
import Select from '../components/ui/Select';
import Textarea from '../components/ui/Textarea';
import toast from 'react-hot-toast';
import {
  barClass,
  dotClass,
  inkClass,
  pctText,
  toneFor,
} from '../utils/reportCardTones';

/**
 * ReportCardsPage — the mark sheet a teacher can actually argue with.
 *
 * The composite is computed from five live components (tests, assignments,
 * attendance, H5P and participation) under a template the teacher owns. Two
 * rules govern everything here:
 *
 *   1. A component with no data is NEVER counted as zero. It drops out and the
 *      remaining weights re-normalise; the card says so and shows the coverage.
 *   2. A human correction is an OVERRIDE, not an edit. The computed score stays
 *      on the card beside the override, with who made it, when and what it was
 *      made against.
 */

const SOURCE_BADGE = {
  cohort: { variant: 'ok', label: 'Cohort policy' },
  tenant: { variant: 'info', label: 'Institute default' },
  builtin: { variant: 'warn', label: 'Built-in defaults' },
};

function scoreText(value, digits = 1) {
  const text = pctText(value, digits);
  return text === null ? '—' : `${text}%`;
}

function gradeTone(gradeBands, grade) {
  if (!grade || !Array.isArray(gradeBands)) return 'neutral';
  const band = gradeBands.find((b) => b.grade === grade);
  const threshold = Number(band?.min_percent);
  if (!Number.isFinite(threshold)) return 'neutral';
  if (threshold >= 80) return 'ok';
  if (threshold >= 60) return 'info';
  if (threshold >= 40) return 'warn';
  return 'bad';
}

/**
 * One component, one container: the score, the weight it carried, and the
 * points it actually contributed. The note explains an absent component in the
 * same slot, so "no data yet" is never mistaken for a zero.
 */
function ComponentTile({ component }) {
  const t = toneFor(component.key);
  const missing = !component.available;
  return (
    <div
      className={`rounded-ctrl border p-3 flex flex-col gap-2 ${
        missing ? 'border-hair bg-inset' : 'border-hair bg-card'
      }`}
    >
      <div className="flex items-center gap-2 min-w-0">
        <span className={`w-2 h-2 rounded-full shrink-0 ${dotClass(t)}`} aria-hidden="true" />
        <p className="text-fine font-semibold text-ink truncate">{component.label}</p>
        <span className="ml-auto text-micro font-mono tabular-nums text-ink-4 shrink-0">
          {component.weight}%
        </span>
      </div>

      <p className={`text-h3 leading-none font-mono tabular-nums ${missing ? 'text-ink-4' : 'text-ink'}`}>
        {missing ? 'no data' : scoreText(component.pct)}
      </p>

      <div className="h-1.5 w-full rounded-full bg-tiledeep overflow-hidden" aria-hidden="true">
        <div
          className={`h-full rounded-full ${barClass(t)}`}
          style={{ width: `${missing ? 0 : Math.max(0, Math.min(100, Number(component.pct) || 0))}%` }}
        />
      </div>

      <div className="text-micro text-ink-4 flex flex-wrap gap-x-3 gap-y-1">
        {component.effective_weight > 0 ? (
          <span>
            carries <span className="font-mono tabular-nums text-ink-3">{component.effective_weight}%</span>
          </span>
        ) : null}
        {component.weighted_points !== null && component.weighted_points !== undefined ? (
          <span>
            adds <span className={`font-mono tabular-nums ${inkClass(t)}`}>{component.weighted_points}</span> pts
          </span>
        ) : null}
      </div>

      {missing && component.note ? (
        <p className="text-micro text-ink-4 border-l-2 border-l-warn pl-2">{component.note}</p>
      ) : null}
    </div>
  );
}

/** The grade ladder with the student's own score marked on it. */
function GradeScale({ gradeBands, value }) {
  const bands = [...(gradeBands || [])].sort((a, b) => Number(b.min_percent) - Number(a.min_percent));
  const numeric = Number(value);
  const showMarker = Number.isFinite(numeric);
  return (
    <div>
      <div className="relative h-8 rounded-full bg-tiledeep overflow-hidden border border-hair">
        <div className="absolute inset-0 flex">
          {bands.map((band) => (
            <div
              key={`seg-${band.grade}`}
              className={`h-full ${barClass(gradeTone(bands, band.grade))} opacity-25`}
              style={{ flexGrow: 1 }}
              title={`${band.grade} from ${band.min_percent}%`}
            />
          ))}
        </div>
        {showMarker ? (
          <div
            className="absolute top-0 h-full w-0.5 bg-ink"
            style={{ left: `${Math.max(0, Math.min(100, numeric))}%` }}
            aria-hidden="true"
          />
        ) : null}
      </div>
      <div className="flex justify-between mt-1.5">
        {bands.map((band) => (
          <span key={`lbl-${band.grade}`} className="text-micro font-mono text-ink-4">
            {band.grade} {band.min_percent}
          </span>
        ))}
      </div>
    </div>
  );
}

/**
 * The override form. Saving shows the recorded basis — the score the engine
 * computed at that moment — so a printed card can be defended later.
 */
function OverridePanel({ card, batchId, onSaved, onCleared }) {
  const [editing, setEditing] = useState(false);
  const [score, setScore] = useState('');
  const [remarks, setRemarks] = useState('');
  const [busy, setBusy] = useState(false);

  // Seed the draft each time editing opens (and re-seed if the card's stored
  // values change underneath the open form — same triggers the old effect
  // had). Done during render via the previous-value comparison react.dev
  // prescribes; doing it in an effect set state right after render, which is
  // the cascading render set-state-in-effect flags.
  const [prevDraft, setPrevDraft] = useState({
    editing,
    final: card.final_percentage,
    override: card.override,
  });
  if (editing !== prevDraft.editing
      || card.final_percentage !== prevDraft.final
      || card.override !== prevDraft.override) {
    setPrevDraft({ editing, final: card.final_percentage, override: card.override });
    if (editing) {
      setScore(card.final_percentage === null || card.final_percentage === undefined
        ? ''
        : String(card.final_percentage));
      setRemarks(card.override?.remarks || '');
    }
  }

  const save = async () => {
    const value = Number(score);
    if (!Number.isFinite(value) || value < 0 || value > 100) {
      toast.error('Enter a score between 0 and 100.');
      return;
    }
    setBusy(true);
    try {
      const { data } = await api.put(
        `/report-cards/batch/${batchId}/students/${card.student_id}/override`,
        { score: value, remarks: remarks.trim() || null }
      );
      toast.success('Override recorded');
      setEditing(false);
      onSaved?.(data.card);
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not record the override');
    } finally {
      setBusy(false);
    }
  };

  const clear = async () => {
    setBusy(true);
    try {
      const { data } = await api.delete(
        `/report-cards/batch/${batchId}/students/${card.student_id}/override`
      );
      toast.success(data.message || 'Override removed');
      onCleared?.(data.card);
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not remove the override');
    } finally {
      setBusy(false);
    }
  };

  if (card.override && !editing) {
    return (
      <div className="rounded-ctrl border border-hair bg-inset p-3 border-l-4 border-l-acc">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-micro uppercase tracking-[0.12em] font-mono text-ink-4 mb-1">
              Teacher override on record
            </p>
            <p className="text-label-sm text-ink">
              Final score set to <span className="font-mono tabular-nums font-semibold">{scoreText(card.override.score)}</span>
              {' '}against a computed{' '}
              <span className="font-mono tabular-nums">{scoreText(card.override.computed_percentage_snapshot)}</span>
              {card.override.computed_grade_snapshot ? ` (${card.override.computed_grade_snapshot})` : ''}.
            </p>
            {card.override.remarks ? (
              <p className="text-fine text-ink-2 mt-1.5 italic">“{card.override.remarks}”</p>
            ) : null}
            <p className="text-micro text-ink-4 mt-1.5 font-mono">
              {card.override.by_name || 'Staff'} · {card.override.at ? new Date(card.override.at).toLocaleString('en-IN') : '—'}
            </p>
          </div>
          <div className="flex flex-col gap-1.5 shrink-0">
            <Button size="xs" variant="secondary" onClick={() => setEditing(true)}>Amend</Button>
            <Button size="xs" variant="ghost" onClick={clear} disabled={busy}>Remove</Button>
          </div>
        </div>
      </div>
    );
  }

  if (editing) {
    return (
      <div className="rounded-ctrl border border-hair bg-card p-3 space-y-2.5">
        <p className="text-micro uppercase tracking-[0.12em] font-mono text-ink-4">
          Record a correction
        </p>
        <div className="flex flex-wrap items-end gap-2">
          <label className="block">
            <span className="text-micro text-ink-2 font-medium">Final score</span>
            <input
              type="number"
              min="0"
              max="100"
              step="0.5"
              value={score}
              onChange={(e) => setScore(e.target.value)}
              className="mt-1 w-28 rounded-ctrl border border-hair bg-card px-2.5 py-1.5 text-label-sm font-mono tabular-nums text-ink focus:border-acc focus:outline-none focus:ring-2 focus:ring-acc/30"
            />
          </label>
          <span className="text-micro text-ink-4 pb-2">
            computed {scoreText(card.computed_percentage)}
          </span>
        </div>
        <Textarea
          label="Reason (shown on the card)"
          value={remarks}
          onChange={(e) => setRemarks(e.target.value)}
          rows={2}
          maxLength={2000}
          placeholder="e.g. Medical leave on 3 attendance days; internal test marks pending publication."
          className="mt-1 w-full rounded-ctrl border border-hair bg-card px-3 py-2 text-fine text-ink focus:border-acc focus:outline-none focus:ring-2 focus:ring-acc/30"
        />
        <div className="flex items-center gap-2">
          <Button size="sm" onClick={save} disabled={busy}>{busy ? 'Saving…' : 'Save override'}</Button>
          <Button size="sm" variant="ghost" onClick={() => setEditing(false)} disabled={busy}>Cancel</Button>
        </div>
      </div>
    );
  }

  return (
    <Button size="sm" variant="secondary" onClick={() => setEditing(true)}>
      Override this score
    </Button>
  );
}

function StudentCardModal({ card, batch, template, batchId, onClose, onCardChange }) {
  const sheetId = `report-card-${card.student_id}`;
  const coverage = Number(card.weight_coverage_percent) || 0;
  const incomplete = coverage < 100;

  return (
    <Modal
      open
      onClose={onClose}
      size="xl"
      title={card.name}
      subtitle={`Roll ${card.roll_number || card.student_id} · ${batch?.name || 'Cohort'}`}
      footer={(
        <div className="flex items-center justify-between gap-3">
          <p className="text-micro text-ink-4 font-mono">
            Computed {new Date(card.computed_at).toLocaleString('en-IN')}
          </p>
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              onClick={() => printElement(sheetId, { title: `Report card — ${card.name}` })}
            >
              Print card
            </Button>
            <Button size="sm" onClick={onClose}>Close</Button>
          </div>
        </div>
      )}
    >
      <PrintSheet
        id={sheetId}
        title="Report Card"
        subtitle={`${card.name} · Roll ${card.roll_number || card.student_id}`}
        meta={[
          { label: 'Cohort', value: batch?.name || '—' },
          { label: 'Policy', value: template?.name || '—' },
          { label: 'Final', value: scoreText(card.final_percentage) },
          { label: 'Grade', value: card.final_grade || '—' },
        ]}
        footerNote={
          card.is_overridden
            ? `Override recorded by ${card.override?.by_name || 'staff'} against a computed ${scoreText(card.computed_percentage)}.`
            : 'Computed from live attendance, marks, H5P results and cohort participation.'
        }
        contentClassName="space-y-5"
      >
        {/* Headline: the final number, its grade, and the computed score under it. */}
        <div className="flex flex-wrap items-center gap-5">
          <ProgressRing
            value={Number(card.final_percentage) || 0}
            size={104}
            stroke={11}
            tone={gradeTone(template?.grade_bands, card.final_grade)}
            label={card.final_percentage === null ? '—' : `${Math.round(card.final_percentage)}`}
            ariaLabel={`Final score ${scoreText(card.final_percentage)}`}
          />
          <div className="min-w-0">
            <p className="text-micro uppercase tracking-[0.12em] font-mono text-ink-4">Final standing</p>
            <div className="flex items-center gap-2 mt-1">
              <span className="text-h4 font-bold text-ink font-display">
                {scoreText(card.final_percentage)}
              </span>
              {card.final_grade ? (
                <StatusCell label={card.final_grade} toneName={gradeTone(template?.grade_bands, card.final_grade)} />
              ) : null}
              {card.is_overridden ? <Badge variant="accent">Overridden</Badge> : null}
            </div>
            {card.is_overridden ? (
              <p className="text-micro text-ink-3 mt-1">
                Engine computed <span className="font-mono tabular-nums">{scoreText(card.computed_percentage)}</span>
                {card.computed_grade ? ` (${card.computed_grade})` : ''} — both are printed.
              </p>
            ) : (
              <p className="text-micro text-ink-4 mt-1">
                Every component below is live data; nothing here was typed by hand.
              </p>
            )}
          </div>
        </div>

        {template?.grade_bands ? (
          <GradeScale gradeBands={template.grade_bands} value={card.final_percentage} />
        ) : null}

        {incomplete ? (
          <div className="rounded-ctrl bg-inset border border-hair border-l-4 border-l-warn p-3">
            <p className="text-fine text-ink-2">
              <span className="font-semibold">{100 - coverage}%</span> of the policy has no data for this
              student yet ({card.missing_components.map((m) => m.label).join(', ')}). Those components were
              dropped and the remaining weights re-normalised, so this is not a penalty for missing records.
            </p>
          </div>
        ) : null}

        <div>
          <h4 className="text-fine uppercase tracking-[0.12em] text-ink-4 font-mono mb-2">
            How this score was built
          </h4>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5">
            {card.components.map((component) => (
              <ComponentTile key={component.key} component={component} />
            ))}
          </div>
        </div>

        <div className="print:hidden">
          <OverridePanel
            card={card}
            batchId={batchId}
            onSaved={onCardChange}
            onCleared={onCardChange}
          />
        </div>
      </PrintSheet>
    </Modal>
  );
}

export default function ReportCardsPage() {
  const user = useAuthStore((s) => s.user);
  const isPrivileged = user?.role === 'admin' || user?.role === 'sub_admin';

  const [batches, setBatches] = useState([]);
  const [batchId, setBatchId] = useState('');
  const [report, setReport] = useState(null);
  const [loading, setLoading] = useState(false);
  const [openStudent, setOpenStudent] = useState(null);
  const [editorOpen, setEditorOpen] = useState(false);

  useEffect(() => {
    api.get('/batches')
      .then(({ data }) => {
        const list = Array.isArray(data.batches) ? data.batches : (data.data?.batches || []);
        setBatches(list);
      })
      .catch(() => toast.error('Could not load batches'));
  }, []);

  // When the cohort changes, reset the sheet and raise the loader during
  // render (previous-value comparison) rather than in an effect — setState
  // right after render is the cascading render set-state-in-effect flags.
  // Clearing the cohort must clear the sheet, otherwise the previous cohort's
  // marks stay on screen under an empty picker.
  const [prevBatchId, setPrevBatchId] = useState(batchId);
  if (batchId !== prevBatchId) {
    setPrevBatchId(batchId);
    setOpenStudent(null);
    setLoading(Boolean(batchId));
    if (!batchId) setReport(null);
  }

  // Fetch only: every setState lands in a promise callback, so calling this
  // from an effect does not set state synchronously.
  const load = useCallback((targetBatchId) => {
    if (!targetBatchId) return Promise.resolve();
    return api.get(`/report-cards/batch/${targetBatchId}`)
      .then(({ data }) => setReport(data))
      .catch((err) => {
        toast.error(err?.response?.data?.error || 'Could not build the report cards');
        setReport(null);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    if (batchId) load(batchId);
  }, [batchId, load]);

  const replaceCard = useCallback((nextCard) => {
    setReport((prev) => {
      if (!prev) return prev;
      const students = prev.students.map((s) => (
        String(s.student_id) === String(nextCard.student_id) ? nextCard : s
      ));
      const finals = students.map((s) => Number(s.final_percentage)).filter(Number.isFinite);
      const summary = {
        ...(prev.summary || {}),
        total_students: students.length,
        computed_students: students.filter((s) => s.computed_percentage !== null && s.computed_percentage !== undefined).length,
        overridden: students.filter((s) => s.override?.overridden || s.override?.override_score != null).length,
        average_final: finals.length ? Math.round((finals.reduce((a, b) => a + b, 0) / finals.length) * 100) / 100 : null,
        highest_final: finals.length ? Math.max(...finals) : null,
        lowest_final: finals.length ? Math.min(...finals) : null,
      };
      return { ...prev, students, summary };
    });
    setOpenStudent((prev) => (prev && String(prev.student_id) === String(nextCard.student_id) ? nextCard : prev));
  }, []);

  const selectedBatch = batches.find((b) => String(b.id) === String(batchId));
  const definitions = report?.component_definitions || [];
  const summary = report?.summary || {};
  const template = report?.template || null;
  const sourceBadge = SOURCE_BADGE[report?.template_source] || SOURCE_BADGE.builtin;

  const kpiStats = report ? [
    {
      label: 'Students graded',
      value: summary.total_students ?? 0,
      sub: summary.computed_students === summary.total_students
        ? 'All have enough data to score'
        : `${summary.computed_students ?? 0} of ${summary.total_students ?? 0} have a score`,
    },
    {
      label: 'Cohort average',
      value: summary.average_final == null ? '—' : `${summary.average_final}%`,
      tone: 'text-acc',
      sub: summary.highest_final == null
        ? 'No scores yet'
        : `Highest ${summary.highest_final}% · Lowest ${summary.lowest_final}%`,
    },
    {
      label: 'Teacher overrides',
      value: summary.overridden ?? 0,
      sub: summary.overridden ? 'Recorded with the score they replaced' : 'No manual corrections',
    },
    {
      label: 'Grading policy',
      value: template?.name || '—',
      sub: definitions.map((d) => `${d.label} ${template?.weights?.[d.key] ?? 0}%`).join(' · '),
    },
  ] : [];

  // A plain array, never useMemo: this page renders behind conditionals and a
  // hook inserted here would change the hook order between renders (#310).
  const columns = [
    {
      key: 'roll',
      header: 'Roll',
      width: 70,
      render: (s) => (
        <span className="text-fine font-mono tabular-nums text-ink-3">
          {String(s.roll_number || s.student_id).padStart(3, '0')}
        </span>
      ),
    },
    {
      key: 'student',
      header: 'Student',
      render: (s) => (
        <IdentityCell
          name={s.name}
          seed={s.student_id}
          badge={s.is_overridden ? <Badge variant="accent">override</Badge> : null}
        />
      ),
    },
    ...definitions.map((definition) => ({
      key: definition.key,
      header: definition.label,
      width: 118,
      // These columns ARE the report card: tests, assignments, H5P, attendance.
      // Hiding any of them below 2xl meant a teacher on a 1280 laptop saw a
      // final percentage with no idea what went into it. The grid scrolls
      // horizontally on narrow screens instead, and the mobile card layout
      // carries the same components.
      render: (s) => {
        const c = s.components.find((x) => x.key === definition.key) || {};
        return (
          <MetricCell
            value={c.pct ?? null}
            unit="%"
            toneName={toneFor(definition.key)}
            hint={c.available ? `${c.weight}% weight` : (c.note || 'No data')}
          />
        );
      },
    })),
    {
      key: 'coverage',
      header: 'Basis',
      width: 96,
      hideBelow: 'xl',
      render: (s) => (
        <span className={`text-micro font-mono tabular-nums ${s.is_complete ? 'text-ink-4' : 'text-warn-ink'}`}>
          {s.weight_coverage_percent}% covered
        </span>
      ),
    },
    {
      key: 'final',
      header: 'Final',
      width: 116,
      align: 'right',
      render: (s) => (
        <div className="flex items-center justify-end gap-2">
          <MetricCell value={s.final_percentage ?? null} unit="%" toneName="warn" bar />
          {s.final_grade ? (
            <StatusCell label={s.final_grade} toneName={gradeTone(template?.grade_bands, s.final_grade)} />
          ) : <span className="text-fine text-ink-4">—</span>}
        </div>
      ),
    },
    {
      key: 'actions',
      header: '',
      align: 'right',
      width: 84,
      className: 'print:hidden',
      render: (s) => (
        <div className="inline-flex justify-end print:hidden" onClick={(e) => e.stopPropagation()}>
          <Button size="xs" variant="secondary" onClick={() => setOpenStudent(s)}>Card</Button>
        </div>
      ),
    },
  ];

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair print:hidden">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">
              ACADEMIC TRANSCRIPTS
            </p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">
              Report Cards & Mark Sheets
            </h1>
            <p className="text-body-sm text-ink-3 mt-1">
              Weighted across tests, assignments, attendance, H5P and participation — the weighting is yours to set
            </p>
          </div>
          {report && (
            <div className="flex items-center gap-2 print:hidden">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => printElement('report-cards-sheet', { title: 'Mark sheet' })}
              >
                Print cohort sheet
              </Button>
              <Button size="sm" onClick={() => setEditorOpen(true)}>
                Grading policy
              </Button>
            </div>
          )}
        </div>

        <Card className="p-4 sm:p-5 flex flex-wrap items-end gap-3 print:hidden">
          <Select
            label="Cohort"
            className="mt-1.5 w-full rounded-ctrl border border-hair bg-card text-ink px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-acc/30 focus:border-acc"
            value={batchId}
            onChange={(e) => setBatchId(e.target.value)}
            wrapperClassName="min-w-[260px]"
          >
            <option value="">Choose a cohort…</option>
            {batches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </Select>
          {report ? (
            <div className="flex items-center gap-2 pb-1.5">
              <Badge variant={sourceBadge.variant}>{sourceBadge.label}</Badge>
              <span className="text-fine text-ink-2 truncate max-w-[240px]">{template?.name}</span>
              {isPrivileged ? (
                <span className="text-micro text-ink-4">· you may also set the institute default</span>
              ) : null}
            </div>
          ) : null}
        </Card>

        {loading && <SkeletonListPage rows={8} />}

        {!loading && report && report.students.length === 0 && (
          <EmptyState title="No active students" helper="This cohort has no active enrolments to grade." />
        )}

        {!loading && report && report.students.length > 0 && (
          <PrintSheet
            id="report-cards-sheet"
            title="Mark Sheet"
            subtitle={`${selectedBatch?.name || 'Cohort'} · ${template?.name || 'Report card policy'}`}
            meta={[
              { label: 'Cohort', value: selectedBatch?.name || '—' },
              { label: 'Students', value: summary.total_students ?? report.students.length },
              { label: 'Cohort average', value: summary.average_final == null ? '—' : `${summary.average_final}%` },
              {
                label: 'Weights',
                value: definitions.map((d) => `${d.label} ${template?.weights?.[d.key] ?? 0}%`).join(' / '),
              },
            ]}
            footerNote="A component with no data is dropped and the remaining weights re-normalise, so a missing record never prints a false zero."
            contentClassName="space-y-6"
          >
            {/* A4 is ~703px wide, so the grid's `lg:block` table would be hidden
                and its `lg:hidden` card fallback is not printable. Keep the real
                mark-sheet table inside the printed document. */}
            <style>{`
              @media print {
                .print-sheet .lg\\:block { display: block !important; }
                .print-sheet .lg\\:hidden { display: none !important; }
              }
            `}</style>

            <StatBand stats={kpiStats} items={kpiStats} />

            {/* The policy, drawn rather than described. */}
            <div className="rounded-ctrl border border-hair bg-inset p-3">
              <div className="flex items-center gap-2 mb-2">
                <h4 className="text-fine uppercase tracking-[0.12em] text-ink-4 font-mono">
                  Grading policy in force
                </h4>
                <Badge variant={sourceBadge.variant}>{sourceBadge.label}</Badge>
              </div>
              <div className="flex h-2.5 w-full rounded-full overflow-hidden bg-tiledeep" role="img"
                aria-label={definitions.map((d) => `${d.label} ${template?.weights?.[d.key] ?? 0} percent`).join(', ')}>
                {definitions.map((d) => {
                  const weight = Number(template?.weights?.[d.key]) || 0;
                  if (weight === 0) return null;
                  return (
                    <div
                      key={`policy-${d.key}`}
                      className={`h-full ${barClass(toneFor(d.key))}`}
                      style={{ width: `${weight}%` }}
                      title={`${d.label} ${weight}%`}
                    />
                  );
                })}
              </div>
              <div className="flex flex-wrap gap-x-4 gap-y-1.5 mt-2">
                {definitions.map((d) => (
                  <span key={`legend-${d.key}`} className="flex items-center gap-1.5 text-micro text-ink-3">
                    <span className={`w-2 h-2 rounded-full ${dotClass(toneFor(d.key))}`} aria-hidden="true" />
                    {d.label}
                    <span className="font-mono tabular-nums text-ink-4">{template?.weights?.[d.key] ?? 0}%</span>
                  </span>
                ))}
              </div>
            </div>

            <DataGrid
              ariaLabel="Cohort mark sheet"
              columns={columns}
              rows={report.students}
              rowKey="student_id"
              density="compact"
              onRowClick={setOpenStudent}
              mobilePrimary={(s) => (
                <div className="flex items-center justify-between gap-3">
                  <IdentityCell
                    name={s.name}
                    secondary={`Roll ${s.roll_number || s.student_id}`}
                    seed={s.student_id}
                  />
                  {s.final_grade ? (
                    <StatusCell label={s.final_grade} toneName={gradeTone(template?.grade_bands, s.final_grade)} />
                  ) : null}
                </div>
              )}
              mobileMeta={(s) => (
                <div className="grid grid-cols-2 gap-2">
                  {definitions.slice(0, 4).map((d) => {
                    const c = s.components.find((x) => x.key === d.key) || {};
                    return (
                      <MetricCell
                        key={`m-${d.key}`}
                        value={c.pct ?? null}
                        unit="%"
                        toneName={toneFor(d.key)}
                        hint={d.label}
                      />
                    );
                  })}
                </div>
              )}
              empty={<EmptyState title="No active students" helper="This cohort has no active enrolments to grade." />}
            />

            <p className="text-micro text-ink-4">
              Computed {new Date(report.generated_at).toLocaleString('en-IN')}. Overrides are recorded
              separately — a card keeps showing the score the engine computed beside any correction, with who
              made it and when.
            </p>
          </PrintSheet>
        )}

        {!loading && openStudent && (
          <StudentCardModal
            card={openStudent}
            batch={report?.batch}
            template={template}
            batchId={batchId}
            onCardChange={replaceCard}
            onClose={() => setOpenStudent(null)}
          />
        )}

        <ReportCardTemplateEditor
          open={editorOpen}
          onClose={() => setEditorOpen(false)}
          batchId={batchId || null}
          batchName={selectedBatch?.name}
          canEditTenantDefault={isPrivileged}
          onSaved={() => load(batchId)}
        />

        {!report && !loading && (
          <EmptyState
            title="Pick a cohort"
            helper="Mark sheets are computed on demand from live attendance, published marks, H5P results and cohort participation."
          />
        )}
      </div>
    </DashboardLayout>
  );
}
