import { useState } from 'react';
import toast from 'react-hot-toast';
import { FlaskConical, Plus, Trash2 } from 'lucide-react';
import api from '../services/api';
import Button from './Button';
import Input from './Input';
import Select from './ui/Select';
import Badge from './Badge';

/**
 * WorkflowBuilder — comms automation workflow form (flag: comms.automation).
 * Trigger select + trigger-condition rows + action rows (channel / to /
 * template / delay / per-action condition). Plain add/remove rows; no
 * drag-drop library. Backend: /api/workflows CRUD + POST /:id/test { event }
 * -> { fires, enqueued, event }.
 */

const STRINGS = {
  titleNew: 'New workflow',
  titleEdit: 'Edit workflow',
  name: 'Workflow name',
  namePlaceholder: 'e.g. Fee overdue nudge',
  trigger: 'Trigger',
  triggerHint: 'The event that fires this workflow.',
  active: 'Active',
  conditions: 'Trigger conditions',
  conditionsHint: 'All must match the event (field = value). Leave empty to fire on any event of this type.',
  field: 'Field',
  value: 'Value',
  addCondition: 'Add condition',
  actions: 'Actions',
  actionsHint: 'Each action enqueues one message when the workflow fires.',
  channel: 'Channel',
  to: 'To',
  toPlaceholder: 'phone / email / {{phone}}',
  template: 'Template',
  templatePlaceholder: 'template name',
  delay: 'Delay (min)',
  ifField: 'Only if',
  ifValue: 'equals',
  addAction: 'Add action',
  save: 'Save workflow',
  cancel: 'Cancel',
  testFire: 'Test-fire',
  testHint: 'Saved workflows only. Evaluates the trigger against a sample event.',
  testFired: 'Trigger matched — messages enqueued.',
  testNoFire: 'Trigger did not match the sample event.',
  saved: 'Workflow saved',
  needName: 'Give the workflow a name',
  needAction: 'Add at least one action with a channel and recipient',
  remove: 'Remove',
};

const TRIGGER_TYPES = [
  'student_enrolled',
  'fee_due',
  'fee_overdue',
  'attendance_low',
  'exam_scheduled',
  'lead_captured',
];

const CHANNELS = ['email', 'sms', 'whatsapp', 'push'];

function condObjectToArray(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return [];
  return Object.entries(obj).map(([key, value]) => ({ key, value: String(value ?? '') }));
}

function condArrayToObject(rows) {
  const out = {};
  for (const r of rows) {
    if (r.key.trim()) out[r.key.trim()] = r.value;
  }
  return out;
}

const blankAction = () => ({
  channel: 'email',
  to: '',
  template: '',
  delay_minutes: 0,
  condition_key: '',
  condition_value: '',
});

function normalizeActions(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((a) => ({ ...blankAction(), ...a, delay_minutes: Number(a.delay_minutes) || 0 }));
}

