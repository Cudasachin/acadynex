import { useEffect, useRef, useState } from 'react';
import { useCountUp } from '../../hooks/useCountUp';

/**
 * Counts from 0 to `value` once the number scrolls into view. The hook already
 * jumps straight to the target under reduced motion.
 */
export default function CountUpOnView({
  value,
  prefix = '',
  suffix = '',
  duration = 1300,
  className = '',
}) {
  const ref = useRef(null);
  // A hidden tab (or a browser without IntersectionObserver) cannot animate;
  // start settled so a background/full-page render never shows zeroes.
  const [active, setActive] = useState(
    () =>
      typeof document !== 'undefined' &&
      (document.visibilityState === 'hidden' || typeof IntersectionObserver === 'undefined'),
  );

  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;
    if (typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          setActive(true);
          observer.disconnect();
        }
      },
      // Start a little before the band enters the viewport so the count is
      // still visibly running when it arrives.
      { threshold: 0.2, rootMargin: '0px 0px 55% 0px' },
    );
    observer.observe(el);
    // Safety net: a full-page render (screenshot, print, deep link) must never
    // leave the number at zero because it never "scrolled into view".
    const fallback = setTimeout(() => setActive(true), 2400);
    return () => {
      clearTimeout(fallback);
      observer.disconnect();
    };
  }, []);

  const current = useCountUp(active ? value : 0, duration);

  return (
    <span ref={ref} className={`tabular-nums ${className}`.trim()}>
      {prefix}
      {Math.round(current)}
      {suffix}
    </span>
  );
}
