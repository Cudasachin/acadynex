import { useEffect, useRef } from 'react';

/**
 * Section — the shell every chapter of the marketing page is built from.
 *
 * One vertical cadence (`--section-y`), one gutter (`--shell-pad`) and one
 * measure (`--shell-max`, with a wider variant for the product-film
 * chapters). A section carries only its top padding on the plain canvas, so
 * the gap between two chapters is one value rather than the sum of two. A
 * tinted band adds its own bottom padding, because its colour has to close
 * around its content before the canvas resumes.
 *
 * `tone`:
 *   canvas — the plain page field
 *   slab   — a quiet tonal band for a change of rhythm
 *   stage  — the deep navy field (the closing call to action)
 */
export default function Section({
  as: Tag = 'section',
  id,
  tone = 'canvas',
  wide = false,
  size = 'lg',
  className = '',
  containerClassName = '',
  children,
  ...rest
}) {
  const shellRef = useRef(null);

  useEffect(() => {
    if (!shellRef.current || !window.IntersectionObserver || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return undefined;
    const elements = Array.from(shellRef.current.children).filter((element) =>
      !element.matches('.fixed, [aria-hidden="true"]') && !element.querySelector('[role="dialog"]')
    );
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('chapter-arrived');
        observer.unobserve(entry.target);
      });
    }, { threshold: 0.08 });
    elements.forEach((element) => observer.observe(element));
    return () => observer.disconnect();
  }, []);

  const toneClass =
    tone === 'stage'
      ? 'stage-surface text-stage-ink'
      : tone === 'slab'
        ? 'bg-slab text-ink'
        : 'bg-transparent text-ink';

  const padClass = size === 'sm' ? 'pt-[var(--section-y-sm)]' : 'pt-[var(--section-y)]';
  const padBottom =
    tone === 'canvas'
      ? ''
      : size === 'sm'
        ? 'pb-[var(--section-y-sm)]'
        : 'pb-[var(--section-y)]';

  const widthClass = wide ? 'max-w-[var(--shell-max-wide)]' : 'max-w-shell';

  return (
    <Tag
      id={id}
      className={`relative w-full scroll-mt-24 ${toneClass} ${padClass} ${padBottom} ${className}`.trim()}
      {...rest}
    >
      <div ref={shellRef} className={`mx-auto w-full ${widthClass} px-[var(--shell-pad)] ${containerClassName}`.trim()}>
        {children}
      </div>
    </Tag>
  );
}
