import { cloneElement, isValidElement, useCallback, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

/**
 * Menu — the kebab / overflow / context menu (C06).
 *
 * Written once, in a portal, because the alternative is what the product has
 * today: an `absolute` popover inside whatever card opened it. A popover at
 * that depth is clipped by any ancestor with `overflow-hidden` — which every
 * scroll zone in the shell has — and is re-trapped by an ancestor's
 * `transform`, which every hover-lifted card has. So menus were cut off at the
 * bottom of panels and sat under the next card. Portalling to `document.body`
 * with fixed coordinates makes both impossible.
 *
 * The position is measured when the click happens, not in an effect after the
 * panel has painted, so the menu appears exactly where it belongs on the first
 * frame instead of flashing at the top-left corner and sliding into place.
 *
 * Keyboard (§13): Down/Up/Home/End move the highlight, Enter/Space choose,
 * Escape and Tab close and hand focus back to the trigger.
 */
const ROW = 36;
const GROUP = 30;

const ITEM =
  'flex w-full items-center gap-2.5 rounded-ctrl px-2.5 py-2 text-left text-body-sm ' +
  'transition-colors duration-120 ease-soft cursor-pointer select-none focus:outline-none';

export default function Menu({ trigger, items = [], align = 'end', width = 208, className = '' }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState(null);
  const [active, setActive] = useState(-1);
  const triggerRef = useRef(null);
  const panelRef = useRef(null);
  const menuId = useId();

  const rows = items.filter((item) => item && !item.separator && !item.group);

  const focusTrigger = useCallback(() => {
    const wrapper = triggerRef.current;
    const control =
      wrapper && wrapper.matches('button, a[href], [tabindex]')
        ? wrapper
        : wrapper?.querySelector('button, a[href], [tabindex]');
    control?.focus?.();
  }, []);

  const dismiss = useCallback(
    (restoreFocus = true) => {
      setOpen(false);
      setActive(-1);
      if (restoreFocus) focusTrigger();
    },
    [focusTrigger],
  );

  const show = () => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const estimated =
      rows.length * ROW +
      items.filter((item) => item?.group).length * GROUP +
      items.filter((item) => item?.separator).length * 9 +
      12;
    const opensUp =
      rect.bottom + estimated + 12 > window.innerHeight && rect.top > estimated + 12;
    const top = opensUp ? rect.top - estimated - 4 : rect.bottom + 4;
    const left = Math.min(
      Math.max((align === 'end' ? rect.right - width : rect.left), 8),
      window.innerWidth - width - 8,
    );
    setPos({
      top: Math.max(8, top),
      left,
      // Whatever is left of the viewport in the chosen direction: a menu that
      // cannot fit scrolls, it never runs off the screen.
      maxHeight: Math.max(160, (opensUp ? rect.top - 12 : window.innerHeight - rect.bottom - 12)),
    });
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event) => {
      if (panelRef.current?.contains(event.target) || triggerRef.current?.contains(event.target)) {
        return;
      }
      dismiss(false);
    };
    // A fixed panel has no relationship to the scroller it was opened from, so
    // the honest answer to scrolling is to close.
    const onScroll = () => dismiss(false);
    window.addEventListener('scroll', onScroll, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  }, [open, dismiss]);

  const move = (from, step) => {
    if (!rows.length) return -1;
    const currentIndex = rows.indexOf(items[from]);
    const base = currentIndex < 0 ? (step > 0 ? -1 : 0) : currentIndex;
    return items.indexOf(rows[(base + step + rows.length) % rows.length]);
  };

  const focusRow = (index) => {
    setActive(index);
    if (index >= 0) panelRef.current?.querySelector(`[data-row="${index}"]`)?.focus();
  };

  const onKeyDown = (event) => {
    const { key } = event;
    if (key === 'Escape') {
      event.preventDefault();
      dismiss();
      return;
    }
    if (key === 'Tab') {
      dismiss(false);
      return;
    }
    if (key === 'Home' || key === 'End') {
      event.preventDefault();
      focusRow(items.indexOf(rows[key === 'Home' ? 0 : rows.length - 1]));
      return;
    }
    if (key !== 'ArrowDown' && key !== 'ArrowUp') return;
    event.preventDefault();
    focusRow(move(active, key === 'ArrowDown' ? 1 : -1));
  };

  if (!isValidElement(trigger)) return null;

  return (
    <>
      {/* The ref and the click live on a wrapper rather than on the cloned
          trigger: passing a ref through cloneElement reads it during render,
          which React forbids. The aria wiring still goes on the caller's own
          element, so it stays a real button and is still announced as one that
          expands. */}
      <span
        ref={triggerRef}
        className="inline-flex"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          if (open) dismiss();
          else show();
        }}
      >
        {cloneElement(trigger, {
          'aria-haspopup': 'menu',
          'aria-expanded': open,
          'aria-controls': open ? menuId : undefined,
        })}
      </span>

      {open &&
        pos &&
        createPortal(
          <div
            ref={panelRef}
            id={menuId}
            role="menu"
            onKeyDown={onKeyDown}
            style={{ top: pos.top, left: pos.left, width, maxHeight: pos.maxHeight }}
            className={`app-shell fixed z-popover overflow-y-auto overscroll-contain rounded-inner border border-hair bg-card p-1.5 shadow-e-float ${className}`}
          >
            {items.map((item, index) => {
              if (!item) return null;
              if (item.separator) {
                return <div key={index} className="my-1 h-px bg-hair" role="separator" />;
              }
              if (item.group) {
                return (
                  <p key={index} className="eyebrow px-2.5 pb-1 pt-2">
                    {item.group}
                  </p>
                );
              }
              return (
                <button
                  key={item.key ?? index}
                  type="button"
                  role="menuitem"
                  data-row={index}
                  data-active={active === index}
                  disabled={item.disabled}
                  onClick={() => {
                    item.onSelect?.();
                    dismiss(false);
                  }}
                  className={`${ITEM} ${
                    item.danger
                      ? 'text-bad-ink hover:bg-bad-tint'
                      : 'text-ink-2 hover:bg-inset hover:text-ink'
                  } data-[active=true]:bg-inset disabled:cursor-not-allowed disabled:text-ink-4 disabled:hover:bg-transparent`}
                >
                  {item.icon && <item.icon className="h-4 w-4 shrink-0" aria-hidden="true" />}
                  <span className="min-w-0 flex-1 truncate">{item.label}</span>
                  {item.trailing != null && (
                    <span className="shrink-0 text-fine tabular-nums text-ink-4">
                      {item.trailing}
                    </span>
                  )}
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </>
  );
}
