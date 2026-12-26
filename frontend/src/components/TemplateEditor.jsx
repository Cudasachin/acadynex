import { useCallback, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { Eye, Send } from 'lucide-react';
import api from '../services/api';
import Button from './Button';
import Input from './Input';
import Select from './ui/Select';
import Textarea from './ui/Textarea';
import Badge from './Badge';

/**
 * TemplateEditor — comms template form (flag: comms.automation).
 * Channel select + subject + body with merge-field insert buttons + server
 * preview (POST /campaigns/templates/:id/preview, renders, never sends) +
 * single-recipient test-send (POST /campaigns/send).
 */

const STRINGS = {
  name: 'Template name',
  namePlaceholder: 'e.g. Fee reminder — SMS',
  channel: 'Channel',
  subject: 'Subject (email only)',
  subjectPlaceholder: 'Fee due on {{due_date}}',
  body: 'Message body',
  bodyPlaceholder: 'Dear {{student_name}}, …',
  bodyHint: 'Use {{merge_fields}}. Insert buttons place them at the cursor.',
  active: 'Active',
  sampleVars: 'Sample variables (JSON)',
  sampleVarsHint: 'Used for preview rendering and test-send.',
  preview: 'Preview',
  refreshPreview: 'Refresh preview',
  serverPreview: 'Rendered by server',
  localPreview: 'Local draft — save to render on the server',
  testSend: 'Test-send',
  testTo: 'Send a test to',
  testToPlaceholder: 'phone number or email',
  save: 'Save template',
  cancel: 'Cancel',
  saved: 'Template saved',
  sent: 'Test message queued',
  needName: 'Give the template a name',
  needBody: 'Write the message body first',
  needRecipient: 'Enter a recipient for the test',
  needSaveFirst: 'Save the template first — preview and test-send need an id',
  badVars: 'Sample variables are not valid JSON',
};

const CHANNELS = ['email', 'sms', 'whatsapp', 'push'];

const MERGE_FIELDS = [
  'student_name',
  'email',
  'phone',
  'batch_name',
  'due_amount',
  'due_date',
  'link',
];

const DEFAULT_VARS = {
  student_name: 'Aarav Sharma',
  email: 'parent@example.com',
  phone: '+919800000000',
  batch_name: 'Class 10 — Morning',
  due_amount: '₹2,500',
  due_date: '2026-12-01',
  link: 'https://example.com/pay',
};

function parseVars(text) {
  try {
    const v = JSON.parse(text || '{}');
    return { ok: v && typeof v === 'object' && !Array.isArray(v), value: v };
  } catch {
    return { ok: false, value: null };
  }
}

function localRender(text, vars) {
  return String(text || '').replace(/\{\{\s*([\w.]+)\s*\}\}/g, (m, k) =>
    vars[k] !== undefined ? String(vars[k]) : m
  );
}

export default function TemplateEditor({ initial = null, onSaved, onCancel }) {
  const [name, setName] = useState(initial?.name || '');
  const [channel, setChannel] = useState(initial?.channel || 'sms');
  const [subject, setSubject] = useState(initial?.subject || '');
  const [content, setContent] = useState(initial?.content || '');
  const [active, setActive] = useState(initial?.active !== false);
  const [varsText, setVarsText] = useState(() =>
    JSON.stringify({ ...DEFAULT_VARS, ...(initial?.variables || {}) }, null, 2)
  );
  const [preview, setPreview] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [testTo, setTestTo] = useState('');
  const [sending, setSending] = useState(false);
  const [saving, setSaving] = useState(false);
  const bodyRef = useRef(null);
  const initialId = initial?.id;

  const loadPreview = useCallback(async () => {
    if (!initialId) return;
    const parsed = parseVars(varsText);
    if (!parsed.ok) { toast.error(STRINGS.badVars); return; }
    setPreviewLoading(true);
    try {
      const res = await api.post(`/campaigns/templates/${initialId}/preview`, {
        variables: parsed.value,
      });
      setPreview(res.data);
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Preview failed');
    } finally {
      setPreviewLoading(false);
    }
  }, [initialId, varsText]);

  useEffect(() => {
    if (!initialId) return;
    (async () => { await loadPreview(); })();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialId]);

  const insertField = (field) => {
    const token = `{{${field}}}`;
    const el = bodyRef.current;
    if (!el) { setContent((c) => `${c}${token}`); return; }
    const start = el.selectionStart ?? content.length;
    const end = el.selectionEnd ?? content.length;
    const next = content.slice(0, start) + token + content.slice(end);
    setContent(next);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    });
  };

  const save = async () => {
    if (!name.trim()) { toast.error(STRINGS.needName); return; }
    if (!content.trim()) { toast.error(STRINGS.needBody); return; }
    const parsed = parseVars(varsText);
    if (!parsed.ok) { toast.error(STRINGS.badVars); return; }
    setSaving(true);
    try {
      const payload = {
        name: name.trim(),
        channel,
        subject: subject || null,
        content,
        variables: parsed.value,
        active,
      };
      const res = initial?.id
        ? await api.put(`/campaigns/templates/${initial.id}`, payload)
        : await api.post('/campaigns/templates', payload);
      toast.success(STRINGS.saved);
      onSaved?.(res.data?.template);
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not save the template');
    } finally {
      setSaving(false);
    }
  };

  const testSend = async () => {
    if (!initial?.id) { toast.error(STRINGS.needSaveFirst); return; }
    if (!testTo.trim()) { toast.error(STRINGS.needRecipient); return; }
    const parsed = parseVars(varsText);
    if (!parsed.ok) { toast.error(STRINGS.badVars); return; }
    setSending(true);
    try {
      const res = await api.post('/campaigns/send', {
        templateId: initial.id,
        recipients: [testTo.trim()],
        variables: parsed.value,
      });
      toast.success(`${STRINGS.sent} (${res.data?.queued ?? 0} queued, ${res.data?.failed ?? 0} failed)`);
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Test-send failed');
    } finally {
      setSending(false);
    }
  };

  const parsed = parseVars(varsText);
  const localVars = parsed.ok ? parsed.value : {};
  const showingServer = Boolean(preview);

  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <div className="space-y-4">
        <div className="grid gap-4 sm:grid-cols-2">
          <Input label={STRINGS.name} value={name} onChange={(e) => setName(e.target.value)} placeholder={STRINGS.namePlaceholder} required />
          <Select label={STRINGS.channel} value={channel} onChange={(e) => setChannel(e.target.value)}>
            {CHANNELS.map((c) => (
              <option key={c} value={c}>{c}</option>
            ))}
          </Select>
        </div>
        <Input label={STRINGS.subject} value={subject} onChange={(e) => setSubject(e.target.value)} placeholder={STRINGS.subjectPlaceholder} />
        <div>
          <div className="mb-1.5 flex flex-wrap gap-1.5" role="toolbar" aria-label="Insert merge field">
            {MERGE_FIELDS.map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => insertField(f)}
                className="h-7 rounded-full border border-hair bg-inset px-2.5 font-mono text-micro text-ink-2 transition-colors hover:border-acc/40 hover:bg-acc-tint hover:text-acc-ink"
              >
                {`{{${f}}}`}
              </button>
            ))}
          </div>
          <Textarea
            ref={bodyRef}
            label={STRINGS.body}
            hint={STRINGS.bodyHint}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder={STRINGS.bodyPlaceholder}
            rows={8}
            required
          />
        </div>
        <Textarea
          label={STRINGS.sampleVars}
          hint={STRINGS.sampleVarsHint}
          value={varsText}
          onChange={(e) => setVarsText(e.target.value)}
          rows={5}
          className="font-mono"
        />
        <label className="inline-flex cursor-pointer items-center gap-2 text-label-sm text-ink-2">
          <input
            type="checkbox"
            checked={active}
            onChange={(e) => setActive(e.target.checked)}
            className="h-4 w-4 rounded border-hairS text-acc focus:ring-acc/30"
          />
          {STRINGS.active}
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <Button onClick={save} loading={saving}>{STRINGS.save}</Button>
          {onCancel && <Button variant="secondary" onClick={onCancel}>{STRINGS.cancel}</Button>}
        </div>
      </div>

      <div className="space-y-4">
        <section aria-label={STRINGS.preview} className="rounded-inner border border-hair bg-inset/50 p-4">
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="inline-flex items-center gap-1.5 text-label font-semibold text-ink">
              <Eye className="h-4 w-4" /> {STRINGS.preview}
            </h3>
            <Badge variant={showingServer ? 'ok' : 'neutral'} size="sm" dot={showingServer}>
              {showingServer ? STRINGS.serverPreview : STRINGS.localPreview}
            </Badge>
          </div>
          {(showingServer ? preview.subject : localRender(subject, localVars)) ? (
            <p className="mb-2 border-b border-hair pb-2 text-body-sm font-semibold text-ink">
              {showingServer ? preview.subject : localRender(subject, localVars)}
            </p>
          ) : null}
          <p className="whitespace-pre-wrap text-body-sm leading-relaxed text-ink-2">
            {showingServer ? preview.content : localRender(content, localVars)}
          </p>
          <div className="mt-3">
            <Button
              variant="outline"
              size="sm"
              onClick={loadPreview}
              loading={previewLoading}
              disabled={!initial?.id}
              title={initial?.id ? undefined : STRINGS.needSaveFirst}
            >
              {STRINGS.refreshPreview}
            </Button>
          </div>
        </section>

        <section aria-label={STRINGS.testSend} className="rounded-inner border border-hair bg-inset/50 p-4">
          <h3 className="inline-flex items-center gap-1.5 text-label font-semibold text-ink">
            <Send className="h-4 w-4" /> {STRINGS.testSend}
          </h3>
          <div className="mt-2 flex flex-col gap-2 sm:flex-row">
            <Input
              label={STRINGS.testTo}
              value={testTo}
              onChange={(e) => setTestTo(e.target.value)}
              placeholder={STRINGS.testToPlaceholder}
              wrapperClassName="flex-1"
            />
            <div className="flex items-end">
              <Button variant="secondary" onClick={testSend} loading={sending} disabled={!initial?.id} title={initial?.id ? undefined : STRINGS.needSaveFirst}>
                <Send className="h-4 w-4" /> {STRINGS.testSend}
              </Button>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
}
