/**
 * Shared parsing for list endpoints.
 *
 * The dashboard grids need server-side search, sorting and paging, but the
 * same endpoints are also called by dropdowns elsewhere in the app that expect
 * the complete list. So paging only switches on when the caller ASKS for it
 * (`page` or `per_page` present) — a bare `GET /api/batches` still returns
 * every batch, exactly as before.
 *
 * Sorting is driven by a whitelist of public field → SQL expression. A field
 * that is not on the list is ignored rather than interpolated, so there is no
 * way to smuggle SQL in through the sort parameter.
 */
'use strict';

const MAX_PER_PAGE = 100;
const MIN_PER_PAGE = 5;
const DEFAULT_PER_PAGE = 25;
const MAX_SEARCH = 120;

function clampInt(value, min, max, fallback) {
  const n = parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * @param {Request} req
 * @param {object} options
 * @param {Record<string,string>} options.sortable  public field -> SQL expression
 * @param {string|null} options.defaultSort
 * @param {'asc'|'desc'} options.defaultDir
 */
function parseListQuery(req, options = {}) {
  const { sortable = {}, defaultSort = null, defaultDir = 'desc' } = options;
  const q = req.query || {};

  const paged = q.page !== undefined || q.per_page !== undefined;
  const page = clampInt(q.page, 1, 100000, 1);
  const perPage = clampInt(q.per_page, MIN_PER_PAGE, MAX_PER_PAGE, DEFAULT_PER_PAGE);

  const search = String(q.search || q.q || '').trim().slice(0, MAX_SEARCH);

  const requestedSort = String(q.sort || '').trim();
  const hasRequested = Object.prototype.hasOwnProperty.call(sortable, requestedSort);
  const sort = hasRequested ? requestedSort : defaultSort;

  const rawDir = String(q.dir || q.sortOrder || '').toLowerCase();
  const dir = rawDir === 'asc' || rawDir === 'desc' ? rawDir : defaultDir;

  return {
    paged,
    page,
    perPage,
    offset: (page - 1) * perPage,
    limit: perPage,
    search,
    sort,
    dir,
    // The caller appends this itself; `null` means "keep your own ORDER BY".
    sortSql: sort && sortable[sort] ? `${sortable[sort]} ${dir === 'asc' ? 'ASC' : 'DESC'}` : null,
  };
}

/** Build the `pagination` block a grid expects. */
function paginationBlock(query, total) {
  return {
    page: query.page,
    per_page: query.perPage,
    total,
    total_pages: Math.max(1, Math.ceil(total / query.perPage)),
  };
}

/** `%term%` for an ILIKE parameter. */
function likeParam(term) {
  return `%${term}%`;
}

module.exports = { parseListQuery, paginationBlock, likeParam };
