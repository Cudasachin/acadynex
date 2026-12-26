import { useState, useEffect, useMemo } from 'react';
import Modal from './Modal';
import Button from './Button';
import Badge from './Badge';
import api from '../services/api';
import toast from 'react-hot-toast';
import { barClass, dotClass, toneFor } from '../utils/reportCardTones';

/**
 * ReportCardTemplateEditor — the grading policy itself.
 *
 * A report card is a policy document, so the editor states plainly WHICH layer
 * it is editing (cohort, tenant default, or the built-in fallback) and what
 * will happen when it is removed. Weights are only savable when they total
 * exactly 100, matching the server's own validation, so a corrupt mark sheet
 * cannot be authored through this UI.
 */

const PRESETS = [
  { name: 'Balanced', weights: { tests: 40, assignments: 20, attendance: 20, h5p: 10, participation: 10 } },
  { name: 'Test-heavy', weights: { tests: 60, assignments: 20, attendance: 10, h5p: 5, participation: 5 } },
  { name: 'Attendance-first', weights: { tests: 30, assignments: 20, attendance: 30, h5p: 10, participation: 10 } },
  { name: 'Board pattern', weights: { tests: 50, assignments: 25, attendance: 15, h5p: 5, participation: 5 } },
];

const SOURCE_COPY = {
  cohort: { label: 'This cohort', tone: 'success', helper: 'You are editing this cohort\'s own template.' },
  tenant: { label: 'Institute default', tone: 'info', helper: 'This cohort inherits the institute default. Saving here creates a cohort template without touching the default.' },
  builtin: { label: 'Built-in fallback', tone: 'warning', helper: 'No template has been saved yet. Saving creates one from the built-in defaults.' },
};

function totalOf(weights, keys) {
  return keys.reduce((sum, key) => sum + (Number(weights[key]) || 0), 0);
}

