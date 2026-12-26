import { useId } from 'react';
import { ChevronDown } from 'lucide-react';
import Field from './Field';
import { CONTROL_DISABLED, describedBy, fieldClass } from './control';

/**
 * Select — the boxed dropdown every filter and form field should use.
 *
 * There are 32 files that currently write a bare `<select>` and style it with
 * whatever radius, border and focus string the author had on hand, which is
 * how one product ended up with a dozen different dropdowns.
 *
 * The element stays a native `<select>` on purpose. A hand-rolled listbox
 * would have to re-implement type-ahead, the arrow-key model, and — on Android
 * and iOS — the platform picker, which is far better at choosing one of 200
 * students than any popover. Only the chrome is ours; the behaviour is the
 * browser's, and that is the accessible choice, not the lazy one.
 */
export default function Select({
  label,
  hint,
  error,
  size = 'md',
  className = '',
  wrapperClassName = '',
  options,
  placeholder,
  children,
  id,
  ...props
}) {
  const autoId = useId();
  const fieldId = id || autoId;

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
        <select
          id={fieldId}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy(fieldId, { error, hint })}
          className={`${fieldClass({
            tone: error ? 'error' : 'idle',
            size,
            extra: 'appearance-none pr-10 cursor-pointer',
          })} ${CONTROL_DISABLED} ${className}`}
          {...props}
        >
          {placeholder != null && (
            <option value="" disabled>
              {placeholder}
            </option>
          )}
          {options
            ? options.map((option) => {
                const value = option?.value ?? option;
                const text = option?.label ?? option;
                return (
                  <option key={String(value)} value={value} disabled={option?.disabled}>
                    {text}
                  </option>
                );
              })
            : children}
        </select>
        <ChevronDown
          className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-3"
          aria-hidden="true"
        />
      </div>
    </Field>
  );
}
