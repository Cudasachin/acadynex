import { CircleAlert } from 'lucide-react';

/**
 * Field — the label / control / message stack every boxed control uses.
 *
 * A label that is not bound to its control is invisible to a screen reader and
 * does nothing on click, and an error that only changes the border colour is
 * not perceivable at all. This file exists so both are impossible by
 * construction: every control that renders through here gets `htmlFor`, a
 * `text-bad-ink` message with an id, and the caller gets that id back to wire
 * into `aria-describedby`.
 */
export default function Field({
  htmlFor,
  label,
  required = false,
  hint,
  error,
  className = '',
  children,
}) {
  if (!label && !hint && !error) return children;

  return (
    <div className={className}>
      {label && (
        <label
          htmlFor={htmlFor}
          className="mb-1.5 flex items-baseline gap-1 text-label-sm font-semibold text-ink-2"
        >
          <span className="min-w-0">
            {label}
            {required && (
              <span className="ml-1 text-bad-ink" aria-hidden="true">
                *
              </span>
            )}
          </span>
          {required && <span className="sr-only">(required)</span>}
        </label>
      )}

      {children}

      {error ? (
        <p
          id={`${htmlFor}-error`}
          className="mt-1.5 flex items-start gap-1.5 text-fine leading-snug text-bad-ink"
        >
          <CircleAlert className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
          <span className="min-w-0">{error}</span>
        </p>
      ) : hint ? (
        <p id={`${htmlFor}-hint`} className="mt-1.5 text-fine leading-snug text-ink-3">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
