import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import Button from './Button';

/**
 * Modal — the one dialog surface.
 *
 * Four things were wrong with the last version and every one of them was
 * visible to a user:
 *
 * 1. It rendered inside the React subtree that opened it. A `fixed` panel under
 *    an ancestor carrying a `transform` (every hover-lifted card) is no longer
 *    fixed to the viewport — it is fixed to that ancestor — and an
 *    `overflow-hidden` scroll zone clips it. It now portals to `document.body`.
 * 2. Every open dialog listened for Escape on `window`, so pressing Escape in
 *    a sub-modal closed the parent underneath it. There is a stack now and
 *    only the topmost dialog answers.
 * 3. Closing set `document.body.style.overflow = ''`, so the inner of two
 *    stacked dialogs unlocked page scroll while the outer was still open, and
 *    dropping the scrollbar slid the page sideways under an open dialog —
 *    content moving mid-read. Locking is ref-counted and the lost gutter is
 *    compensated.
 * 4. It always closed. A backdrop click or an Escape discarded whatever had
 *    been typed, at roughly forty call sites. A dialog that knows it holds
 *    unsaved work (`dirty`) now asks first.
 *
 * Props: open, onClose, title, subtitle, size, footer, hideClose, dirty,
 * dismissable, labelledBy, className, children.
 */

const FOCUSABLE = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/** Open dialogs, innermost last. Only the top one answers Escape. */
const stack = [];
let scrollLocks = 0;

const SIZES = {
  sm: 'max-w-sm',
  md: 'max-w-lg',
  lg: 'max-w-2xl',
  xl: 'max-w-4xl',
  '2xl': 'max-w-5xl',
  full: 'max-w-[calc(100vw-1.5rem)]',
};

