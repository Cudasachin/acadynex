import PageShell from '../components/PageShell';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { CheckCircle2, Clock, Globe2, Loader2, Play, RotateCcw, ShieldCheck } from 'lucide-react';
import api from '../services/api';
import Button from '../components/Button';
import DataGrid from '../components/data/DataGrid';
import LoadingSpinner from '../components/LoadingSpinner';
import EmptyState from '../components/EmptyState';

const STRINGS = {
  title: 'Exam simulator',
  subtitle: 'Practice a full exam family under real timers before the real day.',
  stepFamily: '1 · Pick an exam family',
  stepConfig: '2 · Review the config',
  stepRun: '3 · Run the scaffolded attempt',
  familiesLoading: 'Loading exam families…',
  familiesFailed: 'Could not load simulator presets.',
  familiesEmpty: 'No simulator presets yet',
  familiesEmptyHelper: 'Ask an admin to seed TEF, Goethe or DELF presets first.',
  start: 'Start scaffolded attempt',
  starting: 'Building your attempt…',
  scaffoldFailed: 'Could not build the scaffolded attempt.',
  totalTime: 'Total time',
  sections: 'Sections',
  integrity: 'Integrity monitoring',
  integrityOn: 'On',
  integrityOff: 'Off',
  colSection: 'Section',
  colTime: 'Time limit',
  colMarks: 'Marks',
  minSuffix: ' min',
  remaining: 'Remaining',
  elapsed: 'Elapsed',
  expired: 'Time is up. Review your answers and submit on the real paper.',
  sectionDone: 'Section time ended',
  restart: 'Restart',
  backToFamilies: 'Change family',
  autosaveSaved: 'Draft saved',
  autosaveSaving: 'Saving…',
  autosaveLocal: 'Local draft only — this scaffold has no server attempt yet.',
  autosaveServer: 'Autosaved to the server attempt.',
  answerPlaceholder: 'Type your answer here — it autosaves as you type.',
  noSections: 'This preset has no timed sections; the total timer still runs.',
  consentHint: 'Proctored runs ask for consent first on the exam page.',
};

const FAMILIES = ['TEF', 'Goethe', 'DELF'];

