import { useMemo, useRef, useState } from 'react';
import api from '../services/api';
import Button from './Button';
import Select from './ui/Select';
import { MegaphoneIcon } from './Icon';

/**
 * AnnouncementComposer — one notice editor for every place a broadcast starts.
 *
 * It was extracted from two hand-written forms (the batch Notices tab and the
 * instructor dashboard modal) that each carried a subset of the fields and could
 * not see the others. The component owns the form state, the publish-window
 * arithmetic, and the POST, so a schedule set in one place behaves the same in
 * the other.
 *
 * Deliberate constraints:
 *  - It renders the form only. Whether that sits in a Card or a Modal is the
 *    call site's business, and the two call sites disagree.
 *  - `batches` is passed IN. The audience list must come from the already-scoped
 *    GET /batches response the page fetched for itself; a composer that pulled
 *    the full batch table would re-open the leak that scoping exists to close.
 *  - `allowInstituteWide` is decided by the call site from the caller's role, and
 *    POST / enforces it again. A teacher who can name any batch must not be able
 *    to address an entire institute by typing into a select.
 *  - Every hook here is above the single `return`. A hook under an early return
 *    is React error #310, and this form has several reasons to bail out.
 */

// Canned notices, because a coaching institute re-sends the same five messages
// all term and types them out from a blank box each time. The bracketed holes
// are left in the text on purpose — the teacher edits around them rather than
// writing from nothing.
const NOTICE_TEMPLATES = [
  {
    id: 'blank',
    label: 'Blank notice',
    category: 'announcement',
    priority: 'normal',
    title: '',
    body: '',
  },
  {
    id: 'fee',
    label: 'Fee reminder',
    category: 'announcement',
    priority: 'important',
    title: 'Fee instalment due on [DATE] — please clear by 6:00 PM',
    body: `Dear Students and Parents,

This is a reminder that the [MEDIUM] instalment of Rs. [AMOUNT] for [BATCH NAME] is due on [DATE].

Payment can be made at the front office between 9:00 AM and 6:00 PM, or online through the Acadynex portal. Students who have already paid may ignore this message.

As per institute policy, a batch seat is held only until the due date. Students whose fees are outstanding after [DATE] will not be allowed to attend the weekly test.

For any query regarding the amount or the schedule, please contact the accounts desk with your roll number.

Class Teacher
[BATCH NAME]`,
  },
  {
    id: 'rescheduled',
    label: 'Class rescheduled',
    category: 'announcement',
    priority: 'urgent',
    title: "Tomorrow's [SUBJECT] class moved to [NEW TIME]",
    body: `Dear Students,

Please note that the [SUBJECT] class scheduled for [DATE] at [OLD TIME] has been rescheduled to [NEW TIME] in room [ROOM].

This change is final for the day. The remaining lectures of the week continue as per the existing timetable, so please check the notice board again before coming to class.

Lecture notes and the assignment for this topic have been uploaded to the study material section — go through them before the class so the doubt round can be used properly.

Attendance will be taken as usual.

[BATCH NAME] — Class Teacher`,
  },
  {
    id: 'exam',
    label: 'Exam announcement',
    category: 'announcement',
    priority: 'urgent',
    title: '[EXAM NAME] from [START DATE] — hall tickets available now',
    body: `Dear Students and Parents,

The [EXAM NAME] will be conducted from [START DATE] to [END DATE].

Reporting time: 8:30 AM. The examination hall closes 15 minutes before the start, and no entry will be permitted after that.

Instructions:
1. Carry your institute ID card and hall ticket. No ID card means no entry.
2. Bring only a pen, a geometry box and a simple calculator if the paper allows it.
3. Mobile phones, smart watches and any written material are strictly prohibited inside the hall.
4. Rough sheets will be provided by the invigilator.

The detailed day-wise subject order and your allotted room number are on the notice board of the batch page.

Wishing you all the best.

Examination Cell`,
  },
  {
    id: 'holiday',
    label: 'Holiday',
    category: 'announcement',
    priority: 'normal',
    title: '[FESTIVAL] holiday — classes closed on [DATE]',
    body: `Dear Students and Parents,

This is to inform you that the institute will remain closed on [DATE] on account of [FESTIVAL]. Classes of all batches, including doubt sessions and library hours, remain suspended for the day.

The backlog of this lecture will be covered as follows:
- Batches that have a working day in the same week: the lecture continues from the next scheduled class.
- Weekend batches: a special extra class will be announced on the notice board.

The office will reopen on [NEXT WORKING DAY] at 9:00 AM. Fee payments and forms will not be processed during the holiday.

Happy [FESTIVAL] to you and your family.

Administration`,
  },
  {
    id: 'results',
    label: 'Test results published',
    category: 'announcement',
    priority: 'important',
    title: '[TEST NAME] results published — marksheet on your dashboard',
    body: `Dear Students and Parents,

The results of [TEST NAME] held on [DATE] have been published. Your detailed marksheet, subject-wise marks and class rank are available on the dashboard and will remain visible for this session.

Parents are requested to go through the marksheet with their ward before the parent-teacher meeting on [MEETING DATE].

What to do next:
1. Students who cleared the cut-off: collect the next module from the front office.
2. Students needing improvement: mandatory doubt-clearing slot is [DAY] at [TIME].
3. Question paper discussion for [TEST NAME] has been recorded and is in the live class section.

Please treat the test as a diagnostic, not a verdict. Reporting to the class teacher is what improves the next score.

Class Teacher
[BATCH NAME]`,
  },
];

