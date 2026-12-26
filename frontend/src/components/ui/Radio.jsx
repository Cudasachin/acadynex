import { useId } from 'react';

/**
 * Radio / RadioGroup — one choice out of several.
 *
 * The group is a real `fieldset` with a `legend`, because a set of radios
 * without an accessible group name is a list of unexplained options: "Week"
 * and "Month" mean nothing until you know the question.
 */
export function Radio({ label, helper, disabled, className = '', id, ...props }) {
  const dot =
    'peer appearance-none h-4.5 w-4.5 shrink-0 rounded-full border bg-card cursor-pointer ' +
    'transition-[background-color,border-color] duration-120 ease-soft ' +
    'border-hairS hover:border-acc-hair ' +
    'checked:border-acc checked:bg-card ' +
    'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc ' +
    'disabled:cursor-not-allowed disabled:border-hair disabled:bg-inset disabled:hover:border-hair';

  return (
    <label
      className={`group inline-flex items-start gap-2.5 text-body-sm select-none ${
        disabled ? 'cursor-not-allowed text-ink-4' : 'cursor-pointer text-ink'
      } ${className}`}
    >
      <span className="relative mt-px grid shrink-0 place-items-center">
        <input
          type="radio"
          id={id}
          disabled={disabled}
          className={dot}
          {...props}
        />
        <span
          className="pointer-events-none absolute h-2 w-2 rounded-full bg-acc opacity-0 peer-checked:opacity-100"
          aria-hidden="true"
        />
      </span>
      {label && (
        <span className="min-w-0">
          <span className="font-medium leading-[1.45]">{label}</span>
          {helper && <span className="mt-0.5 block text-fine font-normal text-ink-3">{helper}</span>}
        </span>
      )}
    </label>
  );
}

export default function RadioGroup({
  label,
  name,
  value,
  onChange,
  options = [],
  direction = 'row',
  error,
  className = '',
  id,
}) {
  const autoId = useId();
  const groupId = id || autoId;

  return (
    <fieldset id={groupId} className={className}>
      {label && (
        <legend className="mb-2 text-label-sm font-semibold text-ink-2">{label}</legend>
      )}
      <div
        className={`flex gap-x-5 gap-y-2.5 ${
          direction === 'column' ? 'flex-col' : 'flex-row flex-wrap'
        }`}
      >
        {options.map((option, index) => {
          const item = option?.value !== undefined ? option : { value: option, label: option };
          return (
            <Radio
              key={String(item.value)}
              name={name}
              value={item.value}
              checked={value === item.value}
              onChange={() => onChange?.(item.value)}
              label={item.label}
              helper={item.helper}
              disabled={item.disabled}
              id={`${groupId}-${index}`}
            />
          );
        })}
      </div>
      {error && (
        <p className="mt-1.5 text-fine text-bad-ink" role="status">
          {error}
        </p>
      )}
    </fieldset>
  );
}
