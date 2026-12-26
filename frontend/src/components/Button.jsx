import { Loader2 } from 'lucide-react';

/**
 * Button — C04, with the whole state matrix on it.
 *
 * Three fixes beyond the colours:
 *
 * · `disabled` no longer sets `pointer-events: none`. A native disabled
 *   button already refuses clicks; killing pointer events only made the
 *   control unreachable to hover, so every "why can't I press this?" tooltip
 *   — several in the demo-request board — was silently undeliverable.
 * · Below 640px every size is at least 44px tall (§13 touch minimum). The
 *   largest size was 44px before and the smallest 32px, which meant the
 *   product's own primary actions were the hardest thing to hit on a phone.
 * · `loading` is a real state: the label is kept (so the button does not
 *   change width when the request starts), a spinner replaces the icon, and
 *   the control is disabled so a double-click cannot create two batches.
 */

const BASE =
  'inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-ctrl ' +
  'font-semibold select-none cursor-pointer ' +
  'transition-[background-color,color,border-color,box-shadow,transform,opacity] duration-160 ease-soft ' +
  'active:scale-[0.98] ' +
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc ' +
  'disabled:cursor-not-allowed disabled:opacity-50 ' +
  'max-sm:min-h-11';

const VARIANTS = {
  primary: 'bg-acc text-on-acc shadow-e-pill hover:bg-acc-ink',
  secondary: 'border border-hair bg-card text-ink-2 shadow-e-card hover:bg-inset hover:text-ink',
  outline: 'border border-hairS text-ink-2 hover:bg-inset hover:text-ink',
  ghost: 'text-acc-ink hover:bg-acc-tint',
  // The filled semantic buttons take the `on-*` ink, not white: white on
  // #12B76A is 2.6:1 and on #F79009 is 2.4:1 — a failing label on the two
  // buttons that confirm money and deletions.
  success: 'bg-ok text-on-ok shadow-e-pill hover:brightness-95',
  danger: 'bg-bad text-on-bad shadow-e-pill hover:brightness-95',
  warn: 'bg-warn text-on-warn shadow-e-pill hover:brightness-95',
  // On the dark stage of the marketing page the accent fill disappears, so
  // the fill is the light brand surface and the ring is white.
  inverse: 'bg-brand-light text-stage shadow-e-pill hover:opacity-90 focus-visible:outline-white',
  'stage-ghost':
    'border border-stage-hair-2 text-stage-ink hover:bg-white/10 focus-visible:outline-white',
};

const SIZES = {
  xs: 'h-8 px-3 text-micro',
  sm: 'h-9 px-4 text-label-sm',
  md: 'h-10 px-5 text-body-sm',
  lg: 'h-11 px-6 text-body-lg',
};

export default function Button({
  children,
  variant = 'primary',
  size = 'md',
  loading = false,
  className = '',
  disabled,
  ...props
}) {
  const style = VARIANTS[variant] || VARIANTS.primary;

  return (
    <button
      className={`${BASE} ${style} ${SIZES[size] || SIZES.md} ${className}`}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      {...props}
    >
      {loading && <Loader2 className="h-4 w-4 shrink-0 animate-spin" aria-hidden="true" />}
      {children}
    </button>
  );
}
