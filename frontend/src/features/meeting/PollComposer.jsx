import { useState } from 'react';
import toast from 'react-hot-toast';
import api from '../../services/api';
import Button from '../../components/Button';
import { MegaphoneIcon, XIcon, PlusIcon } from '../../components/Icon';

/**
 * PollComposer — push a poll into the running class from the LMS header.
 *
 * The LMS only composes and authorizes it: plugNmeet's own client does the
 * voting, the closing and the publishing of results (docs/api/room/
 * create-poll.md), so this deliberately reuses the meeting UI's poll rather
 * than inventing a second one. What the teacher writes here appears in the
 * room for everyone, including themselves.
 *
 * Blank option rows are dropped before sending, so the option ids the meeting
 * server assigns stay 1..n with no gaps.
 */
const DURATIONS = [
  { value: 0, label: 'Until closed' },
  { value: 30, label: '30s' },
  { value: 60, label: '60s' },
  { value: 120, label: '2 min' },
];

const MAX_OPTIONS = 6;

export default function PollComposer({ classId, onClose }) {
  const [question, setQuestion] = useState('');
  const [options, setOptions] = useState(['', '']);
  const [anonymous, setAnonymous] = useState(false);
  const [duration, setDuration] = useState(0);
  const [sending, setSending] = useState(false);

  const filled = options.map((o) => o.trim()).filter(Boolean);
  const canSend = question.trim().length > 0 && filled.length >= 2 && !sending;

  const setOption = (index, value) =>
    setOptions((prev) => prev.map((o, i) => (i === index ? value : o)));

  const submit = async (event) => {
    event.preventDefault();
    if (!canSend) return;
    setSending(true);
    try {
      await api.post(`/live-classes/${classId}/polls`, {
        question: question.trim(),
        options: filled,
        isAnonymous: anonymous,
        duration: Number(duration) || 0,
      });
      toast.success('Poll pushed to the class');
      onClose?.();
    } catch (err) {
      // The server's own message is the useful one ("the class is not in a
      // live session yet"), so it wins over a generic failure string.
      toast.error(err?.response?.data?.error || 'The poll could not be sent.');
    } finally {
      setSending(false);
    }
  };

  return (
    <form
      onSubmit={submit}
      className="w-full max-w-[19rem] max-h-full overflow-y-auto overscroll-contain rounded-card border border-hair bg-card p-3 shadow-e-float dark:border-white/12 dark:bg-clay-2"
      aria-label="Push a poll to the class"
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs font-bold text-ink dark:text-white">
          <MegaphoneIcon className="h-3.5 w-3.5" aria-hidden="true" />
          Poll the class
        </span>
        <button
          type="button"
          onClick={onClose}
          className="rounded-md p-1 text-ink-4 transition-colors hover:bg-inset hover:text-ink dark:hover:bg-white/10"
          aria-label="Close poll composer"
        >
          <XIcon className="h-3.5 w-3.5" />
        </button>
      </div>

      <label className="mb-1 block text-[11px] font-semibold text-ink-2 dark:text-white/70">
        Question
        <input
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          maxLength={500}
          placeholder="Which topic next?"
          className="mt-1 h-9 w-full rounded-ctrl border border-hair bg-card px-2.5 text-xs text-ink placeholder:text-ink-4 focus:border-acc focus:outline-none dark:border-white/12 dark:bg-clay dark:text-white"
        />
      </label>

      <div className="mb-2 space-y-1.5">
        <span className="text-[11px] font-semibold text-ink-2 dark:text-white/70">
          Options <span className="font-normal text-ink-4">(at least two)</span>
        </span>
        {options.map((opt, i) => (
          <input
            key={i}
            value={opt}
            onChange={(e) => setOption(i, e.target.value)}
            maxLength={200}
            placeholder={`Option ${i + 1}`}
            aria-label={`Poll option ${i + 1}`}
            className="h-9 w-full rounded-ctrl border border-hair bg-card px-2.5 text-xs text-ink placeholder:text-ink-4 focus:border-acc focus:outline-none dark:border-white/12 dark:bg-clay dark:text-white"
          />
        ))}
        {options.length < MAX_OPTIONS && (
          <button
            type="button"
            onClick={() => setOptions((prev) => [...prev, ''])}
            className="flex items-center gap-1 text-[11px] font-semibold text-acc-ink transition-opacity hover:opacity-80 dark:text-acc"
          >
            <PlusIcon className="h-3 w-3" aria-hidden="true" />
            Add option
          </button>
        )}
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-3">
        <label className="flex cursor-pointer items-center gap-1.5 text-[11px] text-ink-2 dark:text-white/70">
          <input
            type="checkbox"
            checked={anonymous}
            onChange={(e) => setAnonymous(e.target.checked)}
            className="h-3.5 w-3.5 accent-[var(--acc,#2B4162)]"
          />
          Anonymous
        </label>
        <label className="flex items-center gap-1.5 text-[11px] text-ink-2 dark:text-white/70">
          Closes
          <select
            value={duration}
            onChange={(e) => setDuration(Number(e.target.value))}
            className="h-7 rounded-md border border-hair bg-card px-1.5 text-[11px] text-ink focus:border-acc focus:outline-none dark:border-white/12 dark:bg-clay dark:text-white"
          >
            {DURATIONS.map((d) => (
              <option key={d.value} value={d.value}>{d.label}</option>
            ))}
          </select>
        </label>
      </div>

      <Button type="submit" size="sm" disabled={!canSend} className="w-full">
        {sending ? 'Pushing…' : 'Push to class'}
      </Button>
    </form>
  );
}
