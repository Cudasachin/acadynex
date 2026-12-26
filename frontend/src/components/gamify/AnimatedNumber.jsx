import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)';

function prefersReducedMotion() {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia(REDUCED_MOTION_QUERY).matches;
}

function subscribeReducedMotion(onChange) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  const query = window.matchMedia(REDUCED_MOTION_QUERY);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

function getReducedMotionSnapshot() {
  return prefersReducedMotion();
}

function getReducedMotionServerSnapshot() {
  return false;
}

/**
 * Counts up to `value` over ~600ms. Values keep tabular numerals so a KPI
 * never shifts the layout while it counts. Under `prefers-reduced-motion`
 * the final value is rendered immediately.
 *
 * Props: value, decimals, prefix, suffix, className, duration.
 */
export default function AnimatedNumber({
  value = 0,
  decimals = 0,
  prefix = '',
  suffix = '',
  className = '',
  duration = 600,
}) {
  const numericValue = Number(value);
  const target = Number.isFinite(numericValue) ? numericValue : 0;
  const fractionDigits = Math.max(0, Math.min(6, Math.floor(Number(decimals) || 0)));
  const reducedMotion = useSyncExternalStore(
    subscribeReducedMotion,
    getReducedMotionSnapshot,
    getReducedMotionServerSnapshot
  );

  // Start from zero on a normal visit so the count-up reads as motion; a
  // reduced-motion visitor sees the real number on the very first paint.
  const [display, setDisplay] = useState(() => (prefersReducedMotion() ? target : 0));
  const displayRef = useRef(display);

  useEffect(() => {
    if (reducedMotion) return undefined;

    const from = displayRef.current;
    const delta = target - from;
    if (Math.abs(delta) < 0.000001) {
      displayRef.current = target;
      return undefined;
    }

    const runFor = Math.max(1, Number(duration) || 600);
    let frame = 0;
    let startedAt = null;

    const tick = (now) => {
      if (startedAt === null) startedAt = now;
      const progress = Math.min(1, (now - startedAt) / runFor);
      // ease-out-cubic: quick start, calm landing.
      const eased = 1 - (1 - progress) ** 3;
      const next = from + delta * eased;
      displayRef.current = next;
      setDisplay(next);
      if (progress < 1) {
        frame = requestAnimationFrame(tick);
      } else {
        displayRef.current = target;
        setDisplay(target);
      }
    };

    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [target, duration, reducedMotion]);

  const shown = reducedMotion ? target : display;
  const text = shown.toLocaleString('en-IN', {
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  });

  return (
    <span className={`tabular-nums ${className}`.trim()}>
      {prefix}{text}{suffix}
    </span>
  );
}
