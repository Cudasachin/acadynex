import { useRef } from 'react';

/**
 * Segmented — the one toggle group in the product.
 *
 * The pages each hand-rolled a pill bar: some used `bg-slab`, some `bg-inset`,
 * some a border, some shadowed the active pill twice. Side by side they read
 * as three different controls. This is the single shape they all use now:
 *
 *   ┌──────────────────────────────────────────┐   inset track, hairline edge
 *   │  ( All 12 )  Active 4  Paused 1          │   active = card + soft shadow-e-card
 *   └──────────────────────────────────────────┘
 *
 * Keyboard: arrows move, Home/End jump to the ends, and roving tabindex keeps
 * one stop in the tab order. Options can be `disabled`, and the keyboard never
 * lands on one. `role` is `radiogroup` by default — a filter — and `tablist`
 * for the bars that swap a panel rather than choose a value.
 */
export default function Segmented({
  options = [],
  value,
  onChange,
  ariaLabel = 'Filter',
  role = 'radiogroup',
  size = 'md',
  className = '',
  fullWidth = false,
}) {
  const refs = useRef([]);
  const isTablist = role === 'tablist';
  const itemRole = isTablist ? 'tab' : 'radio';
  const enabledIndexes = options.reduce(
    (indexes, option, index) => (option.disabled ? indexes : [...indexes, index]),
    [],
  );
  const activeIndex = options.findIndex((o) => o.value === value);
  const tabIndex = enabledIndexes.includes(activeIndex)
    ? activeIndex
    : (enabledIndexes[0] ?? -1);

  const choose = (index) => {
    if (index == null || index < 0 || index >= options.length) return;
    const option = options[index];
    if (!option || option.disabled) return;
    onChange?.(option.value);
    refs.current[index]?.focus();
  };

  const step = (delta) => {
    if (!enabledIndexes.length) return;
    const here = enabledIndexes.indexOf(activeIndex);
    if (here < 0) {
      choose(delta > 0 ? enabledIndexes[0] : enabledIndexes[enabledIndexes.length - 1]);
      return;
    }
    choose(enabledIndexes[(here + delta + enabledIndexes.length) % enabledIndexes.length]);
  };

  const onKeyDown = (e) => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      e.preventDefault();
      step(1);
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      e.preventDefault();
      step(-1);
    } else if (e.key === 'Home') {
      e.preventDefault();
      choose(enabledIndexes[0]);
    } else if (e.key === 'End') {
      e.preventDefault();
      choose(enabledIndexes[enabledIndexes.length - 1]);
    }
  };

  const pad = size === 'sm' ? 'h-7 px-2.5 text-micro' : 'h-8 px-3 text-fine';

  return (
    <div
      role={role}
      aria-label={ariaLabel}
      aria-orientation="horizontal"
      onKeyDown={onKeyDown}
      className={`inline-flex max-w-full items-center gap-0.5 overflow-x-auto scrollbar-none rounded-full bg-inset p-1 border border-hair/70 ${
        fullWidth ? 'w-full' : ''
      } ${className}`}
    >
      {options.map((opt, i) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            ref={(el) => { refs.current[i] = el; }}
            type="button"
            role={itemRole}
            {...(isTablist
              ? { 'aria-selected': active }
              : { 'aria-checked': active })}
            aria-disabled={opt.disabled || undefined}
            disabled={opt.disabled}
            tabIndex={i === tabIndex ? 0 : -1}
            onClick={() => onChange?.(opt.value)}
            className={`inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-full font-semibold whitespace-nowrap transition-all duration-160 ease-soft focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc ${pad} ${
              fullWidth ? 'flex-1' : ''
            } ${
              opt.disabled
                ? 'cursor-not-allowed text-ink-4'
                : active
                  ? 'bg-card text-ink shadow-e-card'
                  : 'text-ink-3 hover:text-ink hover:bg-card/50'
            }`}
          >
            {opt.icon && <opt.icon className="w-3.5 h-3.5" aria-hidden="true" />}
            <span>{opt.label}</span>
            {opt.count !== undefined && opt.count !== null && (
              <span
                className={`ml-0.5 rounded-full px-1.5 py-px text-micro font-mono tabular-nums ${
                  active ? 'bg-acc-tint text-acc-ink' : 'bg-tile text-ink-4'
                }`}
              >
                {opt.count}
              </span>
            )}
            {opt.dot && (
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  opt.dot === 'ok' ? 'bg-ok' : opt.dot === 'warn' ? 'bg-warn' : opt.dot === 'info' ? 'bg-info' : opt.dot === 'bad' ? 'bg-bad' : opt.dot === 'lilac' ? 'bg-lilac' : opt.dot === 'accent' ? 'bg-acc' : 'bg-ink-4'
                }`}
                aria-hidden="true"
              />
            )}
          </button>
        );
      })}
    </div>
  );
}
