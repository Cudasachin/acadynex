import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../services/api';
import { storageGet, storageSet, storageRemove } from '../utils/storageKeys';
import { useAuthStore } from '../stores/authStore';
import { SearchIcon } from './Icon';

/**
 * GlobalSearch — one palette for "where is that student / cohort / receipt /
 * lead", scoped server-side to what this role's tenant and batches allow.
 *
 * The endpoint returns both the legacy flat arrays and a grouped view
 * (`groups.students|cohorts|payments|leads` = `{ items, total }`). We render the
 * grouped view and fall back to the flat arrays if an older server answers.
 */

const RECENTS_KEY = 'acadynex.global-search.recents';
const MIN_TERM = 2;
const MAX_RECENTS = 5;
const DEBOUNCE_MS = 250;

const GROUP_ORDER = ['students', 'cohorts', 'payments', 'leads'];
const GROUP_LABELS = {
  students: 'Students',
  cohorts: 'Cohorts',
  payments: 'Payments',
  leads: 'Demo leads',
};

function readRecents() {
  if (typeof window === 'undefined') return [];
  try {
    const parsed = JSON.parse(storageGet(RECENTS_KEY) || '[]');
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((value) => typeof value === 'string' && value.trim().length >= MIN_TERM)
      .slice(0, MAX_RECENTS);
  } catch {
    return [];
  }
}

function normalizeResults(data) {
  if (data && data.groups) return data;
  const fallback = (rows) => {
    const items = Array.isArray(rows) ? rows.slice(0, 5) : [];
    return { items, total: Array.isArray(rows) ? rows.length : 0 };
  };
  return {
    ...data,
    groups: {
      students: fallback(data?.students),
      cohorts: fallback(data?.batches),
      payments: fallback(data?.receipts),
      leads: fallback(data?.leads),
    },
  };
}

/** Case-insensitive match highlighting without building a RegExp from input. */
function Highlight({ text, query }) {
  const value = String(text ?? '');
  const needle = String(query ?? '').trim();
  if (!needle) return value;

  const haystack = value.toLowerCase();
  const target = needle.toLowerCase();
  const parts = [];
  let cursor = 0;
  let at = haystack.indexOf(target);

  while (at !== -1) {
    if (at > cursor) parts.push({ value: value.slice(cursor, at), hit: false });
    parts.push({ value: value.slice(at, at + needle.length), hit: true });
    cursor = at + needle.length;
    at = haystack.indexOf(target, cursor);
  }
  if (!parts.length) return value;
  if (cursor < value.length) parts.push({ value: value.slice(cursor), hit: false });

  return parts.map((part, i) =>
    part.hit ? (
      <mark
        key={i}
        className="rounded-seg bg-acc-tint px-0.5 font-semibold text-acc-ink"
      >
        {part.value}
      </mark>
    ) : (
      <span key={i}>{part.value}</span>
    )
  );
}

function optionId(index) {
  return `global-search-option-${index}`;
}

function titleFor(groupKey, item) {
  if (groupKey === 'students') return item.name || 'Unnamed student';
  if (groupKey === 'cohorts') return item.name || 'Untitled cohort';
  if (groupKey === 'payments') return item.student_name || `Payment #${item.id}`;
  return item.full_name || 'Unnamed lead';
}

function subtitleFor(groupKey, item) {
  if (groupKey === 'students') {
    return [
      item.roll_number ? `Roll ${item.roll_number}` : null,
      item.email || null,
    ].filter(Boolean).join(' · ') || 'Student';
  }
  if (groupKey === 'cohorts') {
    return [
      item.course_title || null,
      item.is_active === false ? 'Inactive' : null,
    ].filter(Boolean).join(' · ') || 'Cohort';
  }
  if (groupKey === 'payments') {
    const amount = Number(item.amount);
    return [
      Number.isFinite(amount) ? `₹${amount.toLocaleString('en-IN')}` : null,
      item.receipt_number
        ? `Receipt ${item.receipt_number}`
        : item.transaction_id
          ? `Txn ${item.transaction_id}`
          : `Payment #${item.id}`,
      item.batch_name || null,
    ].filter(Boolean).join(' · ');
  }
  return [
    item.phone || null,
    item.status ? String(item.status).replace(/_/g, ' ') : null,
    item.course_title || null,
  ].filter(Boolean).join(' · ') || 'Demo lead';
}

