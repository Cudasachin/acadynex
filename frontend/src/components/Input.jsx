import { useId, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import Field from './ui/Field';
import { CONTROL_DISABLED, describedBy, fieldClass } from './ui/control';

/**
 * Input — the one text field.
 *
 * It shares `ui/control` with Select and Textarea now, so the three boxed
 * controls have the same radius, height, border tone and focus ring instead
 * of three near-misses of each.
 *
 * Two things the old version could not do: it had no disabled appearance, so
 * a field the user cannot edit looked editable; and the password reveal was
 * `tabIndex={-1}` with no accessible name, so a keyboard user could neither
 * reach it nor tell what it did.
 */
export default function Input({
  label,
  type = 'text',
  error,
  hint,
  size = 'md',
  className = '',
  wrapperClassName = '',
  id,
  ...props
}) {
  const autoId = useId();
  const fieldId = id || autoId;
  const [revealed, setRevealed] = useState(false);
  const isPassword = type === 'password';
  const inputType = isPassword && revealed ? 'text' : type;

  return (
    <Field
      htmlFor={fieldId}
      label={label}
      required={props.required}
      hint={hint}
      error={error}
      className={wrapperClassName}
    >
      <div className="relative">
        <input
          id={fieldId}
          type={inputType}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy(fieldId, { error, hint })}
          className={`${fieldClass({
            tone: error ? 'error' : 'idle',
            size,
            extra: isPassword ? 'pr-11' : '',
          })} ${CONTROL_DISABLED} ${className}`}
          {...props}
        />
        {isPassword && (
          <button
            type="button"
            aria-label={revealed ? 'Hide password' : 'Show password'}
            aria-pressed={revealed}
            onClick={() => setRevealed((value) => !value)}
            className="absolute right-1.5 top-1/2 grid h-8 w-8 -translate-y-1/2 cursor-pointer place-items-center rounded-ctrl text-ink-4 transition-colors duration-120 ease-soft hover:bg-inset hover:text-ink-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
          >
            {revealed ? (
              <EyeOff className="h-4 w-4" aria-hidden="true" />
            ) : (
              <Eye className="h-4 w-4" aria-hidden="true" />
            )}
          </button>
        )}
      </div>
    </Field>
  );
}
