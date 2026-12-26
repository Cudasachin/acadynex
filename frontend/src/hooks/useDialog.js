import { useEffect } from 'react';

/**
 * useDialog — the keyboard and focus contract of a dialog, for the surfaces
 * that have not been moved onto `components/Modal` yet.
 *
 * DemoRequestModal, AttendanceRegister's override panel, PaperBuilder's
 * publish sheet and RecordDrawer each wrote their own full-screen overlay and
 * each one got the look right but the behaviour wrong: no `role="dialog"`, no
 * Escape, no focus trap, no scroll lock, and focus left on `<body>` when the
 * panel closed — so a keyboard user tabbing through a list could fall off the
 * page. The visual layer is already on tokens; this is the missing half.
 *
 * `open` + the content node are all it needs. Escape and Tab are handled on
 * the document so they work even when focus has drifted to the scrim.
 */
const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

export default function useDialog({ open, onClose, contentRef }) {
  useEffect(() => {
    if (!open) return undefined;
    const content = contentRef.current;
    if (!content) return undefined;

    const trigger = document.activeElement;
    const focusables = () =>
      Array.from(content.querySelectorAll(FOCUSABLE)).filter((el) => el.offsetParent !== null);

    const initial = content.querySelector('[data-autofocus]') || focusables()[0] || content;
    if (initial === content) content.setAttribute('tabindex', '-1');
    const raf = requestAnimationFrame(() => initial.focus());

    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose?.();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) {
        event.preventDefault();
        content.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || !content.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      } else if (!content.contains(active)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener('keydown', onKeyDown, true);
      if (
        document.activeElement === document.body &&
        trigger &&
        typeof trigger.focus === 'function' &&
        document.contains(trigger)
      ) {
        trigger.focus();
      }
    };
  }, [open, onClose, contentRef]);
}
