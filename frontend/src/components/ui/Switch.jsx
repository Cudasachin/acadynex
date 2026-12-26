/**
 * Switch — an on/off that can be read at a glance and hit with a thumb.
 *
 * The product had no switch at all, so settings that mean "on/off" were
 * checkboxes, and the few drawn as switches were divs with an onClick — a
 * control a keyboard cannot reach and a reader cannot name. This is a real
 * checkbox carrying `role="switch"`, so Space toggles it, the state is
 * announced, and the browser keeps it in the form.
 *
 * Geometry: a 44×24 track (44 is the touch minimum, §13) with a 16px thumb at
 * a 4px inset, so it travels exactly 20px — `translate-x-5`, not a magic
 * number.
 */
export default function Switch({
  label,
  helper,
  checked = false,
  disabled,
  className = '',
  id,
  ...props
}) {
  return (
    <label
      className={`inline-flex items-start gap-3 select-none ${
        disabled ? 'cursor-not-allowed' : 'cursor-pointer'
      } ${className}`}
    >
      <span className="relative inline-flex shrink-0 items-center">
        <input
          type="checkbox"
          role="switch"
          id={id}
          checked={checked}
          disabled={disabled}
          className="peer absolute inset-0 z-card-inner h-full w-full cursor-inherit opacity-0"
          {...props}
        />
        <span
          className={`flex h-6 w-11 items-center rounded-full border p-1 transition-colors duration-160 ease-soft ${
            checked ? 'border-acc bg-acc' : 'border-hairS bg-tiledeep'
          } peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-acc`}
          aria-hidden="true"
        >
          <span
            className={`h-4 w-4 rounded-full bg-card shadow-e-pill transition-transform duration-160 ease-soft ${
              checked ? 'translate-x-5' : 'translate-x-0'
            }`}
          />
        </span>
      </span>

      {(label || helper) && (
        <span className={`min-w-0 ${disabled ? 'text-ink-4' : 'text-ink'}`}>
          {label && (
            <span className="block text-body-sm font-medium leading-[1.45]">{label}</span>
          )}
          {helper && (
            <span className="mt-0.5 block text-fine leading-snug text-ink-3">{helper}</span>
          )}
        </span>
      )}

      {disabled && <span className="sr-only"> (disabled)</span>}
    </label>
  );
}
