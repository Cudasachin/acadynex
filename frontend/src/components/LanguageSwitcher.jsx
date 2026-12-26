import { useEffect, useRef, useState } from 'react';
import { useLocale, FALLBACK_LOCALES } from '../i18n/locale';

/**
 * LanguageSwitcher — compact globe button + dropdown.
 *
 * The segmented EN/ES/FR/DE pill this replaced read as a play button and sat
 * too prominently in the header. Now it is one muted icon button matching the
 * other header controls, opening a small menu of language names with the
 * active one checked. State comes from the app-wide LocaleProvider.
 */
export default function LanguageSwitcher({ className = '' }) {
  const { locale, setLocale, locales, loading, t } = useLocale();
  const [open, setOpen] = useState(false);
  const wrapRef = useRef(null);
  const shown = locales && locales.length ? locales : FALLBACK_LOCALES;
  const current = shown.find((entry) => entry.code === locale);
  const label = t('common.language', 'Language');

  useEffect(() => {
    if (!open) return undefined;
    const onDown = (event) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target)) setOpen(false);
    };
    const onKey = (event) => { if (event.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  return (
    <div className={`relative ${className}`.trim()} ref={wrapRef}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        disabled={loading}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={label}
        title={`${label}: ${current?.name || locale}`}
        className="w-10 h-10 flex items-center justify-center rounded-full bg-card border border-hair shadow-e-pill text-ink-2 hover:text-ink hover:bg-tile transition-colors duration-120 cursor-pointer disabled:cursor-wait"
      >
        <GlobeIcon className="w-[18px] h-[18px]" />
      </button>

      {open && (
        <div
          role="listbox"
          aria-label={label}
          className="absolute right-0 top-full mt-2 w-44 rounded-inner bg-card border border-hair shadow-e-float p-1.5 z-popover"
        >
          {shown.map((entry) => {
            const active = entry.code === locale;
            return (
              <button
                key={entry.code}
                type="button"
                role="option"
                aria-selected={active}
                onClick={() => { setLocale(entry.code); setOpen(false); }}
                className={`w-full h-9 px-2.5 rounded-ctrl flex items-center justify-between gap-2 text-[13px] font-medium transition-colors duration-120 cursor-pointer ${
                  active ? 'text-ink bg-inset' : 'text-ink-2 hover:bg-inset hover:text-ink'
                }`}
              >
                <span className="flex items-center gap-2.5 min-w-0">
                  <span className="font-mono text-micro font-semibold uppercase text-ink-4 w-5">{entry.code}</span>
                  <span className="truncate">{entry.name || entry.code}</span>
                </span>
                {active && <CheckIcon className="w-3.5 h-3.5 text-acc shrink-0" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

function GlobeIcon({ className }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18" />
      <path d="M12 3a15 15 0 0 1 0 18a15 15 0 0 1 0-18Z" />
    </svg>
  );
}

function CheckIcon({ className }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M20 6 9 17l-5-5" />
    </svg>
  );
}