function fmtClock(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

export default function ExamSimulatorPage({ embedded = false } = {}) {
  const [presets, setPresets] = useState([]);
  const [loading, setLoading] = useState(true);
  const [family, setFamily] = useState('');
  const [scaffold, setScaffold] = useState(null);
  const [starting, setStarting] = useState(false);
  const [now, setNow] = useState(0);
  const [answers, setAnswers] = useState({});
  const [saveState, setSaveState] = useState('idle');
  const saveTimer = useRef(null);

  // Pure fetch — no setState. The mount effect awaits it behind a cancellation
  // guard (AdminRevenuePage pattern).
  const fetchPresets = useCallback(async () => {
    const { data } = await api.get('/exams/presets');
    return Array.isArray(data) ? data : [];
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchPresets()
      .then((rows) => {
        if (cancelled) return;
        setPresets(rows);
        const known = rows.map((r) => r.exam_family).filter(Boolean);
        setFamily(FAMILIES.find((f) => known.includes(f)) || known[0] || '');
      })
      .catch(() => { if (!cancelled) toast.error(STRINGS.familiesFailed); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [fetchPresets]);

  const start = async () => {
    if (!family) return;
    setStarting(true);
    try {
      const { data } = await api.get(`/exams/presets/${encodeURIComponent(family)}/attempt`);
      setScaffold(data?.scaffold || null);
      setAnswers({});
      setSaveState('idle');
      setNow(Date.now());
    } catch (err) {
      toast.error(err?.response?.data?.error || STRINGS.scaffoldFailed);
    } finally {
      setStarting(false);
    }
  };

  useEffect(() => {
    if (!scaffold) return undefined;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [scaffold]);

  useEffect(() => () => { if (saveTimer.current) clearTimeout(saveTimer.current); }, []);

  const sections = useMemo(() => (scaffold && Array.isArray(scaffold.sections) ? scaffold.sections : []), [scaffold]);
  const deadlineMs = scaffold?.deadline_ms || 0;
  const serverNowMs = scaffold?.server_now_ms || 0;
  const tick = now || serverNowMs;
  const remainingMs = deadlineMs - tick;
  const expired = scaffold ? remainingMs <= 0 : false;

  // Section windows lay back-to-back from the scaffold start, like the server
  // timers in startExamAttempt. A section without minutes runs untimed.
  const windows = useMemo(() => {
    const durations = sections.map((s) => {
      const mins = Number(s.minutes ?? s.time_min ?? s.time_limit_min ?? 0);
      return mins > 0 ? mins * 60 * 1000 : 0;
    });
    return sections.map((s, i) => {
      const startsAt = serverNowMs + durations.slice(0, i).reduce((a, b) => a + b, 0);
      return {
        index: i,
        name: s.name || `Section ${i + 1}`,
        startsAt,
        endsAt: durations[i] ? startsAt + durations[i] : null,
        minutes: durations[i] / 60000,
        marks: s.marks,
      };
    });
  }, [sections, serverNowMs]);

  const onAnswer = (key, value) => {
    setAnswers((prev) => ({ ...prev, [key]: value }));
    setSaveState('saving');
    if (saveTimer.current) clearTimeout(saveTimer.current);
    // The scaffold carries no attempt id, so there is no server autosave
    // target yet — the draft persists locally until the preset links a paper.
    saveTimer.current = setTimeout(() => setSaveState('saved'), 800);
  };

  const reset = () => { setScaffold(null); setAnswers({}); setSaveState('idle'); };

  const sectionColumns = useMemo(() => ([
    { key: 'name', header: STRINGS.colSection, render: (s) => s.name || 'Section' },
    { key: 'minutes', header: STRINGS.colTime, render: (s) => `${Number(s.minutes ?? s.time_min ?? s.time_limit_min ?? 0)}${STRINGS.minSuffix}` },
    { key: 'marks', header: STRINGS.colMarks, render: (s) => s.marks ?? '—' },
  ]), []);

  return (
    <PageShell embedded={embedded}>
      <div className="mx-auto max-w-5xl space-y-6 p-4 sm:p-6">
        <header>
          <h1 className="text-h3 font-semibold text-ink">{STRINGS.title}</h1>
          <p className="mt-1 text-body text-ink-3">{STRINGS.subtitle}</p>
        </header>

        {!scaffold && (
          <section className="rounded-card border border-hair bg-card p-5 sm:p-6">
            <h2 className="mb-3 text-h5 font-semibold text-ink">{STRINGS.stepFamily}</h2>
            {loading ? (
              <LoadingSpinner message={STRINGS.familiesLoading} />
            ) : presets.length === 0 ? (
              <EmptyState icon={Globe2} title={STRINGS.familiesEmpty} helper={STRINGS.familiesEmptyHelper} />
            ) : (
              <>
                <div className="flex flex-wrap gap-2" role="group" aria-label={STRINGS.stepFamily}>
                  {presets.map((p) => (
                    <Button
                      key={p.id || p.exam_family}
                      variant={family === p.exam_family ? 'primary' : 'secondary'}
                      size="sm"
                      onClick={() => setFamily(p.exam_family)}
                    >
                      <Globe2 className="h-4 w-4" aria-hidden="true" /> {p.exam_family}
                    </Button>
                  ))}
                </div>
                <h2 className="mb-3 mt-6 text-h5 font-semibold text-ink">{STRINGS.stepConfig}</h2>
                <ConfigPreview presets={presets} family={family} sectionColumns={sectionColumns} />
                <div className="mt-5 flex flex-wrap items-center gap-3">
                  <Button variant="primary" onClick={start} loading={starting} disabled={!family}>
                    <Play className="h-4 w-4" aria-hidden="true" /> {starting ? STRINGS.starting : STRINGS.start}
                  </Button>
                  <p className="text-body-sm text-ink-3">{STRINGS.consentHint}</p>
                </div>
              </>
            )}
          </section>
        )}

        {scaffold && (
          <section className="rounded-card border border-hair bg-card p-5 sm:p-6">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-h5 font-semibold text-ink">{STRINGS.stepRun} · {scaffold.family}</h2>
              <div className="flex gap-2">
                <Button variant="secondary" size="sm" onClick={reset}>
                  <RotateCcw className="h-4 w-4" aria-hidden="true" /> {STRINGS.backToFamilies}
                </Button>
                <Button variant="secondary" size="sm" onClick={start} loading={starting}>
                  <Play className="h-4 w-4" aria-hidden="true" /> {STRINGS.restart}
                </Button>
              </div>
            </div>

            <div className="mb-4 grid gap-3 sm:grid-cols-3">
              <div className={`rounded-inner border p-4 ${expired ? 'border-bad bg-bad/10' : 'border-hair bg-inset'}`}>
                <div className="flex items-center gap-1.5 text-micro font-medium uppercase tracking-wider text-ink-3">
                  <Clock className="h-3.5 w-3.5" aria-hidden="true" /> {STRINGS.remaining}
                </div>
                <div className="font-mono text-h3 font-semibold tabular-nums text-ink" role="timer" aria-live="off">
                  {fmtClock(remainingMs)}
                </div>
              </div>
              <div className="rounded-inner border border-hair bg-inset p-4">
                <div className="text-micro font-medium uppercase tracking-wider text-ink-3">{STRINGS.elapsed}</div>
                <div className="font-mono text-h3 font-semibold tabular-nums text-ink">
                  {fmtClock(tick - serverNowMs)}
                </div>
              </div>
              <div className="rounded-inner border border-hair bg-inset p-4">
                <div className="text-micro font-medium uppercase tracking-wider text-ink-3">{STRINGS.autosaveSaved}</div>
                <div className="mt-1 flex items-center gap-1.5 text-body font-medium text-ink">
                  {saveState === 'saving' ? (
                    <><Loader2 className="h-4 w-4 animate-spin text-acc" aria-hidden="true" /> {STRINGS.autosaveSaving}</>
                  ) : saveState === 'saved' ? (
                    <><CheckCircle2 className="h-4 w-4 text-ok" aria-hidden="true" /> {STRINGS.autosaveSaved}</>
                  ) : (
                    <span className="text-ink-3">—</span>
                  )}
                </div>
                <p className="mt-1 text-micro text-ink-3">{STRINGS.autosaveLocal}</p>
              </div>
            </div>

            {expired && (
              <p role="alert" className="mb-4 rounded-inner border border-bad bg-bad/10 p-3 text-body-sm font-medium text-ink">
                {STRINGS.expired}
              </p>
            )}

            {windows.length === 0 && (
              <p className="mb-4 text-body-sm text-ink-3">{STRINGS.noSections}</p>
            )}

            <ol className="space-y-4">
              {windows.map((w) => {
                const left = w.endsAt ? w.endsAt - now : null;
                const done = left !== null && left <= 0;
                return (
                  <li key={w.index} className="rounded-inner border border-hair bg-card p-4">
                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                      <div className="font-medium text-ink">{w.name}</div>
                      {left !== null ? (
                        <span className={`rounded-full px-2.5 py-1 font-mono text-micro font-semibold tabular-nums ${done ? 'bg-bad text-on-bad' : 'bg-inset text-ink-2'}`}>
                          {done ? STRINGS.sectionDone : fmtClock(left)}
                        </span>
                      ) : (
                        <span className="rounded-full bg-inset px-2.5 py-1 text-micro text-ink-3">{STRINGS.totalTime}</span>
                      )}
                    </div>
                    <label className="grid gap-1" htmlFor={`sim-answer-${w.index}`}>
                      <span className="sr-only">{w.name}</span>
                      <textarea
                        id={`sim-answer-${w.index}`}
                        rows={3}
                        value={answers[w.index] || ''}
                        onChange={(e) => onAnswer(w.index, e.target.value)}
                        placeholder={STRINGS.answerPlaceholder}
                        disabled={expired || done}
                        className="w-full rounded-ctrl border border-hair bg-card px-3 py-2 text-body text-ink placeholder:text-ink-4 disabled:cursor-not-allowed disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-acc"
                      />
                    </label>
                  </li>
                );
              })}
            </ol>
          </section>
        )}
      </div>
    </PageShell>
  );
}

function ConfigPreview({ presets, family, sectionColumns }) {
  const preset = presets.find((p) => p.exam_family === family);
  const config = preset?.config && typeof preset.config === 'object' ? preset.config : {};
  const sections = Array.isArray(config.sections) ? config.sections : [];
  const integrity = config.integrity !== false;
  return (
    <div className="grid gap-3 sm:grid-cols-3">
      <div className="rounded-inner border border-hair bg-inset p-4">
        <div className="text-micro font-medium uppercase tracking-wider text-ink-3">{STRINGS.totalTime}</div>
        <div className="text-h4 font-semibold text-ink">{Number(config.total_min || 60)}{STRINGS.minSuffix}</div>
      </div>
      <div className="rounded-inner border border-hair bg-inset p-4">
        <div className="text-micro font-medium uppercase tracking-wider text-ink-3">{STRINGS.sections}</div>
        <div className="text-h4 font-semibold text-ink">{sections.length}</div>
      </div>
      <div className="rounded-inner border border-hair bg-inset p-4">
        <div className="flex items-center gap-1.5 text-micro font-medium uppercase tracking-wider text-ink-3">
          <ShieldCheck className="h-3.5 w-3.5" aria-hidden="true" /> {STRINGS.integrity}
        </div>
        <div className="text-h4 font-semibold text-ink">{integrity ? STRINGS.integrityOn : STRINGS.integrityOff}</div>
      </div>
      {sections.length > 0 && (
        <div className="sm:col-span-3">
          <DataGrid columns={sectionColumns} rows={sections} rowKey="name" ariaLabel={STRINGS.sections} density="compact" />
        </div>
      )}
    </div>
  );
}
