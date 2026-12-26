import { useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';
import { storageGet, storageSet } from '../utils/storageKeys';

/**
 * usePagedFilter — one client-side filter + pagination engine for the heavy
 * admin lists (`/dashboard/users`, `/admin/batches`, `/dashboard/payments`).
 *
 * Why this exists: those endpoints return the whole roster (a 500-student
 * institute gets 500 rows) and each row renders a `<Card>` with six buttons.
 * Filtering was recomputed inline on every keystroke and every row mounted, so
 * opening the directory cost a full re-render of the institute. This hook
 * memoises the predicate, windows the render, and — crucially for demos —
 * mirrors the whole view state into the URL, so a filtered screen is shareable
 * and the browser Back button lands where the user expects.
 *
 * State ownership:
 *   filters + page -> URL search params (single source of truth, written with
 *                    `replace` so typing does not spam history)
 *   page size      -> `size` param + localStorage per list, so a director who
 *                    prefers 50 rows is not reset on every visit
 *
 * @param {Array}  items             full result set from the API
 * @param {object} opts
 * @param {string}   opts.key              localStorage namespace, e.g. 'users'
 * @param {object}   opts.schema           { filterName: defaultValue } — names double as URL params
 * @param {Function} opts.filter           (item, filters) => boolean
 * @param {number}   opts.defaultPageSize
 * @param {number[]} opts.sizes
 */

export const PAGE_SIZES = [25, 50, 100];

const PAGE_PARAM = 'page';
const SIZE_PARAM = 'size';

function sizeStorageKey(key) {
  return `acadynex.pagesize.${key}`;
}

function readStoredSize(key, fallback, sizes) {
  if (typeof window === 'undefined') return fallback;
  const raw = Number(storageGet(sizeStorageKey(key)));
  return sizes.includes(raw) ? raw : fallback;
}

export default function usePagedFilter(items, opts) {
  const {
    key,
    schema = {},
    filter,
    sizes = PAGE_SIZES,
    defaultPageSize = 25,
  } = opts;

  const [params, setParams] = useSearchParams();

  // The schema is an object literal at every call site, so it enters the
  // dependency lists only through its serialised shape.
  const schemaKey = JSON.stringify(schema);
  const filterNames = useMemo(() => Object.keys(schema), [schemaKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const filters = useMemo(() => {
    const next = {};
    for (const [name, dflt] of Object.entries(schema)) {
      const fromUrl = params.get(name);
      next[name] = fromUrl === null ? (dflt ?? '') : fromUrl;
    }
    return next;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params, schemaKey]);

  const writeParams = useCallback((patch) => {
    const next = new URLSearchParams(params);
    for (const [name, value] of Object.entries(patch)) {
      if (value === '' || value === null || value === undefined) next.delete(name);
      else next.set(name, String(value));
    }
    setParams(next, { replace: true });
  }, [params, setParams]);

  const applyFilters = useCallback((patch) => {
    // Any filter change can shrink the result; page 9 of a now-3-page list must
    // not render an empty screen.
    writeParams({ ...patch, [PAGE_PARAM]: 1 });
  }, [writeParams]);

  const setFilter = useCallback((name, value) => {
    applyFilters({ [name]: value });
  }, [applyFilters]);

  const resetFilters = useCallback(() => {
    const cleared = {};
    for (const name of filterNames) cleared[name] = '';
    cleared[PAGE_PARAM] = '';
    cleared[SIZE_PARAM] = '';
    writeParams(cleared);
  }, [filterNames, writeParams]);

  // `filter` is re-created inline at each call site, so it cannot be a
  // dependency; the predicate only changes with the page's code, and `filters`
  // is the value it actually reads.
  const filtered = useMemo(() => {
    if (typeof filter !== 'function') return items;
    return items.filter(item => filter(item, filters));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, filters]);

  const storedSize = useMemo(
    () => readStoredSize(key, defaultPageSize, sizes),
    [key, defaultPageSize, sizes],
  );
  const sizeFromUrl = Number(params.get(SIZE_PARAM));
  const pageSize = sizes.includes(sizeFromUrl) ? sizeFromUrl : storedSize;

  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const pageParam = Number(params.get(PAGE_PARAM));
  const page = Number.isFinite(pageParam) && pageParam > 0 ? Math.min(pageParam, pageCount) : 1;

  const setPageSize = useCallback((n) => {
    if (typeof window !== 'undefined') storageSet(sizeStorageKey(key), String(n));
    writeParams({ [SIZE_PARAM]: n, [PAGE_PARAM]: 1 });
  }, [key, writeParams]);

  const setPage = useCallback((n) => {
    writeParams({ [PAGE_PARAM]: Math.max(1, Math.min(n, pageCount)) });
  }, [pageCount, writeParams]);

  const paged = useMemo(
    () => filtered.slice((page - 1) * pageSize, page * pageSize),
    [filtered, page, pageSize],
  );

  const activeFilterCount = useMemo(() => {
    let count = 0;
    for (const name of filterNames) {
      const value = filters[name];
      if (value && value !== (schema[name] ?? '')) count += 1;
    }
    return count;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filters, filterNames]);

  return {
    filters,
    filtered,
    paged,
    page,
    setPage,
    pageSize,
    setPageSize,
    sizes,
    pageCount,
    total: filtered.length,
    from: filtered.length === 0 ? 0 : (page - 1) * pageSize + 1,
    to: Math.min(page * pageSize, filtered.length),
    setFilter,
    applyFilters,
    resetFilters,
    activeFilterCount,
  };
}
