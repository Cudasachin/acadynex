import { useCallback, useMemo, useRef } from 'react';
import { ArrowUpDown, ArrowUp, ArrowDown, Search, X, ChevronLeft, ChevronRight, Rows3, Rows2 } from 'lucide-react';

/**
 * DataGrid — the one table in the product.
 *
 * It is a controlled component: the page owns search, sort, page and selection,
 * because those are usually URL state and usually mean a server round trip.
 * The grid owns presentation and the keyboard model.
 *
 * Why not a data-grid library: the product needs one table shape, styled from
 * its own tokens, with a drawer for detail. A library would bring its own
 * theme, its own CSS and ~40 KB to reproduce what is 250 lines here.
 *
 * Accessibility: real <table> semantics on desktop (sortable headers carry
 * aria-sort, rows are focusable and open with Enter), and a list of cards on
 * small screens where a horizontally scrolling table is unusable.
 */

/**
 * Column visibility breakpoints.
 *
 * `col.hideBelow` used to be interpolated into `hidden ${x}:table-cell`, and
 * Tailwind only emits a utility when it sees the finished string in source.
 * So `xl:table-cell` and `2xl:table-cell` were never generated, and every
 * column that asked to hide below those widths was hidden at ALL widths —
 * silently, with no build error. The names are written out in full here.
 */
const HIDE_BELOW = {
  sm: 'hidden sm:table-cell',
  md: 'hidden md:table-cell',
  lg: 'hidden lg:table-cell',
  xl: 'hidden xl:table-cell',
  '2xl': 'hidden 2xl:table-cell',
};

function hideClass(hideBelow) {
  return hideBelow ? (HIDE_BELOW[hideBelow] || '') : '';
}

