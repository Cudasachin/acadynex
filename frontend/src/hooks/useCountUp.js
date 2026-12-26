import { useState, useEffect, useRef } from 'react';

/**
 * useCountUp — Soft Precision v3.0 (§9 / §12) smooth tabular numeral count-up hook.
 * Respects `prefers-reduced-motion: reduce` by jumping immediately to targetValue.
 *
 * @param {number} targetValue - The numeric value to animate towards
 * @param {number} [durationMs=420] - Animation duration in milliseconds
 * @returns {number} Current animated numeric value
 */
export function useCountUp(targetValue, durationMs = 420) {
  const numericTarget = Number(targetValue);
  const isValidNumber = Number.isFinite(numericTarget);
  const decimals =
    isValidNumber && !Number.isInteger(numericTarget)
      ? Math.min(2, (String(numericTarget).split('.')[1] || '').length)
      : 0;

  const prefersReducedMotion =
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  // Hidden tabs pause requestAnimationFrame, so an animated counter would sit
  // at 0 in a background/full-page render. Show the settled value instead.
  const isHidden =
    typeof document !== 'undefined' && document.visibilityState === 'hidden';

  const [value, setValue] = useState(() => {
    if (!isValidNumber) return 0;
    if (prefersReducedMotion || isHidden || durationMs <= 0) return numericTarget;
    return 0;
  });

  const prevValueRef = useRef(0);

  useEffect(() => {
    if (!isValidNumber || prefersReducedMotion || isHidden || durationMs <= 0) {
      prevValueRef.current = isValidNumber ? numericTarget : 0;
      return undefined;
    }

    const startValue = prevValueRef.current;
    const delta = numericTarget - startValue;
    if (delta === 0) {
      return undefined;
    }

    let rafId = null;
    let startTime = null;

    const step = (timestamp) => {
      if (startTime === null) startTime = timestamp;
      const elapsed = timestamp - startTime;
      const progress = Math.min(1, elapsed / durationMs);
      // Soft Precision cubic-bezier(.2, 0, 0, 1) approximation
      const eased = 1 - Math.pow(1 - progress, 3);
      const current = startValue + delta * eased;

      if (progress < 1) {
        const formatted =
          decimals > 0
            ? Number(current.toFixed(decimals))
            : Math.round(current);
        setValue(formatted);
        rafId = window.requestAnimationFrame(step);
      } else {
        setValue(numericTarget);
        prevValueRef.current = numericTarget;
      }
    };

    rafId = window.requestAnimationFrame(step);

    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [numericTarget, isValidNumber, prefersReducedMotion, isHidden, durationMs, decimals]);

  if (!isValidNumber) return 0;
  if (prefersReducedMotion || isHidden || durationMs <= 0) return numericTarget;
  return value;
}

export default useCountUp;
