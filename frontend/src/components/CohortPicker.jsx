import { useId, useRef } from 'react';
import { CheckIcon } from './Icon';
import Select from './ui/Select';

/**
 * CohortPicker — one cohort switcher for every teacher page.
 *
 * The chips wrap inside a padded inset track instead of scrolling sideways, so
 * a cohort with a long name is truncated (with the full course · level line
 * under it) rather than pushing the container past the card edge. Below `sm`
 * a list of more than three cohorts collapses to a native select, which is the
 * control a phone actually wants.
 *
 * Semantics: a single-select listbox. Arrow keys move selection, Home/End jump
 * to the ends, Escape leaves the group, Enter/Space use the chip's native
 * button behaviour, `aria-activedescendant` names the chosen chip, and roving
 * tabindex keeps one tab stop.
 */
export default function CohortPicker({
  cohorts = [],
  value,
  onChange,
  label = 'Assigned Cohorts',
  className = '',
}) {
  const chipRefs = useRef([]);
  const groupId = useId();
  const list = Array.isArray(cohorts) ? cohorts : [];
  const currentIndex = list.findIndex((cohort) => String(cohort.id) === String(value));
  const current = currentIndex >= 0 ? list[currentIndex] : null;
  const collapsible = list.length > 3;

  const select = (cohort) => {
    if (cohort) onChange?.(cohort.id);
  };

  const focusChip = (index) => {
    chipRefs.current[index]?.focus();
  };

  const handleKeyDown = (event) => {
    if (!list.length) return;
    if (event.key === 'Escape') {
      // Escape has nothing to close here — an inline listbox — so it means
      // "leave me alone": MDN's listbox pattern allows it to move focus out of
      // the widget rather than cycle through the chips.
      event.preventDefault();
      document.activeElement?.blur?.();
      return;
    }
    let nextIndex;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = currentIndex < 0 ? 0 : (currentIndex + 1) % list.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = currentIndex <= 0 ? list.length - 1 : currentIndex - 1;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = list.length - 1;
    } else {
      return;
    }
    event.preventDefault();
    select(list[nextIndex]);
    focusChip(nextIndex);
  };

  return (
    <div className={`min-w-0 max-w-full ${className}`.trim()}>
      <span className="mb-1.5 block text-micro uppercase tracking-[0.12em] text-ink-4 font-mono">
        {label}
      </span>

      <div className={collapsible ? 'hidden sm:block' : 'block'}>
        <div
          role="listbox"
          aria-label={label}
          aria-orientation="horizontal"
          aria-activedescendant={
            list.length ? `${groupId}-cohort-${currentIndex >= 0 ? currentIndex : 0}` : undefined
          }
          onKeyDown={handleKeyDown}
          className="flex w-full min-w-0 max-w-full flex-wrap items-stretch gap-2 rounded-card border border-hair bg-inset p-2"
        >
          {list.length === 0 && (
            <p className="px-2.5 py-2 text-xs text-ink-4">No cohorts assigned yet.</p>
          )}
          {list.map((cohort, index) => {
            const active = current ? String(current.id) === String(cohort.id) : false;
            const count = cohort.count;
            const hasCount = count !== undefined && count !== null && count !== '';
            return (
              <button
                key={cohort.id}
                id={`${groupId}-cohort-${index}`}
                ref={(el) => { chipRefs.current[index] = el; }}
                type="button"
                role="option"
                aria-selected={active}
                tabIndex={active || (currentIndex < 0 && index === 0) ? 0 : -1}
                onClick={() => select(cohort)}
                className={`flex min-w-0 max-w-full items-center gap-2.5 overflow-hidden rounded-inner border px-3 py-2 text-left transition-all duration-160 ease-soft cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc ${
                  active
                    ? 'border-acc bg-acc text-on-acc shadow-e-pill'
                    : 'border-hair bg-card text-ink hover:border-hairS hover:bg-card/80'
                }`}
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="min-w-0 truncate text-xs font-semibold">{cohort.name}</span>
                    {hasCount && (
                      <span
                        className={`shrink-0 rounded-full px-1.5 py-px font-mono text-micro tabular-nums ${
                          active ? 'bg-on-acc/15 text-on-acc' : 'bg-tile text-ink-4'
                        }`}
                      >
                        {count}
                      </span>
                    )}
                  </span>
                  {cohort.meta && (
                    <span
                      className={`mt-0.5 block w-full truncate font-mono text-micro leading-4 ${
                        active ? 'text-on-acc opacity-70' : 'text-ink-4'
                      }`}
                    >
                      {cohort.meta}
                    </span>
                  )}
                </span>

                <span
                  aria-hidden="true"
                  className={`grid h-4 w-4 shrink-0 place-items-center rounded-full border ${
                    active
                      ? 'border-on-acc/50 bg-on-acc/15 text-on-acc'
                      : 'border-hair text-transparent'
                  }`}
                >
                  <CheckIcon className="h-2.5 w-2.5" />
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {collapsible && (
        <div className="min-w-0 sm:hidden">
          <Select
            aria-label={label}
            value={current ? String(current.id) : ''}
            onChange={(event) => {
              const next = list.find((cohort) => String(cohort.id) === event.target.value);
              select(next);
            }}
          >
            <option value="">Select a cohort…</option>
            {list.map((cohort) => (
              <option key={cohort.id} value={cohort.id}>
                {[cohort.name, cohort.meta].filter(Boolean).join(' — ')}
              </option>
            ))}
          </Select>
        </div>
      )}
    </div>
  );
}
