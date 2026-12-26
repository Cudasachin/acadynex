import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

/**
 * Tooltip — the white multi-row popover (C24), reachable by keyboard.
 *
 * The product's tooltips were `title=""` attributes and `group-hover` spans.
 * A `title` is not stylable, is not shown on touch, and cannot be read by a
 * keyboard user who tabs onto the control — and several of the destructive
 * caveats ("this mints a fresh code") were only ever in a `title`. This one
 * opens on hover AND focus, closes on Escape, and points `aria-describedby`
 * at the text so a screen reader says it too.
 *
 * Portalled for the same reason Menu is: an absolutely positioned bubble
 * inside an `overflow-hidden` scroll zone is a bubble that gets cut off.
 */
export default function Tooltip({
  label,
  children,
  side = 'top',
  delay = 120,
  className = '',
  disabled,
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);
  const anchorRef = useRef(null);
  const bubbleRef = useRef(null);
  const timer = useRef(null);
  const tipId = useId();

  const show = useCallback(() => {
    if (disabled || !label) return;
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(true), delay);
  }, [delay, disabled, label]);

  const hide = useCallback(() => {
    clearTimeout(timer.current);
    setOpen(false);
  }, []);

  useEffect(() => () => clearTimeout(timer.current), []);

  useEffect(() => {
    if (!open) return;
    const el = anchorRef.current;
    const bubble = bubbleRef.current;
    if (!el || !bubble) return;
    const a = el.getBoundingClientRect();
    const b = bubble.getBoundingClientRect();
    const gap = 8;
    let top = side === 'bottom' ? a.bottom + gap : a.top - b.height - gap;
    let left = a.left + a.width / 2 - b.width / 2;
    // Keep the bubble inside the viewport instead of letting it hang off the
    // edge of the screen — the usual way a tooltip "overflows the UI".
    left = Math.min(Math.max(left, 8), window.innerWidth - b.width - 8);
    if (top < 8) {
      top = a.bottom + gap;
    } else if (top + b.height > window.innerHeight - 8) {
      top = a.top - b.height - gap;
    }
    setPos({ top, left });
  }, [open, side]);

  const onKey = (event) => {
    if (event.key === 'Escape') hide();
  };

  useEffect(() => {
    if (!open) return;
    window.addEventListener('scroll', hide, true);
    return () => window.removeEventListener('scroll', hide, true);
  }, [open, hide]);

  if (!label || disabled) return children;

  // The ref and the listeners live on a wrapper, not on the cloned child:
  // passing a ref through cloneElement reads it during render, which React
  // forbids. Hover and focus bubble from the real control up to the wrapper,
  // so the behaviour is identical and the child stays whatever it was.
  const anchorProps = {
    onMouseEnter: show,
    onMouseLeave: hide,
    onFocus: show,
    onBlur: hide,
    onKeyDown: onKey,
  };

  const anchor = (
    <span
      ref={anchorRef}
      className="inline-flex"
      aria-describedby={open ? tipId : undefined}
      {...anchorProps}
    >
      {children}
    </span>
  );

  return (
    <>
      {anchor}
      {open &&
        createPortal(
          <div
            ref={bubbleRef}
            id={tipId}
            role="tooltip"
            style={{ top: pos?.top ?? -9999, left: pos?.left ?? -9999 }}
            className={`app-shell fixed z-popover max-w-xs rounded-ctrl border border-hair bg-card px-2.5 py-1.5 text-fine leading-snug text-ink shadow-e-pill ${
              pos ? '' : 'invisible'
            } ${className}`}
          >
            {label}
          </div>,
          document.body,
        )}
    </>
  );
}