export default function Modal({
  open: openProp,
  isOpen,
  onClose,
  title,
  subtitle,
  size = 'md',
  children,
  footer,
  hideClose = false,
  dirty = false,
  dismissable = true,
  labelledBy,
  className = '',
}) {
  const open = openProp !== undefined ? openProp : isOpen;
  const overlayRef = useRef(null);
  const contentRef = useRef(null);
  const titleId = useId();
  const [discarding, setDiscarding] = useState(false);
  // Typing is the one thing a dialog cannot get back. Rather than asking all
  // sixty-seven call sites to remember to pass `dirty`, the dialog notices on
  // its own: a keystroke that landed in a text field makes closing guarded.
  // Selects and checkboxes are deliberately excluded, so closing a filter
  // panel after changing a dropdown does not nag. It is a ref, not state —
  // the answer is only needed at the moment of closing, and a re-render on
  // every keypress would be a new kind of jank.
  const typedRef = useRef(false);

  const onInput = (event) => {
    const el = event.target;
    if (!el || el.readOnly || el.disabled) return;
    if (el.tagName === 'TEXTAREA') typedRef.current = true;
    else if (el.tagName === 'INPUT' && el.type !== 'checkbox' && el.type !== 'radio') {
      typedRef.current = true;
    }
  };

  const requestClose = useCallback(() => {
    if (!dismissable) return;
    if (dirty || typedRef.current) {
      setDiscarding(true);
      return;
    }
    onClose?.();
  }, [dismissable, dirty, onClose]);

  // The stack entry must keep one identity for the whole time the dialog is
  // open. `requestClose` is rebuilt whenever a caller passes an inline `onClose`
  // (every parent re-render); rebuilding the entry with it would pop and re-push
  // this dialog ON TOP of any child opened since, so Escape would close the
  // wrong one. Hold the latest closer in a ref and push a single stable entry.
  const requestCloseRef = useRef(requestClose);
  // Assign after commit: writing a ref during render is flagged (and can tear
  // under concurrent rendering). Event handlers read .current at fire time.
  useEffect(() => { requestCloseRef.current = requestClose; }, [requestClose]);

  // Ref-counted scroll lock, compensating for the gutter the scrollbar took.
  // Without the compensation the page slides sideways under an open dialog,
  // which is a visible reflow in the middle of reading.
  useEffect(() => {
    if (!open) return undefined;
    const { body, documentElement } = document;
    const wasLocked = scrollLocks > 0;
    const gutter = window.innerWidth - documentElement.clientWidth;
    const prevOverflow = body.style.overflow;
    const prevPadding = body.style.paddingRight;
    scrollLocks += 1;
    if (!wasLocked) {
      body.style.overflow = 'hidden';
      if (gutter > 0) body.style.paddingRight = `${gutter}px`;
    }
    return () => {
      scrollLocks -= 1;
      if (scrollLocks === 0) {
        body.style.overflow = prevOverflow;
        body.style.paddingRight = prevPadding;
      }
    };
  }, [open]);

  // Escape closes the topmost dialog only, and stops there so a sub-modal
  // cannot take its parent down with it.
  useEffect(() => {
    if (!open) return undefined;
    const entry = { requestClose: () => requestCloseRef.current() };
    stack.push(entry);
    const onKeyDown = (event) => {
      if (event.key !== 'Escape') return;
      if (stack[stack.length - 1] !== entry) return;
      event.stopPropagation();
      entry.requestClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      const index = stack.indexOf(entry);
      if (index >= 0) stack.splice(index, 1);
    };
  }, [open]);

  // Focus management: move in, trap Tab, move out.
  useEffect(() => {
    if (!open) return;
    const content = contentRef.current;
    if (!content) return;

    // A fresh dialog starts with nothing typed in it.
    typedRef.current = false;

    const trigger = document.activeElement;
    const focusables = () =>
      Array.from(content.querySelectorAll(FOCUSABLE)).filter(
        (el) => el.offsetParent !== null || el === document.activeElement,
      );

    // `data-autofocus` lets a caller choose the safe default — a confirm dialog
    // points it at Cancel so Enter can never fire a destructive action.
    const target = content.querySelector('[data-autofocus]') || focusables()[0] || content;
    // The dialog itself is only focusable as a last resort, so it must not be
    // reachable by Tab when it has no interactive content.
    if (target === content) content.setAttribute('tabindex', '-1');
    const raf = requestAnimationFrame(() => target.focus());

    const onKeyDown = (e) => {
      if (e.key !== 'Tab') return;
      const items = focusables();
      if (items.length === 0) {
        e.preventDefault();
        content.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !content.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      } else if (!content.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };
    content.addEventListener('keydown', onKeyDown);

    return () => {
      cancelAnimationFrame(raf);
      content.removeEventListener('keydown', onKeyDown);
      // The discard prompt belongs to this opening of the dialog only; a
      // parent that closed the dialog itself must not re-open into it.
      setDiscarding(false);
      // Restore focus only when it would otherwise be lost — the modal subtree
      // is gone (activeElement fell back to <body>) — so a caller that already
      // moved focus elsewhere keeps it.
      const lost = document.activeElement === document.body || document.activeElement === null;
      if (lost && trigger && typeof trigger.focus === 'function' && document.contains(trigger)) {
        trigger.focus();
      }
    };
  }, [open]);

  if (!open) return null;

  return createPortal(
    <div
      ref={overlayRef}
      onClick={(event) => {
        if (event.target === overlayRef.current) requestClose();
      }}
      className="app-shell fixed inset-0 z-modal flex items-center justify-center bg-scrim p-2 backdrop-blur-md sm:p-4 motion-safe:animate-[fadeIn_160ms_var(--ease-soft)]"
    >
      <div
        ref={contentRef}
        onInput={onInput}
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby={labelledBy || (title ? titleId : undefined)}
        className={`flex max-h-[92dvh] w-full ${
          SIZES[size] || SIZES.md
        } flex-col overflow-hidden rounded-modal border border-hair bg-card shadow-e-float motion-safe:animate-[zoomIn95_200ms_var(--ease-soft)] ${className}`}
      >
        {/* Header */}
        {(title || !hideClose) && (
          <div className="flex shrink-0 items-start justify-between gap-3 border-b border-hair px-4 pb-3.5 pt-4 sm:gap-4 sm:px-6 sm:pb-4 sm:pt-6">
            <div className="min-w-0 flex-1">
              {title && (
                <h2
                  id={titleId}
                  className="truncate text-h4 font-semibold text-ink"
                  title={typeof title === 'string' ? title : undefined}
                >
                  {title}
                </h2>
              )}
              {subtitle && <p className="mt-1 truncate text-body-sm text-ink-3">{subtitle}</p>}
            </div>
            {!hideClose && (
              <button
                type="button"
                onClick={requestClose}
                aria-label="Close"
                className="-mr-1 -mt-1 grid h-9 w-9 shrink-0 cursor-pointer place-items-center rounded-ctrl text-ink-4 transition-colors duration-120 ease-soft hover:bg-inset hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
              >
                <X className="h-4 w-4" strokeWidth={2} aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        {/* Body — the only scroller. A call site that adds its own max-height
            here gets a second scrollbar inside the first one. */}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 sm:px-6 sm:py-5">
          {children}
        </div>

        {/* Footer */}
        {footer && (
          <div className="shrink-0 border-t border-hair bg-inset px-4 py-3 sm:px-6 sm:py-4">{footer}</div>
        )}
      </div>

      {discarding && (
        <div
          role="alertdialog"
          aria-labelledby="modal-discard-title"
          className="absolute inset-0 grid place-items-center bg-scrim p-4"
        >
          <div className="w-full max-w-xs rounded-inner border border-hair bg-card p-5 shadow-e-float">
            <h3 id="modal-discard-title" className="text-h5 font-semibold text-ink">
              Discard your changes?
            </h3>
            <p className="mt-1 text-body-sm text-ink-3">What you entered here has not been saved.</p>
            <div className="mt-4 flex gap-2">
              <Button variant="secondary" className="flex-1" onClick={() => setDiscarding(false)}>
                Keep editing
              </Button>
              <Button
                variant="danger"
                className="flex-1"
                onClick={() => {
                  setDiscarding(false);
                  onClose?.();
                }}
              >
                Discard
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