export default function DataGrid({
  columns,
  rows = [],
  rowKey = 'id',
  loading = false,
  skeletonRows = 6,
  sort = { key: null, dir: 'asc' },
  onSort,
  search,
  onSearch,
  searchPlaceholder = 'Search…',
  toolbar,
  actions,
  pagination,
  onPage,
  onRowClick,
  selectable = false,
  selected = new Set(),
  onSelectionChange,
  empty,
  density = 'comfortable',
  ariaLabel = 'Records',
  mobilePrimary,
  mobileMeta,
}) {
  const bodyRef = useRef(null);
  const rowHeight = density === 'compact' ? 44 : 56;

  const visibleRows = rows;
  const rowIds = useMemo(
    () => visibleRows.map((r) => r[rowKey]).filter((id) => id !== undefined && id !== null),
    [visibleRows, rowKey]
  );
  const allSelected = selectable && rowIds.length > 0 && rowIds.every((id) => selected.has(id));
  const someSelected = selectable && rowIds.some((id) => selected.has(id)) && !allSelected;

  const toggleAll = useCallback(() => {
    if (!onSelectionChange) return;
    const next = new Set(selected);
    if (allSelected) rowIds.forEach((id) => next.delete(id));
    else rowIds.forEach((id) => next.add(id));
    onSelectionChange(next);
  }, [allSelected, onSelectionChange, rowIds, selected]);

  const toggleOne = useCallback(
    (id) => {
      if (!onSelectionChange) return;
      const next = new Set(selected);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      onSelectionChange(next);
    },
    [onSelectionChange, selected]
  );

  // Arrow keys move focus between rows; Enter opens. The rows are real focusable
  // elements, so Tab still works for anyone who prefers it.
  const handleRowKeyDown = useCallback(
    (e, row) => {
      if (e.key === 'Enter' || e.key === ' ') {
        if (onRowClick) {
          e.preventDefault();
          onRowClick(row);
        }
        return;
      }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const all = Array.from(bodyRef.current?.querySelectorAll('tr[data-row]') || []);
      const idx = all.indexOf(e.currentTarget);
      const next = all[idx + (e.key === 'ArrowDown' ? 1 : -1)];
      if (next) next.focus();
    },
    [onRowClick]
  );

  // Escape clears search when it has focus.
  const onSearchKeyDown = (e) => {
    if (e.key === 'Escape' && search) onSearch('');
  };

  return (
    <div className="w-full">
      {(onSearch || toolbar || actions || onSort !== undefined) && (
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between mb-3">
          <div className="flex flex-1 items-center gap-2 min-w-0">
            {onSearch && (
              <div className="relative w-full max-w-xs">
                <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-ink-4" />
                <input
                  value={search}
                  onChange={(e) => onSearch(e.target.value)}
                  onKeyDown={onSearchKeyDown}
                  placeholder={searchPlaceholder}
                  aria-label={searchPlaceholder}
                  className="h-9 w-full rounded-full bg-card border border-hair pl-9 pr-8 text-fine text-ink placeholder:text-ink-4 focus:outline-none focus:border-acc/40 focus:ring-2 focus:ring-acc/15"
                />
                {search && (
                  <button
                    type="button"
                    onClick={() => onSearch('')}
                    aria-label="Clear search"
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-ink-4 hover:text-ink"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            )}
            {toolbar}
          </div>
          {actions && <div className="flex items-center gap-2 shrink-0">{actions}</div>}
        </div>
      )}

      <div className="w-full overflow-hidden rounded-card bg-card shadow-e-card">
        {/* ── Desktop: a real table ─────────────────────────────────────── */}
        <div className="hidden lg:block overflow-x-auto">
          <table className="w-full border-collapse" aria-label={ariaLabel}>
            <thead>
              <tr className="border-b border-hair bg-inset/70">
                {selectable && (
                  <th scope="col" className="w-10 pl-4 pr-0 py-2.5">
                    <input
                      type="checkbox"
                      checked={allSelected}
                      ref={(el) => { if (el) el.indeterminate = someSelected; }}
                      onChange={toggleAll}
                      aria-label="Select all rows"
                      className="w-3.5 h-3.5 rounded border-hairS text-acc focus:ring-acc/30 cursor-pointer"
                    />
                  </th>
                )}
                {columns.map((col) => {
                  const active = sort.key === col.key;
                  const sortable = Boolean(col.sortable && onSort);
                  return (
                    <th
                      key={col.key}
                      scope="col"
                      aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : sortable ? 'none' : undefined}
                      style={col.width ? { width: col.width } : undefined}
                      className={`${hideClass(col.hideBelow)} px-4 py-2.5 text-micro font-mono font-medium uppercase tracking-[0.12em] ${
                        col.align === 'right' ? 'text-right' : col.align === 'center' ? 'text-center' : 'text-left'
                      } ${active ? 'text-ink-2' : 'text-ink-4'}`}
                    >
                      {sortable ? (
                        <button
                          type="button"
                          onClick={() => onSort(col.key)}
                          className={`inline-flex items-center gap-1 hover:text-ink transition-colors ${
                            col.align === 'right' ? 'flex-row-reverse' : ''
                          }`}
                        >
                          {col.header}
                          {active ? (
                            sort.dir === 'asc' ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />
                          ) : (
                            <ArrowUpDown className="w-3 h-3 opacity-40" />
                          )}
                        </button>
                      ) : (
                        col.header
                      )}
                    </th>
                  );
                })}
                {onRowClick && <th scope="col" className="w-8" aria-label="Open" />}
              </tr>
            </thead>
            <tbody ref={bodyRef}>
              {loading
                ? Array.from({ length: skeletonRows }).map((_, i) => (
                    <tr key={`sk-${i}`} className="border-b border-hair/60" style={{ height: rowHeight }}>
                      {selectable && <td className="pl-4 pr-0"><div className="h-3.5 w-3.5 rounded bg-inset shimmer" /></td>}
                      {columns.map((col, ci) => (
                        <td key={col.key} className="px-4">
                          <div
                            className="h-3 rounded bg-inset shimmer"
                            style={{ width: ci === 0 ? '60%' : `${30 + ((ci * 13) % 40)}%` }}
                          />
                        </td>
                      ))}
                      {onRowClick && <td />}
                    </tr>
                  ))
                : visibleRows.map((row, rowIndex) => {
                    const id = row[rowKey];
                    const isSelected = selectable && selected.has(id);
                    return (
                      <tr
                        key={id ?? rowIndex}
                        data-row
                        tabIndex={onRowClick ? 0 : undefined}
                        onClick={onRowClick ? () => onRowClick(row) : undefined}
                        onKeyDown={onRowClick ? (e) => handleRowKeyDown(e, row) : undefined}
                        aria-selected={selectable ? isSelected : undefined}
                        style={{ height: rowHeight }}
                        className={`group border-b border-hair/60 last:border-0 transition-colors ${
                          onRowClick ? 'cursor-pointer' : ''
                        } ${isSelected ? 'bg-acc-tint/60' : 'hover:bg-inset/70'} focus-visible:outline-none focus-visible:bg-acc-tint/50`}
                      >
                        {selectable && (
                          <td className="pl-4 pr-0" onClick={(e) => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              checked={isSelected}
                              onChange={() => toggleOne(id)}
                              aria-label={`Select row ${rowIndex + 1}`}
                              className="w-3.5 h-3.5 rounded border-hairS text-acc focus:ring-acc/30 cursor-pointer"
                            />
                          </td>
                        )}
                        {columns.map((col) => (
                          <td
                            key={col.key}
                            className={`${hideClass(col.hideBelow)} px-4 py-2 align-middle ${
                              col.align === 'right' ? 'text-right' : col.align === 'center' ? 'text-center' : 'text-left'
                            } ${col.className || ''}`}
                          >
                            {col.render ? col.render(row) : row[col.key]}
                          </td>
                        ))}
                        {onRowClick && (
                          <td className="pr-3 text-right">
                            <ChevronRight className="w-4 h-4 text-ink-4 opacity-0 group-hover:opacity-100 transition-opacity" />
                          </td>
                        )}
                      </tr>
                    );
                  })}
            </tbody>
          </table>
        </div>

        {/* ── Small screens: the same rows as cards ─────────────────────── */}
        <div className="lg:hidden divide-y divide-hair">
          {loading
            ? Array.from({ length: skeletonRows }).map((_, i) => (
                <div key={`msk-${i}`} className="p-4 space-y-2">
                  <div className="h-3 w-1/2 rounded bg-inset shimmer" />
                  <div className="h-3 w-1/3 rounded bg-inset shimmer" />
                </div>
              ))
            : visibleRows.map((row, rowIndex) => {
                const id = row[rowKey];
                const rowContent = (
                  <>
                    {mobilePrimary ? mobilePrimary(row) : columns[0]?.render?.(row)}
                    {mobileMeta && <div className="mt-2.5">{mobileMeta(row)}</div>}
                  </>
                );
                const shell = 'w-full text-left p-4 min-h-[44px]';
                // A card that does nothing must not be a <button>: a focusable
                // control that cannot act is a lie to keyboard and screen-reader
                // users. Only interactive when the grid really handles a row click.
                return typeof onRowClick === 'function' ? (
                  <button
                    key={id ?? rowIndex}
                    type="button"
                    onClick={() => onRowClick(row)}
                    className={shell + ' cursor-pointer transition-colors hover:bg-inset/70 active:bg-inset focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 focus-visible:ring-inset'}
                  >
                    {rowContent}
                  </button>
                ) : (
                  <div key={id ?? rowIndex} className={shell}>{rowContent}</div>
                );
              })}
        </div>

        {!loading && visibleRows.length === 0 && (
          <div className="px-4 py-12">{empty}</div>
        )}
      </div>

      {/* ── Pager ────────────────────────────────────────────────────────── */}
      {pagination && pagination.total > 0 && (
        <div className="flex flex-col sm:flex-row items-center justify-between gap-2 mt-3 px-1">
          <p className="text-micro text-ink-4">
            <span className="tabular-nums text-ink-3">
              {(pagination.page - 1) * pagination.per_page + 1}–
              {Math.min(pagination.page * pagination.per_page, pagination.total)}
            </span>{' '}
            of <span className="tabular-nums">{pagination.total.toLocaleString('en-IN')}</span>
          </p>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => onPage?.(pagination.page - 1)}
              disabled={pagination.page <= 1}
              aria-label="Previous page"
              className="h-10 w-10 sm:h-8 sm:w-8 rounded-full flex items-center justify-center text-ink-3 hover:bg-inset disabled:opacity-35 disabled:pointer-events-none transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <span className="text-micro tabular-nums text-ink-3 px-2">
              {pagination.page} / {pagination.total_pages}
            </span>
            <button
              type="button"
              onClick={() => onPage?.(pagination.page + 1)}
              disabled={pagination.page >= pagination.total_pages}
              aria-label="Next page"
              className="h-10 w-10 sm:h-8 sm:w-8 rounded-full flex items-center justify-center text-ink-3 hover:bg-inset disabled:opacity-35 disabled:pointer-events-none transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Density toggle for the toolbar. */
export function DensityToggle({ value, onChange }) {
  return (
    <div className="inline-flex items-center rounded-full bg-inset p-0.5">
      <button
        type="button"
        onClick={() => onChange('comfortable')}
        aria-pressed={value === 'comfortable'}
        title="Comfortable rows"
        className={`h-9 w-9 sm:h-7 sm:w-7 rounded-full flex items-center justify-center transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 ${
          value === 'comfortable' ? 'bg-card text-ink shadow-e-card' : 'text-ink-4 hover:text-ink-3'
        }`}
      >
        <Rows3 className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        onClick={() => onChange('compact')}
        aria-pressed={value === 'compact'}
        title="Compact rows"
        className={`h-9 w-9 sm:h-7 sm:w-7 rounded-full flex items-center justify-center transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 ${
          value === 'compact' ? 'bg-card text-ink shadow-e-card' : 'text-ink-4 hover:text-ink-3'
        }`}
      >
        <Rows2 className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}
