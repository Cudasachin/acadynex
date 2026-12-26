import { useEffect, useRef } from 'react';
import { Check, Minus } from 'lucide-react';

/**
 * Checkbox — the ticked box, with the states the browser one never had.
 *
 * Most of the product's checkboxes were bare `<input type="checkbox">`, so
 * they rendered as the operating system's own control: a white square in the
 * dark theme, ~13px tall, no focus ring matching anything else, and no
 * indeterminate state at all on the bulk-select headers. `appearance-none`
 * keeps it a real checkbox — the role, the keyboard, the form value and the
 * label association all stay the browser's.
 *
 * `indeterminate` is a DOM property, not an attribute, so it has to be set on
 * the node after every render.
 */
export default function Checkbox({
  label,
  helper,
  error,
  indeterminate = false,
  className = '',
  id,
  disabled,
  ...props
}) {
  const nodeRef = useRef(null);

  useEffect(() => {
    if (nodeRef.current) nodeRef.current.indeterminate = Boolean(indeterminate);
  }, [indeterminate]);

  const box =
    'peer appearance-none h-4.5 w-4.5 shrink-0 rounded-seg border bg-card ' +
    'cursor-pointer transition-[background-color,border-color,box-shadow] duration-120 ease-soft ' +
    'border-hairS hover:border-acc-hair ' +
    'checked:border-acc checked:bg-acc ' +
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc ' +
    (error ? 'border-bad checked:border-bad-ink checked:bg-bad ' : '') +
    'disabled:cursor-not-allowed disabled:border-hair disabled:bg-inset disabled:hover:border-hair';

  return (
    <label
      className={`group inline-flex items-start gap-2.5 text-body-sm select-none ${
        disabled ? 'cursor-not-allowed text-ink-4' : 'cursor-pointer text-ink'
      } ${className}`}
    >
      <span className="relative mt-px grid shrink-0 place-items-center">
        <input
          type="checkbox"
          id={id}
          disabled={disabled}
          aria-invalid={error ? true : undefined}
          ref={nodeRef}
          className={box}
          {...props}
        />
        <Check
          className="pointer-events-none absolute h-3 w-3 text-on-acc opacity-0 peer-checked:opacity-100 peer-indeterminate:opacity-0"
          strokeWidth={3}
          aria-hidden="true"
        />
        <Minus
          className="pointer-events-none absolute h-3 w-3 text-on-acc opacity-0 peer-indeterminate:opacity-100"
          strokeWidth={3}
          aria-hidden="true"
        />
      </span>

      {(label || helper || error) && (
        <span className="min-w-0">
          {label && <span className="font-medium leading-[1.45]">{label}</span>}
          {helper && <span className="mt-0.5 block text-fine font-normal text-ink-3">{helper}</span>}
          {error && <span className="mt-0.5 block text-fine font-normal text-bad-ink">{error}</span>}
        </span>
      )}
    </label>
  );
}
