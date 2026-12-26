import { ChevronLeft, ChevronRight } from 'lucide-react';
import Button from './Button';
import Select from './ui/Select';

// Client-side pagination footer shared by the admin lists. Nothing here
// paginates over the network: `/admin/users` and `/batches/:id/students` both
// return the whole roster, and each row renders a heavy <Card>, so an institute
// with 480 students used to mount 480 cards on open. Windowing the render is the
// cheapest fix available without a backend change.

const SIZES = [25, 50, 100];

export default function Pagination({
  total,
  page,
  pageSize,
  onPageChange,
  onPageSizeChange,
  sizes = SIZES,
  unit = 'items',
  className = '',
}) {
  if (!total) return null;

  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const current = Math.min(page, pageCount);
  const first = (current - 1) * pageSize + 1;
  const last = Math.min(current * pageSize, total);
  const atFirst = current <= 1;
  const atLast = current >= pageCount;

  return (
    <nav
      aria-label={`Pagination (${unit})`}
      className={`flex flex-wrap items-center justify-between gap-3 pt-1 ${className}`}
    >
      <div className="flex items-center gap-2 text-xs font-medium text-ink-3">
        <span id="pagination-page-size-label">Rows</span>
        <div className="w-20">
          <Select
            size="sm"
            aria-labelledby="pagination-page-size-label"
            className="font-mono"
            value={pageSize}
            onChange={(e) => onPageSizeChange(Number(e.target.value))}
            options={sizes.map((s) => ({ value: s, label: String(s) }))}
          />
        </div>
      </div>

      <div className="flex items-center gap-3">
        {/* Announced, not colour-coded: paging with a keyboard or a screen reader
            has to tell you where you landed. */}
        <span className="text-xs font-medium text-ink-3 font-mono tabular-nums" aria-live="polite">
          {first}–{last} of {total.toLocaleString('en-IN')} {unit}
        </span>
        <div className="flex items-center gap-1.5">
          <Button
            size="xs"
            variant="secondary"
            disabled={atFirst}
            aria-disabled={atFirst || undefined}
            onClick={() => onPageChange(current - 1)}
            aria-label="Previous page"
          >
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
          <span className="text-xs font-semibold text-ink font-mono tabular-nums px-1">
            {current} / {pageCount}
          </span>
          <Button
            size="xs"
            variant="secondary"
            disabled={atLast}
            aria-disabled={atLast || undefined}
            onClick={() => onPageChange(current + 1)}
            aria-label="Next page"
          >
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </nav>
  );
}