const CATEGORIES = [
  { value: 'announcement', label: 'General notice' },
  { value: 'batch', label: 'Cohort notice' },
  { value: 'admin_note', label: 'Admin note' },
];

const PRIORITIES = [
  { value: 'normal', label: 'Normal', hint: 'Listed in the batch notice board.' },
  { value: 'important', label: 'Important', hint: 'Amber banner for people who pin it.' },
  { value: 'urgent', label: 'Urgent', hint: 'Red banner on every dashboard.' },
];

const inputCls =
  'w-full h-9 px-3 rounded-ctrl border border-hair bg-card text-ink text-xs focus:outline-none focus:border-acc focus:ring-2 focus:ring-acc/30';
const areaCls =
  'w-full px-3 py-2 rounded-ctrl border border-hair bg-card text-ink text-xs leading-relaxed focus:outline-none focus:border-acc focus:ring-2 focus:ring-acc/30 resize-y';


export default function AnnouncementComposer({
  batches = [],
  defaultBatchId = '',
  allowInstituteWide = false,
  endpoint = '/announcements',
  submitLabel = 'Send Notice',
  onPosted,
  onCancel,
  className = '',
}) {
  // All state and every memo is declared before anything can bail out.
  const [audience, setAudience] = useState(allowInstituteWide && !defaultBatchId ? 'institute' : 'batch');
  const [batchId, setBatchId] = useState(defaultBatchId ? String(defaultBatchId) : '');
  const [templateId, setTemplateId] = useState('blank');
  const [category, setCategory] = useState('announcement');
  const [priorityLevel, setPriorityLevel] = useState('normal');
  const [isPinned, setIsPinned] = useState(false);
  const [title, setTitle] = useState('');
  const [content, setContent] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const bodyRef = useRef(null);

  const selectedBatch = useMemo(
    () => batches.find((b) => String(b.id) === String(batchId)) || null,
    [batches, batchId]
  );

  // The audience an enrolment count belongs to changes what the composer can
  // promise, so it is derived here rather than left for the reader to infer.
  const audienceCount = useMemo(() => {
    if (audience === 'institute') return null;
    const raw = selectedBatch?.student_count;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  }, [audience, selectedBatch]);

  // Applying a template fills the fields, it does not lock them — a canned
  // notice that cannot be edited is a reason to stop using canned notices.
  function applyTemplate(id) {
    const tpl = NOTICE_TEMPLATES.find((t) => t.id === id);
    setTemplateId(id);
    if (!tpl || id === 'blank') return;
    setTitle(tpl.title);
    setContent(tpl.body);
    setCategory(tpl.category || 'announcement');
    setPriorityLevel(tpl.priority || 'normal');
    setError('');
    // Drop the caret at the first editable hole so the teacher types over it
    // instead of hunting for it with the mouse.
    requestAnimationFrame(() => {
      const el = bodyRef.current;
      if (!el) return;
      const at = tpl.body.indexOf('[');
      el.focus();
      el.setSelectionRange(at, at + 12);
    });
  }

  async function handleSubmit(e) {
    e.preventDefault();
    if (!title.trim() || !content.trim()) {
      setError('Title and message are both required.');
      return;
    }
    if (audience === 'batch' && !batchId) {
      setError('Choose the cohort this notice goes to.');
      return;
    }

    setSending(true);
    setError('');
    try {
      const payload = {
        batch_id: audience === 'institute' ? null : parseInt(batchId, 10),
        title: title.trim(),
        content: content.trim(),
        type: category,
        priority_level: priorityLevel,
        priority: priorityLevel === 'urgent',
        is_pinned: isPinned,
      };

      await api.post(endpoint, payload);

      setTitle('');
      setContent('');
      setIsPinned(false);
      setPriorityLevel('normal');
      setTemplateId('blank');
      if (onPosted) await onPosted(payload);
    } catch (err) {
      setError(err.response?.data?.error || 'Failed to send this notice. Please try again.');
    } finally {
      setSending(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} className={`space-y-3.5 ${className}`}>
      {/* ── Audience ── */}
      <div className="space-y-2">
        {allowInstituteWide && (
          <div
            className="grid grid-cols-2 gap-1 p-1 rounded-ctrl border border-hair bg-inset"
            role="radiogroup"
            aria-label="Notice audience"
          >
            {[
              { key: 'batch', label: 'A specific cohort' },
              { key: 'institute', label: 'Whole institute' },
            ].map((opt) => {
              const active = audience === opt.key;
              return (
                <button
                  key={opt.key}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setAudience(opt.key)}
                  className={`h-8 rounded-[7px] text-xs font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 ${
                    active ? 'bg-acc text-on-acc' : 'bg-transparent text-ink-3 hover:text-ink'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        )}

        {audience === 'batch' && (
          <div>
            <Select
              id="ac-batch"
              label="Cohort"
              required
              size="sm"
              value={batchId}
              onChange={(e) => setBatchId(e.target.value)}
              hint={
                audienceCount !== null
                  ? `reaches ${audienceCount} active student${audienceCount === 1 ? '' : 's'}`
                  : undefined
              }
            >
              <option value="">Select a batch…</option>
              {batches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                  {b.language ? ` — ${b.language}` : ''}
                  {b.level ? ` ${b.level}` : ''}
                </option>
              ))}
            </Select>
          </div>
        )}

        {audience === 'institute' && (
          <p className="text-micro text-ink-3 border-l-4 border-l-acc bg-inset px-3 py-2 rounded-ctrl">
            Every active student of this institute sees it, whether or not they are in a batch.
            Use it sparingly — it competes with the banners of the batches themselves.
          </p>
        )}
      </div>

      {/* ── Template ── */}
      <div>
        <Select
          id="ac-template"
          label="Start from a template"
          size="sm"
          value={templateId}
          onChange={(e) => applyTemplate(e.target.value)}
          hint="Fills in the wording — then edit freely. Anything in [BRACKETS] still needs your detail."
        >
          {NOTICE_TEMPLATES.map((t) => (
            <option key={t.id} value={t.id}>{t.label}</option>
          ))}
        </Select>
      </div>

      {/* ── Title / category / priority ── */}
      <div className="space-y-2.5">
        <div>
          <label htmlFor="ac-title" className="block text-xs font-semibold mb-1 text-ink-2">
            Title <span className="text-bad">*</span>
          </label>
          <input
            id="ac-title"
            type="text"
            maxLength={255}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="e.g. Fee instalment due on 15 Aug"
            className={inputCls}
          />
        </div>

        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
          <div>
            <Select
              id="ac-category"
              label="Type"
              size="sm"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
            >
              {CATEGORIES.map((c) => (
                <option key={c.value} value={c.value}>{c.label}</option>
              ))}
            </Select>
          </div>
          <div>
            <Select
              id="ac-priority"
              label="Priority"
              size="sm"
              value={priorityLevel}
              onChange={(e) => setPriorityLevel(e.target.value)}
              hint={(PRIORITIES.find((p) => p.value === priorityLevel) || PRIORITIES[0]).hint}
            >
              {PRIORITIES.map((p) => (
                <option key={p.value} value={p.value}>{p.label}</option>
              ))}
            </Select>
          </div>
        </div>
      </div>

      {/* ── Body ── */}
      <div>
        <label htmlFor="ac-content" className="block text-xs font-semibold mb-1 text-ink-2">
          Message <span className="text-bad">*</span>
        </label>
        <textarea
          id="ac-content"
          ref={bodyRef}
          rows="8"
          value={content}
          onChange={(e) => setContent(e.target.value)}
          placeholder="Write the notice students and parents should see…"
          className={areaCls}
        />
        <div className="flex items-center justify-between gap-2 mt-1">
          <span className="text-micro text-ink-4 font-mono tabular-nums">{content.length} characters</span>
          <span className="text-micro text-ink-4">Line breaks are preserved.</span>
        </div>
      </div>

      {/* ── Pin ── */}
      <button
        type="button"
        role="switch"
        aria-checked={isPinned}
        onClick={() => setIsPinned(!isPinned)}
        className="w-full flex items-center gap-2.5 text-left cursor-pointer rounded-ctrl border border-hair bg-inset px-3 py-2.5 active:opacity-80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
      >
        <span className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors ${isPinned ? 'bg-acc' : 'bg-tile border border-hair'}`}>
          <span className={`inline-block h-4 w-4 rounded-full bg-white shadow-e-card transition-transform ${isPinned ? 'translate-x-4' : 'translate-x-0'}`} />
        </span>
        <span className="min-w-0">
          <span className="block text-xs font-semibold text-ink">Pin to the dashboard banner</span>
          <span className="block text-micro text-ink-3">Keeps it at the top of every member’s dashboard.</span>
        </span>
      </button>

      {error && (
        <p className="text-xs font-semibold text-bad-ink border-l-4 border-l-bad bg-inset px-3 py-2 rounded-ctrl" role="alert">
          {error}
        </p>
      )}

      <div className="flex flex-col-reverse gap-2.5 pt-1 sm:flex-row sm:items-center sm:justify-end">
        {onCancel && (
          <Button size="sm" type="button" variant="secondary" className="h-10 sm:w-auto" onClick={onCancel}>
            Cancel
          </Button>
        )}
        <Button size="sm" type="submit" disabled={sending} className="h-10 sm:min-w-[180px]">
          <span className="flex items-center justify-center gap-2">
            <MegaphoneIcon className="w-4 h-4" />
            {sending ? 'Sending…' : submitLabel}
          </span>
        </Button>
      </div>
    </form>
  );
}
