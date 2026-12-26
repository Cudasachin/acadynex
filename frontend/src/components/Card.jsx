/**
 * Card — §4.6 anatomy.
 * Slots: icon + title + sub (header) · controls (header right) · children (body) ·
 * footer (tint strip) · slices (hairline-divided stat cells).
 * Legacy usage `<Card className="…">{children}</Card>` keeps its exact behavior.
 */
/**
 * Slice bands by count. Every string is written out in full: these used to be
 * composed as `grid-cols-${n}`, and Tailwind only emits a utility it can see
 * literally in the source, so the composition produced a band with no columns
 * at all and no build error to say so.
 *
 * Four or six cells across a 360px phone is not a band, it is nine characters
 * per cell, so the wide bands wrap to two columns and only spread out at sm.
 */
const SLICE_GRID = {
  1: 'grid grid-cols-1',
  2: 'grid grid-cols-2',
  3: 'grid grid-cols-1 sm:grid-cols-3',
  4: 'grid grid-cols-2 sm:grid-cols-4',
  5: 'grid grid-cols-2 sm:grid-cols-5',
  6: 'grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6',
};

function sliceGrid(slices) {
  const count = Array.isArray(slices) ? slices.length : 1;
  return `${SLICE_GRID[count] || 'grid grid-cols-2 sm:grid-cols-4'}`;
}

export default function Card({
  children,
  className = '',
  hover = false,
  depth = 'base',
  icon: Icon,
  title,
  sub,
  controls,
  footer,
  slices,
  padded = true,
  ...props
}) {
  const hasHeader = Boolean(title || controls);
  const hoverStyles = hover
    ? 'transition-all duration-200 ease-soft hover:shadow-e-pill hover:-translate-y-px'
    : 'transition-colors duration-200';
  // Depth picks ONE surface treatment, never two competing shadows: a raised
  // card for the primary surface of a view, a softer recessed one for the
  // secondary rail. Defaults to the existing card elevation.
  const surfaceStyles =
    depth === 'raised'
      ? 'bg-card border-hairS shadow-e-pill'
      : depth === 'inset'
        ? 'bg-slab border-hair shadow-none'
        : 'bg-card border-hair shadow-e-card';

  const hasStructure = Boolean(hasHeader || slices != null || footer != null);
  const hasExplicitPadding = /\b!?p[xytrbl]?-\d|\b!?p-\[/.test(className);
  const hasZeroPadding = /\b!?p-0\b/.test(className);

  if (!hasStructure) {
    const basePadding = padded && !hasExplicitPadding ? 'p-4 sm:p-5' : '';
    return (
      <section
        className={`rounded-card border ${surfaceStyles} ${hoverStyles} ${basePadding} ${className}`.trim()}
        {...props}
      >
        {children}
      </section>
    );
  }

  const bodyPadding = !padded || hasZeroPadding
    ? ''
    : hasHeader
      ? 'px-6 pb-5'
      : hasExplicitPadding
        ? ''
        : 'p-4 sm:p-5';

  return (
    <section
      className={`rounded-card border ${surfaceStyles} ${hoverStyles} ${className}`.trim()}
      {...props}
    >
      {hasHeader && (
        <header className="flex items-start justify-between gap-3 px-6 pt-5 pb-4">
          <div className="flex items-center gap-3 min-w-0">
            {Icon && (
              <span className="grid h-7 w-7 shrink-0 place-items-center overflow-hidden rounded-chip bg-acc-tint text-acc">
                <Icon className="h-4 w-4" />
              </span>
            )}
            <div className="min-w-0">
              {title && <h3 className="truncate text-h5 font-semibold text-ink">{title}</h3>}
              {sub && <p className="mt-0.5 truncate text-label-sm text-ink-3">{sub}</p>}
            </div>
          </div>
          {controls && <div className="flex items-center gap-2 shrink-0">{controls}</div>}
        </header>
      )}

      {children != null && (
        <div className={bodyPadding}>
          {children}
        </div>
      )}

      {slices != null && (
        <div className={sliceGrid(slices)}>
          {Array.isArray(slices)
            ? slices.map((slice, index) => (
                <div
                  key={slice?.key ?? index}
                  className="min-w-0 border-t border-hair sm:border-t-0 sm:border-l sm:first:border-l-0"
                >
                  {slice}
                </div>
              ))
            : slices}
        </div>
      )}

      {footer != null && (
        <footer className="bg-inset border-t border-hair rounded-b-card px-6 py-3 flex items-center justify-between gap-3">
          {footer}
        </footer>
      )}
    </section>
  );
}
