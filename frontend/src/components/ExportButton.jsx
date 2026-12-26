import { useEffect, useId, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import Button from './Button';
import api from '../services/api';

/**
 * ExportButton — the single export entry point for the admin lists.
 *
 * Contract (backend is being built against this exact shape):
 *   GET /api/reports/export/:kind?format=csv|xlsx&<list filters…>
 *   -> 200 text/csv | application/vnd.openxmlformats-officedocument.spreadsheetml.sheet
 *      with Content-Disposition: attachment; filename="..."
 *   -> 4xx/5xx { error: "…" }
 *
 * Behaviour:
 *  - the stream is fetched with the shared axios instance so the bearer token and
 *    the tenant scoping travel with it, then handed to the browser as a blob.
 *  - a graceful error state is mandatory, not optional: a director clicking
 *    "Export dues" on a build where the endpoint is not deployed yet must get a
 *    clear "not available" message, not a spinner that never ends or a
 *    downloaded 1 KB file full of `{}`.
 *  - 404/405/501 are treated as "not wired up yet" and phrased as such.
 *
 * Formats are offered as a small menu (§5 C06): rows h36, Esc closes, focus
 * returns to the trigger.
 */

const FORMATS = [
  { id: 'csv', label: 'CSV', hint: 'Opens in Google Sheets / Excel' },
  { id: 'xlsx', label: 'Excel (.xlsx)', hint: 'Formatted workbook' },
];

const NOT_DEPLOYED = new Set([404, 405, 501]);

function filenameFromDisposition(header, kind, format) {
  if (!header) return null;
  const star = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (star) { try { return decodeURIComponent(star[1]); } catch { /* fall through */ } }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain ? plain[1] : `${kind}.${format === 'xlsx' ? 'xlsx' : 'csv'}`;
}

// A server that 500s with a JSON body still lands here as a Blob, because the
// request asked for binary. Read it so the UI can show the real reason.
async function extractError(blob) {
  try {
    if (blob.type && blob.type.includes('json')) {
      const parsed = JSON.parse(await blob.text());
      return parsed.error || parsed.message;
    }
  } catch {
    /* not JSON — fall back to the generic wording below */
  }
  return null;
}

export default function ExportButton({
  kind,
  filters = {},
  label = 'Export',
  formats = FORMATS,
  size = 'xs',
  variant = 'secondary',
  className = '',
  disabled = false,
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(null);
  const [unavailable, setUnavailable] = useState(false);
  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const menuId = useId();

  useEffect(() => {
    if (!open) return undefined;
    const onDocDown = (e) => {
      if (rootRef.current && !rootRef.current.contains(e.target)) setOpen(false);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') {
        setOpen(false);
        triggerRef.current?.focus();
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        rootRef.current?.querySelector('[role="menuitem"]')?.focus();
      }
    };
    document.addEventListener('mousedown', onDocDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const download = async (format) => {
    setOpen(false);
    setBusy(format);
    setUnavailable(false);
    try {
      const params = { format };
      for (const [key, value] of Object.entries(filters)) {
        if (value !== '' && value !== null && value !== undefined) params[key] = value;
      }
      const res = await api.get(`/reports/export/${kind}`, {
        params,
        responseType: 'blob',
        timeout: 120000,
      });

      const name = filenameFromDisposition(res.headers['content-disposition'], kind, format)
        || `${kind}-${new Date().toISOString().slice(0, 10)}.${format === 'xlsx' ? 'xlsx' : 'csv'}`;
      const url = URL.createObjectURL(res.data);
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      // Give the click a tick to start before the object URL is revoked.
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      toast.success(`${name} downloaded`);
    } catch (err) {
      const status = err?.response?.status;
      if (NOT_DEPLOYED.has(status)) {
        setUnavailable(true);
        toast.error('Exports are not available on this server yet');
      } else {
        const detail = (err?.response?.data instanceof Blob
          ? await extractError(err.response.data)
          : err?.response?.data?.error) || err?.message;
        toast.error(detail || 'Export failed — please try again');
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={`relative shrink-0 ${className}`} ref={rootRef}>
      <Button
        ref={triggerRef}
        size={size}
        variant={variant}
        disabled={disabled || Boolean(busy)}
        onClick={() => setOpen(v => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        className="cursor-pointer"
      >
        {busy ? (
          <span
            className="w-3.5 h-3.5 rounded-full border-2 border-acc-hair border-t-acc animate-spin"
            aria-hidden="true"
          />
        ) : (
          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24" strokeWidth={2} aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M4 16v1.5A2.5 2.5 0 006.5 20h11a2.5 2.5 0 002.5-2.5V16M12 4v11m0 0l-4-4m4 4l4-4" />
          </svg>
        )}
        <span>{busy ? 'Preparing…' : label}</span>
      </Button>

      {open && (
        <div
          id={menuId}
          role="menu"
          aria-label="Choose an export format"
          className="absolute right-0 top-full mt-2 min-w-[210px] rounded-inner bg-card border border-hair shadow-e-float p-2 z-popover"
        >
          {formats.map(f => (
            <button
              key={f.id}
              role="menuitem"
              type="button"
              onClick={() => download(f.id)}
              className="w-full h-auto px-3 py-2 rounded-ctrl flex flex-col items-start text-left hover:bg-inset transition-colors duration-[120ms] cursor-pointer"
            >
              <span className="text-label-sm font-semibold text-ink">{f.label}</span>
              <span className="text-micro text-ink-3">{f.hint}</span>
            </button>
          ))}
        </div>
      )}

      {unavailable && (
        <p role="status" className="absolute right-0 top-full mt-1.5 w-56 text-micro font-medium text-bad-ink bg-bad-tint border border-bad/20 rounded-ctrl px-2.5 py-1.5 shadow-e-card">
          This server has no export endpoint yet — ask your Acadynex installer to enable reports.
        </p>
      )}
    </div>
  );
}
