import { useEffect, useRef } from 'react';

/**
 * Reveal an element when it scrolls into view.
 *
 * The hidden state lives in CSS (`[data-reveal]`), and this hook only ADDS a
 * class — so a browser without IntersectionObserver, a print, or a render
 * that never hydrates leaves the content visible rather than blank. The
 * timeout is a second safety net: anything still hidden after a couple of
 * seconds is revealed anyway, so a section can never be stranded.
 */
export default function useReveal({ threshold = 0.15, fallbackDelay = 2400 } = {}) {
  const ref = useRef(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return undefined;

    const show = () => el.classList.add('is-visible');

    if (typeof IntersectionObserver === 'undefined') {
      show();
      return undefined;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting) {
            entry.target.classList.add('is-visible');
            observer.unobserve(entry.target);
          }
        });
      },
      { threshold, rootMargin: '0px 0px -6% 0px' }
    );

    observer.observe(el);
    const timer = setTimeout(show, fallbackDelay);

    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [threshold, fallbackDelay]);

  return ref;
}