export default function WorkflowBuilder({ initial = null, onSaved, onCancel }) {
  const [name, setName] = useState(initial?.name || '');
  const [triggerType, setTriggerType] = useState(initial?.trigger_type || 'fee_due');
  const [active, setActive] = useState(initial?.active !== false);
  const [conditions, setConditions] = useState(() => condObjectToArray(initial?.trigger_conditions));
  const [actions, setActions] = useState(() => normalizeActions(initial?.actions));
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState(null);

  const setCondition = (i, patch) =>
    setConditions((rows) => rows.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
  const removeCondition = (i) => setConditions((rows) => rows.filter((_, idx) => idx !== i));

  const setAction = (i, patch) =>
    setActions((rows) => rows.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
  const removeAction = (i) => setActions((rows) => rows.filter((_, idx) => idx !== i));

  const save = async () => {
    if (!name.trim()) { toast.error(STRINGS.needName); return; }
    if (!actions.some((a) => a.channel && a.to.trim())) { toast.error(STRINGS.needAction); return; }
    setSaving(true);
    try {
      const payload = {
        name: name.trim(),
        trigger_type: triggerType,
        trigger_conditions: condArrayToObject(conditions),
        actions: actions
          .filter((a) => a.channel && a.to.trim())
          .map((a) => ({
            channel: a.channel,
            to: a.to.trim(),
            template: a.template.trim(),
            delay_minutes: Number(a.delay_minutes) || 0,
            ...(a.condition_key.trim()
              ? { condition: { key: a.condition_key.trim(), value: a.condition_value } }
              : {}),
          })),
        active,
      };
      const res = initial?.id
        ? await api.put(`/workflows/${initial.id}`, payload)
        : await api.post('/workflows', payload);
      toast.success(STRINGS.saved);
      onSaved?.(res.data?.workflow);
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not save the workflow');
    } finally {
      setSaving(false);
    }
  };

  const testFire = async () => {
    if (!initial?.id) return;
    setTesting(true);
    setTestResult(null);
    try {
      const event = { type: triggerType, ...condArrayToObject(conditions) };
      const res = await api.post(`/workflows/${initial.id}/test`, { event });
      setTestResult(res.data);
      toast[res.data?.fires ? 'success' : 'error'](
        res.data?.fires ? STRINGS.testFired : STRINGS.testNoFire
      );
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Test-fire failed');
    } finally {
      setTesting(false);
    }
  };

  return (
    <div className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-2">
        <Input label={STRINGS.name} value={name} onChange={(e) => setName(e.target.value)} placeholder={STRINGS.namePlaceholder} required />
        <Select label={STRINGS.trigger} hint={STRINGS.triggerHint} value={triggerType} onChange={(e) => setTriggerType(e.target.value)}>
          {TRIGGER_TYPES.map((t) => (
            <option key={t} value={t}>{t}</option>
          ))}
        </Select>
      </div>

      <label className="inline-flex cursor-pointer items-center gap-2 text-label-sm text-ink-2">
        <input
          type="checkbox"
          checked={active}
          onChange={(e) => setActive(e.target.checked)}
          className="h-4 w-4 rounded border-hairS text-acc focus:ring-acc/30"
        />
        {STRINGS.active}
      </label>

      <section aria-label={STRINGS.conditions}>
        <h3 className="text-label font-semibold text-ink">{STRINGS.conditions}</h3>
        <p className="mt-0.5 text-micro text-ink-4">{STRINGS.conditionsHint}</p>
        <div className="mt-2 space-y-2">
          {conditions.map((c, i) => (
            <div key={i} className="flex items-center gap-2">
              <input
                value={c.key}
                onChange={(e) => setCondition(i, { key: e.target.value })}
                placeholder={STRINGS.field}
                aria-label={`${STRINGS.field} ${i + 1}`}
                className="h-9 min-w-0 flex-1 rounded-ctrl border border-hair bg-card px-3 text-label-sm text-ink placeholder:text-ink-4 focus:border-acc/40 focus:outline-none focus:ring-2 focus:ring-acc/15"
              />
              <span className="text-micro text-ink-4">=</span>
              <input
                value={c.value}
                onChange={(e) => setCondition(i, { value: e.target.value })}
                placeholder={STRINGS.value}
                aria-label={`${STRINGS.value} ${i + 1}`}
                className="h-9 min-w-0 flex-1 rounded-ctrl border border-hair bg-card px-3 text-label-sm text-ink placeholder:text-ink-4 focus:border-acc/40 focus:outline-none focus:ring-2 focus:ring-acc/15"
              />
              <button
                type="button"
                onClick={() => removeCondition(i)}
                aria-label={`${STRINGS.remove} ${STRINGS.conditions.toLowerCase()} ${i + 1}`}
                className="grid h-9 w-9 shrink-0 place-items-center rounded-ctrl text-ink-4 transition-colors hover:bg-bad-tint hover:text-bad-ink"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            </div>
          ))}
          <Button variant="secondary" size="sm" onClick={() => setConditions((r) => [...r, { key: '', value: '' }])}>
            <Plus className="h-3.5 w-3.5" /> {STRINGS.addCondition}
          </Button>
        </div>
      </section>

      <section aria-label={STRINGS.actions}>
        <h3 className="text-label font-semibold text-ink">{STRINGS.actions}</h3>
        <p className="mt-0.5 text-micro text-ink-4">{STRINGS.actionsHint}</p>
        <div className="mt-2 space-y-3">
          {actions.map((a, i) => (
            <fieldset key={i} className="rounded-inner border border-hair bg-inset/50 p-3">
              <legend className="px-1 text-micro font-mono uppercase tracking-wider text-ink-4">
                {STRINGS.actions} {i + 1}
              </legend>
              <div className="grid gap-2 sm:grid-cols-2">
                <label className="block">
                  <span className="mb-1 block text-micro font-medium text-ink-3">{STRINGS.channel}</span>
                  <select
                    value={a.channel}
                    onChange={(e) => setAction(i, { channel: e.target.value })}
                    className="h-9 w-full rounded-ctrl border border-hair bg-card px-2 text-label-sm text-ink focus:border-acc/40 focus:outline-none focus:ring-2 focus:ring-acc/15"
                  >
                    {CHANNELS.map((c) => (
                      <option key={c} value={c}>{c}</option>
                    ))}
                  </select>
                </label>
                <label className="block">
                  <span className="mb-1 block text-micro font-medium text-ink-3">{STRINGS.to}</span>
                  <input
                    value={a.to}
                    onChange={(e) => setAction(i, { to: e.target.value })}
                    placeholder={STRINGS.toPlaceholder}
                    className="h-9 w-full rounded-ctrl border border-hair bg-card px-3 text-label-sm text-ink placeholder:text-ink-4 focus:border-acc/40 focus:outline-none focus:ring-2 focus:ring-acc/15"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-micro font-medium text-ink-3">{STRINGS.template}</span>
                  <input
                    value={a.template}
                    onChange={(e) => setAction(i, { template: e.target.value })}
                    placeholder={STRINGS.templatePlaceholder}
                    className="h-9 w-full rounded-ctrl border border-hair bg-card px-3 text-label-sm text-ink placeholder:text-ink-4 focus:border-acc/40 focus:outline-none focus:ring-2 focus:ring-acc/15"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-micro font-medium text-ink-3">{STRINGS.delay}</span>
                  <input
                    type="number"
                    min="0"
                    value={a.delay_minutes}
                    onChange={(e) => setAction(i, { delay_minutes: e.target.value })}
                    className="h-9 w-full rounded-ctrl border border-hair bg-card px-3 text-label-sm text-ink focus:border-acc/40 focus:outline-none focus:ring-2 focus:ring-acc/15"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-micro font-medium text-ink-3">{STRINGS.ifField}</span>
                  <input
                    value={a.condition_key}
                    onChange={(e) => setAction(i, { condition_key: e.target.value })}
                    placeholder={STRINGS.field}
                    className="h-9 w-full rounded-ctrl border border-hair bg-card px-3 text-label-sm text-ink placeholder:text-ink-4 focus:border-acc/40 focus:outline-none focus:ring-2 focus:ring-acc/15"
                  />
                </label>
                <label className="block">
                  <span className="mb-1 block text-micro font-medium text-ink-3">{STRINGS.ifValue}</span>
                  <div className="flex gap-2">
                    <input
                      value={a.condition_value}
                      onChange={(e) => setAction(i, { condition_value: e.target.value })}
                      placeholder={STRINGS.value}
                      className="h-9 min-w-0 flex-1 rounded-ctrl border border-hair bg-card px-3 text-label-sm text-ink placeholder:text-ink-4 focus:border-acc/40 focus:outline-none focus:ring-2 focus:ring-acc/15"
                    />
                    <button
                      type="button"
                      onClick={() => removeAction(i)}
                      aria-label={`${STRINGS.remove} ${STRINGS.actions.toLowerCase()} ${i + 1}`}
                      className="grid h-9 w-9 shrink-0 place-items-center rounded-ctrl text-ink-4 transition-colors hover:bg-bad-tint hover:text-bad-ink"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </label>
              </div>
            </fieldset>
          ))}
          <Button variant="secondary" size="sm" onClick={() => setActions((r) => [...r, blankAction()])}>
            <Plus className="h-3.5 w-3.5" /> {STRINGS.addAction}
          </Button>
        </div>
      </section>

      {testResult && (
        <div className="flex items-center gap-2 rounded-inner border border-hair bg-inset/60 px-3 py-2 text-label-sm text-ink-2">
          <Badge variant={testResult.fires ? 'ok' : 'warn'} dot>
            {testResult.fires ? 'fires' : 'no match'}
          </Badge>
          <span className="tabular-nums">{testResult.enqueued} enqueued</span>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={save} loading={saving}>{STRINGS.save}</Button>
        {onCancel && <Button variant="secondary" onClick={onCancel}>{STRINGS.cancel}</Button>}
        <span className="flex-1" />
        <Button
          variant="outline"
          onClick={testFire}
          loading={testing}
          disabled={!initial?.id}
          title={STRINGS.testHint}
        >
          <FlaskConical className="h-4 w-4" /> {STRINGS.testFire}
        </Button>
      </div>
    </div>
  );
}
