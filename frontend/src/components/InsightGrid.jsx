import { useEffect, useMemo, useState } from 'react';
import toast from 'react-hot-toast';
import { ArrowDown, ArrowUp, ArrowUpDown, Download, Inbox, Save, Trash2 } from 'lucide-react';
import api from '../services/api';
import Modal from './Modal';
import Pagination from './Pagination';
import LoadingSpinner from './LoadingSpinner';
import EmptyState from './EmptyState';
import { useConfirm } from '../hooks/useConfirm';

const STRINGS = {
  searchPlaceholder: 'Search rows…',
  emptyTitle: 'No rows to show',
  emptyHelper: 'Nothing matches the current filters.',
  loading: 'Loading insights…',
  openRow: 'Open row insights',
  closeInsights: 'Close',
  exportCsv: 'CSV',
  exportXlsx: 'Excel',
  exported: 'Export downloaded',
  exportFailed: 'Export failed. Please try again.',
  exportUnavailable: 'This export is not available yet.',
  xlsxUnavailable: 'Excel export needs the server workbook library — CSV works.',
  viewsPlaceholder: 'Saved views…',
  saveView: 'Save view',
  deleteView: 'Delete view',
  viewNameTitle: 'Save current view',
  viewNameLabel: 'View name',
  viewNamePlaceholder: 'e.g. Low attendance teachers',
  viewNameRequired: 'Please give the view a name.',
  viewSaved: 'View saved',
  viewSaveFailed: 'Could not save the view.',
  viewDeleted: 'View deleted',
  viewDeleteFailed: 'Could not delete the view.',
  viewDeleteTitle: 'Delete this view?',
  viewDeleteConfirm: 'Delete',
  viewDeleteCancel: 'Keep',
  save: 'Save',
  cancel: 'Cancel',
};

function compareCells(a, b) {
  if (a === b) return 0;
  if (a === null || a === undefined) return 1;
  if (b === null || b === undefined) return -1;
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), 'en');
}

/**
 * InsightGrid — windowed, sortable analytics table with a per-row insights
 * drawer (Modal), saved-views dropdown (GET/POST/DELETE /analytics/views)
 * and CSV/Excel export buttons (GET /analytics/export.csv|xlsx).
 *
 * Columns: [{ key, header, sortable?, align?, width?, render?(row) }].
 * `kind` selects the saved-view namespace; `exportKind` selects the server
 * dataset (revenue | teachers | weak_areas).
 */
