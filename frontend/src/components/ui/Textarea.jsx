import { useId } from 'react';
import Field from './Field';
import { CONTROL_BASE, CONTROL_DISABLED, CONTROL_ERROR, CONTROL_IDLE, describedBy } from './control';

/**
 * Textarea — the multi-line counterpart of Input.
 *
 * 22 files carry their own copy. `autoGrow` matters for the composer-style
 * fields (remarks, announcements, question stems): a fixed box that scrolls
 * internally hides what the user just typed, and the one thing they must be
 * able to see is the whole of their own sentence.
 */
export default function Textarea({
  label,
  hint,
  error,
  className = '',
  wrapperClassName = '',
  autoGrow = false,
  rows = 3,
  id,
  onChange,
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
      <textarea
        id={fieldId}
        rows={rows}
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy(fieldId, { error, hint })}
        onChange={(event) => {
          if (autoGrow) {
            const el = event.target;
            // Reading scrollHeight after resetting height is the only way to
            // measure the content box; do it before the caller's state update
            // so the value the user typed is never delayed behind the reflow.
            el.style.height = 'auto';
            el.style.height = `${el.scrollHeight}px`;
          }
          onChange?.(event);
        }}
        className={`${CONTROL_BASE} ${
          error ? CONTROL_ERROR : CONTROL_IDLE
        } ${CONTROL_DISABLED} resize-y px-3 py-2.5 leading-[1.5] ${
          autoGrow ? 'resize-none overflow-hidden' : ''
        } ${className}`}
        {...props}
      />
    </Field>
  );
}
