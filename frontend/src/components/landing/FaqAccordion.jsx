import { useState } from 'react';

/**
 * Plain accordion rows divided by hairlines. No cards, no decorative labels:
 * a subtle plus that becomes a minus is the only control.
 */
export default function FaqAccordion({ items }) {
  const [openIndex, setOpenIndex] = useState(0);

  return (
    <div className="border-t border-hair">
      {items.map((item, index) => {
        const open = openIndex === index;
        const panelId = `faq-panel-${index}`;
        return (
          <div key={item.q} className="border-b border-hair">
            <button
              type="button"
              aria-expanded={open}
              aria-controls={panelId}
              onClick={() => setOpenIndex(open ? -1 : index)}
              className="group flex w-full cursor-pointer items-start justify-between gap-6 py-5 text-left"
            >
              <span className={`text-[15px] font-medium leading-relaxed transition-colors sm:text-base ${open ? 'text-ink' : 'text-ink-2 group-hover:text-ink'}`}>
                {item.q}
              </span>
              <span
                aria-hidden="true"
                className={`mt-1 flex h-4 w-4 shrink-0 items-center justify-center transition-colors ${open ? 'text-ink-2' : 'text-ink-4 group-hover:text-ink-3'}`}
              >
                <svg viewBox="0 0 16 16" className="h-3.5 w-3.5" fill="none" stroke="currentColor" strokeWidth="1.5">
                  <path d="M8 2.5v11" strokeLinecap="round" className={`origin-center transition-transform duration-200 ${open ? 'scale-y-0' : ''}`} />
                  <path d="M2.5 8h11" strokeLinecap="round" />
                </svg>
              </span>
            </button>
            <div id={panelId} className={`accordion-panel ${open ? 'is-open' : ''}`}>
              <div>
                <p className="max-w-2xl pb-5 pr-10 text-sm leading-relaxed text-ink-3">{item.a}</p>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
