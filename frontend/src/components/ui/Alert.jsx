import { CircleAlert, CircleCheck, CircleSlash, Info, TriangleAlert } from 'lucide-react';

/**
 * Alert — the inline message band (C50).
 *
 * Until now every page wrote its own: `bg-warn-tint border-warn-hair text-warn-ink`
 * in one place, `bg-bad-tint` in another, and a bare `<p>` where a warning
 * should have been. Raw Tailwind palette colours do not follow the theme, so
 * half of the product's warnings were unreadable in dark mode — and a message
 * nobody can read is not a designed state, it is a missing one.
 *
 * `tone` uses the semantic token names (ok/warn/bad/info/accent/neutral), the
 * same vocabulary Badge, Progress and the data cells use.
 */
const TONE = {
  info: {
    Icon: Info,
    box: 'bg-info-tint text-info-ink border-info-hair',
    icon: 'text-info',
  },
  ok: {
    Icon: CircleCheck,
    box: 'bg-ok-tint text-ok-ink border-ok-hair',
    icon: 'text-ok',
  },
  warn: {
    Icon: TriangleAlert,
    box: 'bg-warn-tint text-warn-ink border-warn-hair',
    icon: 'text-warn',
  },
  bad: {
    Icon: CircleSlash,
    box: 'bg-bad-tint text-bad-ink border-bad-hair',
    icon: 'text-bad',
  },
  accent: {
    Icon: Info,
    box: 'bg-acc-tint text-acc-ink border-acc-hair',
    icon: 'text-acc',
  },
  neutral: {
    Icon: Info,
    box: 'bg-inset text-ink-2 border-hair',
    icon: 'text-ink-3',
  },
};

export default function Alert({
  tone = 'info',
  title,
  children,
  icon: IconOverride,
  action,
  onDismiss,
  className = '',
  ...props
}) {
  const t = TONE[tone] || TONE.info;
  const Icon = IconOverride || t.Icon;
  const body = children ?? title;

  return (
    <div
      role={tone === 'bad' ? 'alert' : 'status'}
      className={`flex items-start gap-3 rounded-inner border px-4 py-3 text-body-sm ${t.box} ${className}`}
      {...props}
    >
      <Icon className={`mt-0.5 h-4.5 w-4.5 shrink-0 ${t.icon}`} aria-hidden="true" />
      <div className="min-w-0 flex-1">
        {title && children ? (
          <>
            <p className="font-semibold leading-[1.45]">{title}</p>
            <div className="mt-0.5 leading-[1.5] opacity-90">{children}</div>
          </>
        ) : (
          <p className="leading-[1.5]">{body}</p>
        )}
      </div>
      {action && <div className="flex shrink-0 items-center gap-2 pt-0.5">{action}</div>}
      {onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss"
          className="-mr-1 -mt-1 grid h-8 w-8 shrink-0 place-items-center rounded-ctrl opacity-60 transition-opacity duration-120 hover:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
        >
          <CircleSlash className="h-4 w-4" aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
