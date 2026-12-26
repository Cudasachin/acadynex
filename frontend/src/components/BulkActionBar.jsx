import Button from './Button';

// Sticky bar shown above a list while rows are checkbox-selected. Sits inside the
// list container so it scrolls with it, but `sticky` keeps the actions reachable
// once a selection runs off the bottom of a 50-row page.
export default function BulkActionBar({ count, unit = 'selected', onClear, busy = false, children }) {
  if (!count) return null;

  return (
    <div
      role="region"
      aria-label={`Bulk actions for ${count} ${unit}`}
      className="sticky top-0 z-[5] flex flex-wrap items-center gap-2 px-3.5 py-2.5 rounded-ctrl bg-card border border-acc-hair shadow-e-float"
    >
      <span className="text-xs font-bold text-acc-ink font-mono tabular-nums shrink-0">
        {count} {unit}
      </span>
      <div className="flex flex-wrap items-center gap-2 flex-1 min-w-0">
        {busy ? <span className="text-xs text-ink-3">Working…</span> : children}
      </div>
      <button
        type="button"
        onClick={onClear}
        disabled={busy}
        className="text-micro font-semibold text-ink-3 hover:text-ink transition-colors cursor-pointer disabled:opacity-40"
      >
        Clear
      </button>
    </div>
  );
}

export function BulkRowCheckbox({ checked, onChange, label, disabled = false }) {
  return (
    <input
      type="checkbox"
      checked={checked}
      disabled={disabled}
      onChange={(e) => onChange(e.target.checked)}
      aria-label={label}
      className="w-4 h-4 shrink-0 rounded border-hairS accent-acc cursor-pointer disabled:cursor-not-allowed"
    />
  );
}
