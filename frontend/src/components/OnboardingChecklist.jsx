import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import api from '../services/api';
import { CheckCircleIcon, XCircleIcon } from './Icon';
import { storageGet, storageSet } from '../utils/storageKeys';

/**
 * OnboardingChecklist — turns a blank console into "I can see my institute".
 *
 * Every tick is derived from real rows, never from a clicked button. A step whose
 * data could not be loaded is shown as unknown rather than as "not done", because
 * telling a director they have no students when the request simply failed is the
 * kind of lie that ends a trial.
 */

const DISMISS_KEY = 'acadynex_onboarding_dismissed';

export default function OnboardingChecklist({ stats }) {
  const [classCount, setClassCount] = useState(null);
  const [dismissed, setDismissed] = useState(() => storageGet(DISMISS_KEY) === '1');
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    api.get('/live-classes')
      .then(({ data }) => {
        const list = data?.classes || data?.liveClasses || (Array.isArray(data) ? data : null);
        setClassCount(Array.isArray(list) ? list.length : 0);
      })
      .catch(() => setClassCount(null));
  }, []);

  if (dismissed) return null;

  const steps = [
    {
      label: 'Add at least one teacher',
      hint: 'Users → Invite teacher. Only staff can open a classroom.',
      to: '/dashboard/users?role=teacher',
      done: (stats?.teachers ?? 0) > 0,
    },
    {
      label: 'Create your first batch',
      hint: 'Batches carry the price, the schedule and the fee ledger.',
      to: '/admin/batches',
      done: (stats?.activeBatches ?? 0) > 0,
    },
    {
      label: 'Import your students',
      hint: 'Upload an .xlsx or CSV from your existing register.',
      to: '/dashboard/users',
      done: (stats?.students ?? 0) > 0,
    },
    {
      label: 'Enrol students into a batch',
      hint: 'Enrolment is what unlocks classes and starts the fee clock.',
      to: '/admin/batches',
      done: (stats?.totalEnrollments ?? 0) > 0,
    },
    {
      label: 'Schedule and hold a live class',
      hint: 'The room auto-records, and replay is watermarked per student.',
      to: '/dashboard/classes',
      done: classCount === null ? null : classCount > 0,
    },
  ];

  const doneCount = steps.filter((s) => s.done === true).length;
  const complete = doneCount === steps.length;
  if (complete) return null;

  const open = expanded || doneCount < steps.length - 1;

  return (
    <section className="bg-card rounded-modal border border-hair shadow-e-card overflow-hidden">
      <header className="flex items-center justify-between gap-3 px-4 py-3 border-b border-hair">
        <div className="min-w-0">
          <h2 className="text-label-sm font-bold text-ink">Set up your institute</h2>
          <p className="text-xs text-ink-3 mt-0.5">
            {doneCount} of {steps.length} done
            {classCount === null ? ' · class count unavailable' : ''}
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="text-xs text-ink-3 hover:text-ink cursor-pointer"
            aria-expanded={open}
          >
            {open ? 'Hide' : 'Show'}
          </button>
          <button
            type="button"
            onClick={() => { storageSet(DISMISS_KEY, '1'); setDismissed(true); }}
            className="text-xs text-ink-4 hover:text-ink cursor-pointer"
            aria-label="Dismiss the setup checklist"
          >
            Dismiss
          </button>
        </div>
      </header>

      {open && (
        <ol className="divide-y divide-hair">
          {steps.map((s) => (
            <li key={s.label} className="px-4 py-2.5 flex items-start gap-3">
              {s.done === true ? (
                <CheckCircleIcon className="w-4 h-4 text-ok-ink shrink-0 mt-0.5" />
              ) : (
                <XCircleIcon className={`w-4 h-4 shrink-0 mt-0.5 ${s.done === null ? 'text-ink-4' : 'text-ink-3'}`} />
              )}
              <div className="min-w-0 flex-1">
                <p className={`text-sm ${s.done === true ? 'text-ink-4 line-through' : 'text-ink font-medium'}`}>
                  {s.label}
                </p>
                <p className="text-xs text-ink-3 mt-0.5">{s.hint}</p>
              </div>
              {s.done !== true && (
                <Link to={s.to} className="text-xs font-semibold text-acc hover:underline shrink-0 mt-0.5">
                  Do it
                </Link>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