function routeFor(groupKey, item, role, query) {
  if (groupKey === 'students') {
    // There is no per-student route in the shell, so land on the roster the
    // role can actually open and carry the term into its URL filter.
    const filter = encodeURIComponent(item.name || item.email || query);
    if (role === 'teacher') return `/dashboard/my-students?search=${filter}`;
    if (role === 'admin' || role === 'sub_admin') return `/dashboard/users?search=${filter}`;
    return `/admin/batches?search=${filter}`;
  }
  if (groupKey === 'cohorts') {
    // /admin/batches/:id is admin/sub-admin/partner only; teachers and students
    // get the course list instead of a 403.
    if (role === 'teacher' || role === 'student') {
      return `/dashboard/courses?search=${encodeURIComponent(item.name || item.course_title || query)}`;
    }
    return `/admin/batches/${item.id}`;
  }
  if (groupKey === 'payments') {
    const filter = encodeURIComponent(item.receipt_number || item.transaction_id || query);
    if (role === 'student') return `/dashboard/my-payments?search=${filter}`;
    return `/dashboard/payments?search=${filter}`;
  }
  return '/dashboard/demo-requests';
}

export default function GlobalSearch() {
  const user = useAuthStore((s) => s.user);
  const role = user?.role || 'student';
  const navigate = useNavigate();

  const [term, setTerm] = useState('');
  const [results, setResults] = useState(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [recents, setRecents] = useState(readRecents);

  const boxRef = useRef(null);
  const inputRef = useRef(null);
  const ctrlRef = useRef(null);
  const termRef = useRef('');

  const trimmedNow = term.trim();
  // Reset/start the search UI when the term changes, during render via the
  // previous-value comparison react.dev prescribes. The old effect did this
  // with synchronous setState right after render — the cascading render
  // set-state-in-effect flags. The effect below is left with only the
  // external system work (aborting the in-flight request, scheduling the
  // debounce); its results still land in callbacks.
  const [prevTerm, setPrevTerm] = useState(term);
  if (term !== prevTerm) {
    setPrevTerm(term);
    if (trimmedNow.length < MIN_TERM) {
      setResults(null);
      setBusy(false);
      setError('');
    } else {
      setBusy(true);
      setError('');
    }
  }

  // Debounced, abortable fetch. 250 ms is short enough to feel live but long
  // enough that "ananya" costs one request, not six.
  useEffect(() => {
    const trimmed = term.trim();
    termRef.current = trimmed;

    if (trimmed.length < MIN_TERM) {
      ctrlRef.current?.abort();
      return undefined;
    }

    const timer = setTimeout(async () => {
      ctrlRef.current?.abort();
      const ctrl = new AbortController();
      ctrlRef.current = ctrl;
      try {
        const { data } = await api.get('/admin/search', {
          params: { q: trimmed },
          signal: ctrl.signal,
        });
        if (termRef.current !== trimmed || ctrlRef.current !== ctrl) return;
        setResults(normalizeResults(data));
        setActiveIndex(0);
        setOpen(true);
      } catch (err) {
        const aborted = err?.name === 'CanceledError' || err?.code === 'ERR_CANCELED';
        if (aborted) return;
        if (termRef.current === trimmed && ctrlRef.current === ctrl) {
          setResults(null);
          setError('Search is unavailable right now. Try again in a moment.');
        }
      } finally {
        if (termRef.current === trimmed && ctrlRef.current === ctrl) setBusy(false);
      }
    }, DEBOUNCE_MS);

    return () => clearTimeout(timer);
  }, [term]);

  useEffect(() => () => ctrlRef.current?.abort(), []);

  // Cmd/Ctrl+K focuses the box from anywhere; click-away and tab-away close it.
  // Escape is NOT handled here — a document-level Escape closed this palette
  // while a Modal was open on top of it. It lives on the box itself now.
  useEffect(() => {
    const onDown = (event) => {
      if (boxRef.current && !boxRef.current.contains(event.target)) setOpen(false);
    };
    const onKey = (event) => {
      const key = String(event.key || '').toLowerCase();
      if ((event.metaKey || event.ctrlKey) && !event.altKey && key === 'k') {
        event.preventDefault();
        inputRef.current?.focus();
        setOpen(true);
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, []);

  // Tabbing out of the box leaves the panel open (mousedown never fires), so
  // focus leaving the widget closes it.
  const onBlurBox = (event) => {
    if (!event.relatedTarget || !boxRef.current?.contains(event.relatedTarget)) setOpen(false);
  };

  const onBoxKeyDown = (event) => {
    if (event.key !== 'Escape') return;
    event.stopPropagation();
    setOpen(false);
  };

  const trimmed = term.trim();
  const hasQuery = trimmed.length >= MIN_TERM;
  const fresh = results && results.query === trimmed ? results : null;

  const groups = fresh
    ? GROUP_ORDER.map((key) => {
        const group = fresh.groups?.[key] || { items: [], total: 0 };
        const items = Array.isArray(group.items) ? group.items : [];
        return {
          key,
          label: GROUP_LABELS[key],
          items,
          total: Number(group.total) || items.length,
        };
      }).filter((group) => group.items.length > 0)
    : [];

  // Flatten in render order so Arrow keys and Enter share one index space.
  const flatItems = [];
  const sections = groups.map((group) => ({
    ...group,
    entries: group.items.map((item) => {
      const entry = {
        key: `${group.key}-${item.id}`,
        groupKey: group.key,
        item,
        index: flatItems.length,
      };
      flatItems.push(entry);
      return entry;
    }),
  }));

  const totalMatches = groups.reduce((sum, group) => sum + group.total, 0);
  const showList = hasQuery && !error && !!fresh && totalMatches > 0;
  const showNoResults = hasQuery && !busy && !error && !!fresh && totalMatches === 0;
  const showSearching = hasQuery && busy && !fresh && !error;
  const activeEntry = open && showList ? flatItems[activeIndex] : null;

  // Keep the highlighted row in view during keyboard navigation.
  useEffect(() => {
    if (!open) return;
    const element = document.getElementById(optionId(activeIndex));
    if (element) element.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open, results]);

  const statusText = !hasQuery
    ? ''
    : error
      ? error
      : showSearching
        ? `Searching for ${trimmed}`
        : showNoResults
          ? `No results for ${trimmed}`
          : showList
            ? `${flatItems.length}${totalMatches > flatItems.length ? ` of ${totalMatches}` : ''} results`
            : '';

  const remember = (value) => {
    const text = value.trim();
    if (text.length < MIN_TERM) return;
    const next = [text, ...recents.filter((recent) => recent.toLowerCase() !== text.toLowerCase())]
      .slice(0, MAX_RECENTS);
    setRecents(next);
    try {
      storageSet(RECENTS_KEY, JSON.stringify(next));
    } catch {
      // Private mode / storage disabled — recents are a convenience, not state.
    }
  };

  const clearRecents = () => {
    setRecents([]);
    try {
      storageRemove(RECENTS_KEY);
    } catch {
      // Ignore storage failures for the same reason.
    }
  };

  const choose = (entry) => {
    remember(trimmed);
    setOpen(false);
    setActiveIndex(0);
    navigate(routeFor(entry.groupKey, entry.item, role, trimmed));
  };

  const onInputKeyDown = (event) => {
    if (event.key === 'ArrowDown') {
      if (!flatItems.length) return;
      event.preventDefault();
      setOpen(true);
      setActiveIndex((index) => (index + 1) % flatItems.length);
    } else if (event.key === 'ArrowUp') {
      if (!flatItems.length) return;
      event.preventDefault();
      setOpen(true);
      setActiveIndex((index) => (index <= 0 ? flatItems.length - 1 : index - 1));
    } else if (event.key === 'Enter') {
      if (flatItems[activeIndex]) {
        event.preventDefault();
        choose(flatItems[activeIndex]);
      } else if (!hasQuery && recents[0]) {
        event.preventDefault();
        setTerm(recents[0]);
        inputRef.current?.focus();
      }
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    }
  };

  return (
    <div
      ref={boxRef}
      onBlur={onBlurBox}
      onKeyDown={onBoxKeyDown}
      className="relative flex-1 max-w-md"
    >
      <label htmlFor="global-search" className="sr-only">
        Search students, cohorts, payments and demo leads
      </label>
      <div className="flex items-center gap-2 h-10 px-3 rounded-ctrl bg-card border border-hair focus-within:border-acc focus-within:ring-2 focus-within:ring-acc/25">
        <SearchIcon className="w-4 h-4 text-ink-4 shrink-0" aria-hidden="true" />
        <input
          ref={inputRef}
          id="global-search"
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-haspopup="listbox"
          aria-controls={open ? 'global-search-panel' : undefined}
          aria-autocomplete="list"
          aria-activedescendant={activeEntry ? optionId(activeEntry.index) : undefined}
          value={term}
          onChange={(event) => {
            setTerm(event.target.value);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={onInputKeyDown}
          placeholder="Search students, cohorts, payments, leads…"
          className="flex-1 min-w-0 bg-transparent text-sm text-ink placeholder:text-ink-4 focus:outline-none"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="go"
        />
        {busy ? (
          <span
            className="h-3 w-3 shrink-0 animate-spin rounded-full border-2 border-acc border-t-transparent"
            aria-hidden="true"
          />
        ) : (
          <kbd className="hidden sm:inline-flex shrink-0 items-center rounded border border-hair bg-tile px-1.5 py-0.5 font-mono text-micro text-ink-4">
            Ctrl K
          </kbd>
        )}
      </div>

      <p className="sr-only" role="status" aria-live="polite">{statusText}</p>

      {open && (
        <div
          id="global-search-panel"
          role="listbox"
          aria-label="Search results"
          className="absolute right-0 left-0 top-full z-popover mt-2 max-h-[70dvh] overflow-y-auto rounded-inner border border-hair bg-card p-1.5 shadow-e-float"
        >
          {error && hasQuery && (
            <div className="px-3 py-5 text-center" role="presentation">
              <p className="text-sm font-semibold text-ink">Search is unavailable</p>
              <p className="mt-1 text-xs leading-relaxed text-ink-4">{error}</p>
            </div>
          )}

          {!hasQuery && (
            <div role="presentation">
              {recents.length > 0 ? (
                <>
                  <div className="flex items-center justify-between px-2 pt-1 pb-1">
                    <p className="text-micro font-semibold uppercase tracking-wide text-ink-4">Recent searches</p>
                    <button
                      type="button"
                      onClick={clearRecents}
                      className="cursor-pointer rounded px-1.5 py-0.5 text-micro font-semibold text-ink-4 hover:bg-tile hover:text-ink-2"
                    >
                      Clear
                    </button>
                  </div>
                  <div className="space-y-0.5">
                    {recents.map((recent) => (
                      <button
                        key={recent}
                        type="button"
                        onClick={() => {
                          setTerm(recent);
                          inputRef.current?.focus();
                        }}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-ctrl px-2 py-2 text-left text-sm text-ink-2 transition-colors hover:bg-tile"
                      >
                        <SearchIcon className="h-3.5 w-3.5 shrink-0 text-ink-4" aria-hidden="true" />
                        <span className="truncate">{recent}</span>
                      </button>
                    ))}
                  </div>
                  <p className="mt-2 border-t border-hair px-3 pt-2 text-micro text-ink-4">
                    Type at least {MIN_TERM} characters to search.
                  </p>
                </>
              ) : (
                <div className="px-3 py-4">
                  <p className="text-sm font-semibold text-ink">Search your institute</p>
                  <p className="mt-1 text-xs leading-relaxed text-ink-4">
                    Students by name, roll number, email or phone; cohorts by name or course;
                    receipts by student, receipt or transaction; and demo leads by name or phone.
                    Type at least {MIN_TERM} characters.
                  </p>
                </div>
              )}
            </div>
          )}

          {showSearching && (
            <div className="flex items-center gap-2 px-3 py-4" role="presentation">
              <span
                className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-acc border-t-transparent"
                aria-hidden="true"
              />
              <span className="text-sm text-ink-3">Searching for “{trimmed}”…</span>
            </div>
          )}

          {showNoResults && (
            <div className="px-3 py-6 text-center" role="presentation">
              <p className="text-sm font-semibold text-ink">No matches for “{trimmed}”</p>
              <p className="mt-1 text-xs leading-relaxed text-ink-4">
                Check the spelling, or try a roll number, phone number, receipt number or transaction ID.
              </p>
              <button
                type="button"
                onClick={() => {
                  setTerm('');
                  inputRef.current?.focus();
                }}
                className="mt-3 inline-flex cursor-pointer items-center rounded-ctrl border border-hair bg-card px-3 py-1.5 text-xs font-semibold text-ink-2 transition-colors hover:bg-tile"
              >
                Clear search
              </button>
            </div>
          )}

          {showList && (
            <div className="space-y-1">
              {sections.map((section) => (
                <div
                  key={section.key}
                  role="group"
                  aria-label={`${section.label}: ${section.total} result${section.total === 1 ? '' : 's'}`}
                >
                  <div
                    className="flex items-center justify-between px-2 pt-2 pb-1"
                    aria-hidden="true"
                  >
                    <p className="text-micro font-semibold uppercase tracking-wide text-ink-4">
                      {section.label}
                    </p>
                    <span className="rounded-full bg-tile px-1.5 py-0.5 font-mono text-micro text-ink-3">
                      {section.total}
                    </span>
                  </div>
                  <div className="space-y-0.5">
                    {section.entries.map((entry) => {
                      const active = activeIndex === entry.index;
                      return (
                        <button
                          key={entry.key}
                          id={optionId(entry.index)}
                          type="button"
                          role="option"
                          aria-selected={active}
                          tabIndex={-1}
                          onMouseDown={(event) => event.preventDefault()}
                          onMouseEnter={() => setActiveIndex(entry.index)}
                          onClick={() => choose(entry)}
                          className={`flex w-full cursor-pointer items-start gap-2.5 rounded-ctrl px-2 py-2 text-left transition-colors ${
                            active ? 'bg-acc-tint' : 'hover:bg-tile'
                          }`}
                        >
                          <span
                            className={`mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-acc ${active ? 'opacity-100' : 'opacity-40'}`}
                            aria-hidden="true"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium text-ink">
                              <Highlight text={titleFor(entry.groupKey, entry.item)} query={trimmed} />
                            </span>
                            <span className="mt-0.5 block truncate text-xs text-ink-4">
                              <Highlight text={subtitleFor(entry.groupKey, entry.item)} query={trimmed} />
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
              <div
                className="mt-1 flex items-center justify-between gap-2 border-t border-hair px-2 pt-2 pb-1 text-micro text-ink-4"
                aria-hidden="true"
              >
                <span>Arrow keys navigate · Enter opens · Esc close</span>
                <span>
                  {flatItems.length}
                  {totalMatches > flatItems.length ? ` of ${totalMatches}` : ''} shown
                </span>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
