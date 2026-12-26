import { ACADYNEX_MARK_PATHS, ACADYNEX_MARK_VIEWBOX } from '../brand/markPath';

const SIZES = {
  xs: { box: 'h-6 w-6', ring: '-inset-1', gap: 'gap-1.5', label: 'text-[9px]' },
  sm: { box: 'h-9 w-9', ring: '-inset-1.5', gap: 'gap-2', label: 'text-[10px]' },
  md: { box: 'h-12 w-12', ring: '-inset-2', gap: 'gap-3', label: 'text-xs' },
  lg: { box: 'h-16 w-16', ring: '-inset-2.5', gap: 'gap-3.5', label: 'text-xs' },
};

export default function AcadynexLoader({
  size = 'md',
  label = 'Loading…',
  className = '',
  tone = 'auto',
}) {
  const sizing = SIZES[size] || SIZES.md;
  const color = tone === 'onDark' ? 'text-white' : tone === 'onAccent' ? 'text-on-acc' : 'text-acc';

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={label || 'Loading'}
      className={`flex flex-col items-center ${sizing.gap} ${color} ${className}`.trim()}
    >
      <span className={`relative inline-flex items-center justify-center ${sizing.box}`}>
        <span
          aria-hidden="true"
          className={`absolute ${sizing.ring} rounded-full border border-current opacity-10`}
        />
        <span
          aria-hidden="true"
          className={`absolute ${sizing.ring} rounded-full border border-transparent border-t-current opacity-60 motion-safe:animate-spin`}
          style={{ animationDuration: '3.2s' }}
        />
        <svg
          viewBox={ACADYNEX_MARK_VIEWBOX}
          aria-hidden="true"
          className={`${sizing.box} motion-safe:animate-mark-breathe`}
          style={{ animationDuration: '3.6s' }}
        >
          {ACADYNEX_MARK_PATHS.map((d, index) => (
            <path key={index} d={d} fill="currentColor" fillRule="nonzero" />
          ))}
        </svg>
      </span>
      {label ? (
        <span className={`font-sans opacity-70 ${sizing.label}`}>{label}</span>
      ) : null}
    </div>
  );
}