export default function ReportCardTemplateEditor({
  open,
  onClose,
  batchId,
  batchName,
  canEditTenantDefault = false,
  onSaved,
}) {
  const [components, setComponents] = useState([]);
  const [name, setName] = useState('');
  const [weights, setWeights] = useState({});
  const [bands, setBands] = useState([]);
  const [source, setSource] = useState('builtin');
  const [hasCohortTemplate, setHasCohortTemplate] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const keys = useMemo(() => components.map((c) => c.key), [components]);
  const total = useMemo(() => totalOf(weights, keys), [weights, keys]);
  const isValid = total === 100 && name.trim().length > 0 && bands.length > 0
    && bands.every((b) => String(b.grade).trim().length > 0 && Number.isFinite(Number(b.min_percent)));

  // Raise the loading flag when the sheet opens, during render via the
  // previous-value comparison — the old `setLoading(true)` at the top of the
  // effect was a synchronous setState right after render, which is what
  // set-state-in-effect flags. The fetch itself lands in callbacks below.
  const [prevOpen, setPrevOpen] = useState(open);
  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) setLoading(true);
  }

  useEffect(() => {
    if (!open) return undefined;
    let cancelled = false;
    const query = batchId ? `?batch_id=${encodeURIComponent(batchId)}` : '';
    api.get(`/report-cards/templates${query}`)
      .then(({ data }) => {
        if (cancelled) return;
        const template = data.template || {};
        setName(template.name || '');
        setWeights({ ...(template.weights || {}) });
        setBands((template.grade_bands || []).map((b) => ({ ...b })));
        setSource(data.template_source || 'builtin');
        setHasCohortTemplate(Boolean(data.cohort_template));
        setComponents(data.component_definitions || []);
      })
      .catch((err) => {
        if (cancelled) return;
        toast.error(err?.response?.data?.error || 'Could not load the grading policy');
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
    // batchId changes only when the sheet is reopened for another cohort.
  }, [open, batchId]);

  const setWeight = (key, value) => {
    setWeights((prev) => ({ ...prev, [key]: value }));
  };

  const applyPreset = (preset) => {
    setWeights({ ...preset.weights });
  };

  const setBand = (index, patch) => {
    setBands((prev) => prev.map((b, i) => (i === index ? { ...b, ...patch } : b)));
  };

  const addBand = () => {
    setBands((prev) => {
      const used = prev.map((b) => Number(b.min_percent));
      const next = [90, 80, 70, 60, 50, 40, 30, 20, 10, 0].find((v) => !used.includes(v)) ?? 0;
      return [...prev, { _key: `b-${Date.now()}-${prev.length}`, grade: '', min_percent: next }];
    });
  };

  const removeBand = (index) => {
    setBands((prev) => prev.filter((_, i) => i !== index));
  };

  const save = async () => {
    setSaving(true);
    try {
      const { data } = await api.put('/report-cards/templates', {
        batch_id: batchId || null,
        name: name.trim(),
        weights,
        grade_bands: bands.map(({ grade, min_percent }) => ({ grade, min_percent })),
      });
      toast.success(data.message || 'Grading policy saved');
      onSaved?.(data);
      onClose();
    } catch (err) {
      const details = err?.response?.data?.details;
      toast.error(Array.isArray(details) && details.length ? details[0] : (err?.response?.data?.error || 'Could not save the policy'));
    } finally {
      setSaving(false);
    }
  };

  const removeCohortTemplate = async () => {
    setSaving(true);
    try {
      const { data } = await api.delete(
        `/report-cards/templates${batchId ? `?batch_id=${encodeURIComponent(batchId)}` : ''}`
      );
      toast.success(data.message || 'Template removed');
      onSaved?.(data);
      onClose();
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not remove the template');
    } finally {
      setSaving(false);
    }
  };

  const sourceInfo = SOURCE_COPY[source] || SOURCE_COPY.builtin;
  const scopedBatchId = batchId || null;
  // The server refuses a tenant-default write from a teacher; saying so here
  // beats letting them compose a policy they cannot save.
  const mayWrite = scopedBatchId ? true : canEditTenantDefault;

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      title="Grading policy"
      subtitle={batchName ? `${batchName} — what counts towards a mark sheet` : 'Institute-wide default — what counts towards every mark sheet'}
      footer={(
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-micro text-ink-4">
            {!mayWrite
              ? 'Only an administrator may set the institute-wide default. Pick a cohort to save a cohort policy.'
              : total === 100
                ? 'Weights total 100%.'
                : `Weights must total 100% — currently ${total}%.`}
          </div>
          <div className="flex items-center gap-2">
            {hasCohortTemplate && batchId ? (
              <Button size="sm" variant="ghost" onClick={removeCohortTemplate} disabled={saving}>
                Revert to institute default
              </Button>
            ) : null}
            <Button size="sm" variant="secondary" onClick={onClose} disabled={saving}>
              Cancel
            </Button>
            <Button size="sm" onClick={save} disabled={saving || loading || !isValid || !mayWrite}>
              {saving ? 'Saving…' : 'Save policy'}
            </Button>
          </div>
        </div>
      )}
    >
      <div className="space-y-6">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={sourceInfo.tone}>{sourceInfo.label}</Badge>
          <p className="text-fine text-ink-3">{sourceInfo.helper}</p>
        </div>

        {loading ? (
          <p className="text-label-sm text-ink-4 py-8 text-center">Loading the policy…</p>
        ) : (
          <>
            <label className="block">
              <span className="text-fine font-semibold text-ink-2">Template name</span>
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                maxLength={120}
                className="mt-1.5 w-full rounded-ctrl border border-hair bg-card px-3 py-2 text-sm text-ink focus:border-acc focus:outline-none focus:ring-2 focus:ring-acc/30"
                placeholder="e.g. JEE Mock Series — Term 2"
              />
            </label>

            <section>
              <div className="flex items-center justify-between gap-3 mb-2">
                <h4 className="text-fine uppercase tracking-[0.12em] text-ink-4 font-mono">
                  Component weights
                </h4>
                <span className={`text-fine font-mono tabular-nums ${total === 100 ? 'text-ok-ink' : 'text-warn-ink'}`}>
                  {total}%
                </span>
              </div>

              <div className="flex flex-wrap gap-1.5 mb-3">
                {PRESETS.map((preset) => (
                  <button
                    key={preset.name}
                    type="button"
                    onClick={() => applyPreset(preset)}
                    className="px-2.5 py-1 rounded-full border border-hair bg-inset text-micro text-ink-2 hover:border-acc hover:text-ink transition-colors"
                  >
                    {preset.name}
                  </button>
                ))}
              </div>

              <div className="grid gap-2">
                {components.map((component) => {
                  const t = toneFor(component.key);
                  const value = Number(weights[component.key]) || 0;
                  return (
                    <div key={component.key} className="rounded-ctrl border border-hair bg-inset p-3">
                      <div className="flex items-center gap-3">
                        <span className={`w-2 h-2 rounded-full shrink-0 ${dotClass(t)}`} aria-hidden="true" />
                        <div className="min-w-0 flex-1">
                          <p className="text-label-sm font-semibold text-ink truncate">{component.label}</p>
                          <p className="text-micro text-ink-4 truncate">{component.formula}</p>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                          <input
                            type="range"
                            min="0"
                            max="100"
                            step="5"
                            value={value}
                            onChange={(e) => setWeight(component.key, Number(e.target.value))}
                            className="w-24 sm:w-32 accent-acc"
                            aria-label={`${component.label} weight`}
                          />
                          <input
                            type="number"
                            min="0"
                            max="100"
                            step="5"
                            value={weights[component.key] ?? 0}
                            onChange={(e) => setWeight(component.key, e.target.value)}
                            className="w-16 rounded-ctrl border border-hair bg-card px-2 py-1 text-right text-label-sm font-mono tabular-nums text-ink focus:border-acc focus:outline-none"
                            aria-label={`${component.label} weight percent`}
                          />
                          <span className="text-fine text-ink-4">%</span>
                        </div>
                      </div>
                      <div className="mt-2 h-1.5 w-full rounded-full bg-tiledeep overflow-hidden" aria-hidden="true">
                        <div
                          className={`h-full rounded-full ${barClass(t)}`}
                          style={{ width: `${Math.min(100, value)}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            <section>
              <div className="flex items-center justify-between gap-3 mb-2">
                <h4 className="text-fine uppercase tracking-[0.12em] text-ink-4 font-mono">
                  Grade bands
                </h4>
                <Button size="xs" variant="secondary" onClick={addBand} disabled={bands.length >= 20}>
                  Add band
                </Button>
              </div>
              <p className="text-micro text-ink-4 mb-2">
                The lowest band must start at 0 so every score, including a zero, prints a grade.
              </p>
              <div className="grid grid-cols-[1fr_auto_1fr_auto] gap-2 items-center">
                {bands.map((band, index) => (
                  <div key={band._key || `band-${index}`} className="contents">
                    <input
                      value={band.grade}
                      onChange={(e) => setBand(index, { grade: e.target.value.toUpperCase().slice(0, 3) })}
                      className="rounded-ctrl border border-hair bg-card px-2.5 py-1.5 text-label-sm font-mono text-ink focus:border-acc focus:outline-none"
                      aria-label={`Grade letter ${index + 1}`}
                    />
                    <span className="text-micro text-ink-4">at or above</span>
                    <div className="flex items-center gap-1.5">
                      <input
                        type="number"
                        min="0"
                        max="100"
                        value={band.min_percent}
                        onChange={(e) => setBand(index, { min_percent: e.target.value })}
                        className="w-20 rounded-ctrl border border-hair bg-card px-2 py-1.5 text-right text-label-sm font-mono tabular-nums text-ink focus:border-acc focus:outline-none"
                        aria-label={`Minimum percent for ${band.grade || 'band'}`}
                      />
                      <span className="text-fine text-ink-4">%</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => removeBand(index)}
                      disabled={bands.length <= 1}
                      title="Remove this band"
                      className="h-8 w-8 rounded-full border border-hair text-ink-4 hover:text-bad hover:border-bad/40 transition-colors disabled:opacity-40"
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
              <div className="flex flex-wrap gap-1.5 mt-3">
                {[...bands]
                  .sort((a, b) => Number(b.min_percent) - Number(a.min_percent))
                  .map((band, idx) => (
                    <span
                      key={`chip-${band._key || idx}-${band.grade}`}
                      className="px-2 py-1 rounded-full border border-hair bg-inset text-micro font-mono text-ink-2"
                    >
                      {band.grade || '?'} ≥ {band.min_percent}%
                    </span>
                  ))}
              </div>
            </section>

            <p className="text-micro text-ink-4 border-t border-hair pt-3">
              Changing the policy re-labels every cohort mark sheet the moment it is opened again — it
              never rewrites a printed card, and a teacher's manual override keeps its own recorded basis.
              {scopedBatchId ? null : ' You are editing the institute-wide default.'}
            </p>
          </>
        )}
      </div>
    </Modal>
  );
}
