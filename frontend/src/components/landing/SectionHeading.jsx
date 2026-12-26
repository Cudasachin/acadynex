/**
 * SectionHeading — the opening statement of a chapter.
 *
 * Sentence case, normal tracking, one weight. The page keeps its single
 * display voice (the uppercase hero) for the promise only; every chapter
 * after it is spoken in this quieter editorial register, so the hierarchy
 * comes from size and placement rather than from repeated caps.
 */
export default function SectionHeading({
  title,
  lede,
  align = 'left',
  tone = 'ink',
  size = 'md',
  className = '',
  children,
  ...rest
}) {
  const isStage = tone === 'stage';
  const centered = align === 'center';

  const titleSize =
    size === 'lg'
      ? 'text-[clamp(2rem,3.6vw,3rem)]'
      : 'text-[clamp(1.7rem,2.9vw,2.4rem)]';

  return (
    <div
      className={`${centered ? 'mx-auto max-w-3xl text-center' : ''} ${className}`.trim()}
      {...rest}
    >
      {title && (
        <h2
          className={`font-display font-semibold ${titleSize} leading-[1.08] tracking-[-0.02em] ${
            isStage ? 'text-stage-ink' : 'text-ink'
          }`}
        >
          {title}
        </h2>
      )}

      {lede && (
        <p
          className={`mt-5 max-w-2xl text-base leading-relaxed sm:text-lg ${
            isStage ? 'text-stage-ink-2' : 'text-ink-2'
          } ${centered ? 'mx-auto' : ''}`.trim()}
        >
          {lede}
        </p>
      )}

      {children}
    </div>
  );
}
