/**
 * The one recipe every form control is built from.
 *
 * Before this file, a text field, a select and a textarea each carried their
 * own copy of the border/focus/disabled string, and they had drifted: the
 * input used `rounded-xl` (12px, not the 10px control radius), the select used
 * `rounded-xl border-hair`, and three of them disagreed about what focus looks
 * like. Every control now takes these constants so the geometry, the tone step
 * and the whole state matrix are defined once.
 */

/** Geometry + colour shared by every boxed control. */
export const CONTROL_BASE =
  'w-full min-w-0 rounded-ctrl border bg-card text-body-sm text-ink ' +
  'transition-[border-color,box-shadow,background-color] duration-120 ease-soft outline-none';

/** default → hover → focus. A text field needs its ring on `focus`, not
 *  `focus-visible`: a pointer user who clicks into a field still needs to see
 *  which field owns the keyboard. */
export const CONTROL_IDLE =
  'border-hairS hover:border-acc-hair ' +
  'focus:border-acc focus:ring-2 focus:ring-acc/25';

export const CONTROL_ERROR =
  'border-bad hover:border-bad focus:border-bad focus:ring-2 focus:ring-bad/25';

/** A disabled control must read as disabled — tone, not just a cursor. */
export const CONTROL_DISABLED =
  'disabled:cursor-not-allowed disabled:border-hair disabled:bg-inset disabled:text-ink-4 disabled:hover:border-hair';

export const CONTROL_SIZE = {
  sm: 'h-9 px-3 text-fine',
  md: 'h-10 px-3',
  lg: 'h-11 px-3.5',
};

/** The icon-only square button in a card header (C05). */
export const ICON_BTN =
  'grid place-items-center shrink-0 rounded-ctrl border border-hair bg-card text-ink-2 ' +
  'transition-[background-color,color,border-color,box-shadow] duration-120 ease-soft ' +
  'hover:bg-inset hover:text-ink ' +
  'active:scale-[0.98] ' +
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc ' +
  'disabled:cursor-not-allowed disabled:border-hair disabled:bg-inset disabled:text-ink-4 disabled:hover:bg-inset';

export const ICON_BTN_SIZE = {
  sm: 'h-8 w-8',
  md: 'h-9 w-9',
  lg: 'h-11 w-11',
};

export function fieldClass({ tone = 'idle', size = 'md', extra = '' }) {
  return [
    CONTROL_BASE,
    tone === 'error' ? CONTROL_ERROR : CONTROL_IDLE,
    CONTROL_DISABLED,
    CONTROL_SIZE[size] || CONTROL_SIZE.md,
    extra,
  ].join(' ');
}

/** The `aria-describedby` a control carries for a Field's message row. */
export function describedBy(htmlFor, { error, hint } = {}) {
  if (error) return `${htmlFor}-error`;
  if (hint) return `${htmlFor}-hint`;
  return undefined;
}