export default function InsightGrid({
  kind,
  exportKind,
  exportParams = {},
  title,
  subtitle,
  columns = [],
  rows = [],
  rowKey = 'id',
  rowTitle = null,
  loading = false,
  renderDetail = null,
  initialPageSize = 25,
}) {
  const confirm = useConfirm();
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState({ key: null, dir: 'asc' });
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(initialPageSize);
  const [selected, setSelected] = useState(null);
  const [views, setViews] = useState([]);
  const [activeView, setActiveView] = useState('');
  const [nameOpen, setNameOpen] = useState(false);
  const [viewName, setViewName] = useState('');
  const [exporting, setExporting] = useState(null);

  useEffect(() => {
    let cancelled = false;
    api
      .get('/analytics/views')
      .then((res) => {
        if (cancelled) return;
        setViews((res.data?.views || []).filter((v) => v.kind === kind));
      })
      .catch(() => {
        if (!cancelled) setViews([]);
      });
    return () => {
      cancelled = true;
    };
  }, [kind]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((row) =>
      columns.some((col) => {
        const v = col.render ? null : row[col.key];
        if (v === null || v === undefined) return String(row[col.key] ?? '').toLowerCase().includes(q);
        return String(v).toLowerCase().includes(q);
      }),
    );
  }, [rows, search, columns]);

  const sorted = useMemo(() => {
    if (!sort.key) return filtered;
    const arr = [...filtered].sort((a, b) => compareCells(a[sort.key], b[sort.key]));
    return sort.dir === 'desc' ? arr.reverse() : arr;
  }, [filtered, sort]);

  const updateSearch = (value) => {
    setSearch(value);
    setPage(1);
  };

  const updatePageSize = (next) => {
    setPageSize(next);
    setPage(1);
  };

  const total = sorted.length;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(page, pageCount);
  const windowed = useMemo(
    () => sorted.slice((safePage - 1) * pageSize, safePage * pageSize),
    [sorted, safePage, pageSize],
  );

  const handleSort = (key) => {
    setSort((prev) =>
      prev.key !== key ? { key, dir: 'asc' } : { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' },
    );
  };

  const applyView = (id) => {
    setActiveView(id);
    if (!id) return;
    const view = views.find((v) => String(v.id) === String(id));
    const f = view?.filters || {};
    if (f.sort && typeof f.sort.key !== 'undefined') setSort({ key: f.sort.key, dir: f.sort.dir === 'desc' ? 'desc' : 'asc' });
    if (Number.isFinite(Number(f.pageSize)) && Number(f.pageSize) > 0) setPageSize(Number(f.pageSize));
    if (typeof f.search === 'string') setSearch(f.search);
    setPage(1);
  };

  const saveView = async () => {
    const name = viewName.trim();
    if (!name) {
      toast.error(STRINGS.viewNameRequired);
      return;
    }
    try {
      const res = await api.post('/analytics/views', {
        name,
        kind,
        filters: { sort, pageSize, search },
      });
      setViews((prev) => [res.data, ...prev]);
      setActiveView(String(res.data?.id || ''));
      setNameOpen(false);
      setViewName('');
      toast.success(STRINGS.viewSaved);
    } catch (err) {
      toast.error(err?.response?.data?.error || STRINGS.viewSaveFailed);
    }
  };

  const deleteView = async () => {
    if (!activeView) return;
    const view = views.find((v) => String(v.id) === String(activeView));
    const ok = await confirm({
      title: STRINGS.viewDeleteTitle,
      message: view?.name || '',
      confirmLabel: STRINGS.viewDeleteConfirm,
      cancelLabel: STRINGS.viewDeleteCancel,
    });
    if (!ok) return;
    try {
      await api.delete(`/analytics/views/${activeView}`);
      setViews((prev) => prev.filter((v) => String(v.id) !== String(activeView)));
      setActiveView('');
      toast.success(STRINGS.viewDeleted);
    } catch (err) {
      toast.error(err?.response?.data?.error || STRINGS.viewDeleteFailed);
    }
  };

  const runExport = async (format) => {
    setExporting(format);
    try {
      const res = await api.get(`/analytics/export.${format}`, {
        params: { kind: exportKind || kind, ...exportParams },
        responseType: 'blob',
      });
      const url = window.URL.createObjectURL(new Blob([res.data]));
      const link = document.createElement('a');
      const match = /filename="?([^";]+)"?/i.exec(res.headers?.['content-disposition'] || '');
      link.href = url;
      link.download = match ? match[1] : `analytics-${exportKind || kind}.${format}`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.URL.revokeObjectURL(url);
      toast.success(STRINGS.exported);
    } catch (err) {
      const status = err?.response?.status;
      if (status === 501) toast.error(STRINGS.xlsxUnavailable);
      else if (status === 404 || status === 405) toast.error(STRINGS.exportUnavailable);
      else toast.error(STRINGS.exportFailed);
    } finally {
      setExporting(null);
    }
  };

  return (
    <section aria-label={title} className="w-full">
      {(title || subtitle) && (
        <div className="mb-3">
          {title && <h2 className="text-h5 font-semibold text-ink">{title}</h2>}
          {subtitle && <p className="mt-0.5 text-label-sm text-ink-3">{subtitle}</p>}
        </div>
      )}

      <div className="mb-3 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
        <input
          value={search}
          onChange={(e) => updateSearch(e.target.value)}
          placeholder={STRINGS.searchPlaceholder}
          aria-label={STRINGS.searchPlaceholder}
          className="h-9 w-full max-w-xs rounded-full border border-hair bg-card px-4 text-fine text-ink placeholder:text-ink-4 focus:outline-none focus:border-acc/40 focus:ring-2 focus:ring-acc/15"
        />
        <select
          value={activeView}
          onChange={(e) => applyView(e.target.value)}
          aria-label={STRINGS.viewsPlaceholder}
          className="h-9 rounded-ctrl border border-hair bg-card px-2 text-fine text-ink focus:outline-none focus:border-acc/40"
        >
          <option value="">{STRINGS.viewsPlaceholder}</option>
          {views.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
            </option>
          ))}
        </select>
        <button
          type="button"
          onClick={() => setNameOpen(true)}
          className="inline-flex h-9 items-center gap-1.5 rounded-ctrl border border-hair bg-card px-3 text-fine font-medium text-ink-3 transition-colors hover:text-ink cursor-pointer"
        >
          <Save className="h-3.5 w-3.5" aria-hidden="true" />
          {STRINGS.saveView}
        </button>
        {activeView && (
          <button
            type="button"
            onClick={deleteView}
            aria-label={STRINGS.deleteView}
            className="inline-flex h-9 items-center gap-1.5 rounded-ctrl border border-hair bg-card px-3 text-fine font-medium text-bad-ink transition-colors hover:bg-bad-tint cursor-pointer"
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            {STRINGS.deleteView}
          </button>
        )}
        <div className="flex items-center gap-1.5 sm:ml-auto">
          <button
            type="button"
            onClick={() => runExport('csv')}
            disabled={exporting !== null}
            className="inline-flex h-9 items-center gap-1.5 rounded-ctrl border border-hair bg-card px-3 text-fine font-medium text-ink-3 transition-colors hover:text-ink disabled:opacity-50 cursor-pointer"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            {STRINGS.exportCsv}
          </button>
          <button
            type="button"
            onClick={() => runExport('xlsx')}
            disabled={exporting !== null}
            className="inline-flex h-9 items-center gap-1.5 rounded-ctrl border border-hair bg-card px-3 text-fine font-medium text-ink-3 transition-colors hover:text-ink disabled:opacity-50 cursor-pointer"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            {STRINGS.exportXlsx}
          </button>
        </div>
      </div>

      <div className="overflow-hidden rounded-card border border-hair bg-card shadow-e-card">
        {loading ? (
          <LoadingSpinner message={STRINGS.loading} />
        ) : total === 0 ? (
          <EmptyState icon={Inbox} title={STRINGS.emptyTitle} helper={STRINGS.emptyHelper} />
        ) : (
          <div className="max-h-[420px] overflow-auto">
            <table className="w-full border-collapse">
              <thead className="sticky top-0 z-10">
                <tr className="border-b border-hair bg-inset">
                  {columns.map((col) => {
                    const active = sort.key === col.key;
                    const align =
                      col.align === 'right' ? 'text-right' : col.align === 'center' ? 'text-center' : 'text-left';
                    return (
                      <th
                        key={col.key}
                        scope="col"
                        aria-sort={active ? (sort.dir === 'asc' ? 'ascending' : 'descending') : col.sortable ? 'none' : undefined}
                        style={col.width ? { width: col.width } : undefined}
                        className={`whitespace-nowrap px-4 py-2.5 font-mono text-micro font-medium uppercase tracking-[0.12em] ${align} ${active ? 'text-ink-2' : 'text-ink-4'}`}
                      >
                        {col.sortable ? (
                          <button
                            type="button"
                            onClick={() => handleSort(col.key)}
                            className={`inline-flex items-center gap-1 hover:text-ink transition-colors cursor-pointer ${col.align === 'right' ? 'flex-row-reverse' : ''}`}
                          >
                            {col.header}
                            {active ? (
                              sort.dir === 'asc' ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />
                            ) : (
                              <ArrowUpDown className="h-3 w-3 opacity-40" />
                            )}
                          </button>
                        ) : (
                          col.header
                        )}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {windowed.map((row, i) => (
                  <tr
                    key={row[rowKey] ?? i}
                    onClick={renderDetail ? () => setSelected(row) : undefined}
                    onKeyDown={renderDetail ? (e) => { if (e.key === 'Enter') setSelected(row); } : undefined}
                    tabIndex={renderDetail ? 0 : undefined}
                    title={renderDetail ? STRINGS.openRow : undefined}
                    className={`border-b border-hair/60 last:border-0 transition-colors ${renderDetail ? 'cursor-pointer hover:bg-inset/70 focus-visible:outline-none focus-visible:bg-acc-tint/50' : ''}`}
                  >
                    {columns.map((col) => (
                      <td
                        key={col.key}
                        className={`px-4 py-2.5 align-middle text-body-sm text-ink ${col.align === 'right' ? 'text-right tabular-nums' : col.align === 'center' ? 'text-center' : 'text-left'}`}
                      >
                        {col.render ? col.render(row) : (row[col.key] ?? '—')}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {!loading && total > 0 && (
        <div className="mt-2">
          <Pagination
            total={total}
            page={safePage}
            pageSize={pageSize}
            onPageChange={setPage}
            onPageSizeChange={updatePageSize}
            unit="rows"
          />
        </div>
      )}

      <Modal
        open={selected !== null}
        onClose={() => setSelected(null)}
        title={selected && rowTitle ? rowTitle(selected) : title}
        subtitle={subtitle}
        size="md"
        footer={
          <button
            type="button"
            onClick={() => setSelected(null)}
            className="h-9 rounded-ctrl bg-inset px-4 text-fine font-medium text-ink-3 hover:text-ink cursor-pointer"
          >
            {STRINGS.closeInsights}
          </button>
        }
      >
        {selected && renderDetail ? renderDetail(selected) : null}
      </Modal>

      <Modal open={nameOpen} onClose={() => setNameOpen(false)} title={STRINGS.viewNameTitle} size="sm">
        <label className="block text-fine font-medium text-ink-3" htmlFor="insight-view-name">
          {STRINGS.viewNameLabel}
        </label>
        <input
          id="insight-view-name"
          value={viewName}
          onChange={(e) => setViewName(e.target.value)}
          placeholder={STRINGS.viewNamePlaceholder}
          className="mt-1.5 h-10 w-full rounded-ctrl border border-hair bg-canvas px-3 text-body-sm text-ink placeholder:text-ink-4 focus:outline-none focus:border-acc/40"
        />
        <div className="mt-4 flex gap-2">
          <button
            type="button"
            onClick={saveView}
            className="h-9 flex-1 rounded-ctrl bg-acc px-4 text-fine font-semibold text-on-acc cursor-pointer"
          >
            {STRINGS.save}
          </button>
          <button
            type="button"
            onClick={() => setNameOpen(false)}
            className="h-9 flex-1 rounded-ctrl bg-inset px-4 text-fine font-medium text-ink-3 hover:text-ink cursor-pointer"
          >
            {STRINGS.cancel}
          </button>
        </div>
      </Modal>
    </section>
  );
}
