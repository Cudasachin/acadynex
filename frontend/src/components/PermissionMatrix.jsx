import { useMemo } from 'react';
import Segmented from './Segmented';
import Button from './Button';
import { useConfirm } from '../hooks/useConfirm';
import { FALLBACK_CATALOGUE } from '../permissions/catalogue';
import { flattenModules } from '../permissions/usePermissionCatalogue';

/**
 * PermissionMatrix — the one control that grants a manager (sub_admin) access
 * to a module. Both places in AdminUsersPage that used to hand-maintain their
 * own module list now render this component, so the create form and the
 * permissions dialog cannot drift from each other, and neither can drift from
 * the catalogue the backend enforces.
 *
 * Props:
 *   value      { [key]: { read, write } }  — the shape the backend stores
 *   onChange   (nextValue) => void         — receives the same shape, whole
 *   catalogue  the `usePermissionCatalogue()` result, or a raw catalogue
 *              payload. Falls back to the built-in copy if absent.
 *   disabled   boolean
 *
 * Rules baked in here, because they are the ones admins get wrong:
 *   - Write implies read. Choosing Write sets both; turning Read off clears
 *     Write, so an unreadable-but-writable module cannot be saved.
 *   - `toggle: 'single'` modules (announcements) get one Access switch whose
 *     stored value is { read: true, write: true } — which is exactly how the
 *     backend's requirePermission('announcements') decides access.
 *   - `sensitive` modules are marked and warned about, never silently granted.
 *
 * Theme notes: severity rides on a left rail (`border-l-warn`) over `bg-inset`
 * rather than a cream tint, because `bg-*-tint` is light-theme-only and a
 * near-white label on it disappears in dark mode. Colour is never the only
 * signal — every state also carries its word.
 */

const LEVEL_OPTIONS = [
  { value: 'none', label: 'None' },
  { value: 'read', label: 'Read' },
  { value: 'write', label: 'Write' },
];

const SENSITIVE_WARNING = 'Sensitive module: granting this is a deliberate act, not part of a routine setup.';

function levelOf(entry, module) {
  const val = entry || {};
  if (module && module.toggle === 'single') return val.read || val.write ? 'write' : 'none';
  if (!val.read) return 'none';
  return val.write ? 'write' : 'read';
}

function Switch({ checked, onChange, disabled, label }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors duration-150 ease-soft cursor-pointer disabled:cursor-not-allowed ${
        checked ? 'bg-ok' : 'bg-tiledeep'
      }`}
    >
      <span
        className={`absolute left-0.5 h-5 w-5 rounded-full bg-card shadow-e-pill transition-transform duration-150 ease-soft ${
          checked ? 'translate-x-5' : 'translate-x-0'
        }`}
        aria-hidden="true"
      />
      <span className="sr-only">{checked ? 'Access granted' : 'No access'}</span>
    </button>
  );
}

export default function PermissionMatrix({ value, onChange, catalogue, disabled = false }) {
  const confirm = useConfirm();
  // Accept either the hook result or a raw payload; both carry `groups`.
  const source = catalogue && Array.isArray(catalogue.groups) && catalogue.groups.length > 0
    ? catalogue
    : FALLBACK_CATALOGUE;

  const groups = source.groups;
  const modules = useMemo(() => flattenModules(source), [source]);
  const total = modules.length;

  const safe = value || {};
  const grantedCount = modules.filter((module) => {
    const entry = safe[module.key];
    return Boolean(entry && (entry.read || entry.write));
  }).length;
  const writeCount = modules.filter((module) => Boolean(safe[module.key]?.write)).length;

  const commit = (key, entry) => onChange?.({ ...safe, [key]: entry });

  const setLevel = (module, level) => {
    if (module.toggle === 'single') {
      commit(module.key, level === 'none' ? { read: false, write: false } : { read: true, write: true });
      return;
    }
    if (level === 'write') commit(module.key, { read: true, write: true });
    else if (level === 'read') commit(module.key, { read: true, write: false });
    // Read off means write off too: a module nobody may read must not be
    // writable. This is the whole reason the pair lives here and not in a
    // checkbox loop.
    else commit(module.key, { read: false, write: false });
  };

  const grantAllRead = () => {
    const next = {};
    for (const module of modules) {
      next[module.key] = module.toggle === 'single'
        ? { read: true, write: true }
        : { read: true, write: false };
    }
    onChange?.(next);
  };

  const revokeAll = () => {
    const next = {};
    for (const module of modules) next[module.key] = { read: false, write: false };
    onChange?.(next);
  };

  const confirmClearAll = async () => {
    if (
      !(await confirm({
        title: 'Revoke every grant?',
        message: `Access to all ${modules.length} modules is removed for this manager.`,
        confirmLabel: 'Revoke all',
      }))
    ) {
      return;
    }
    revokeAll();
  };

  return (
    <fieldset
      disabled={disabled}
      className="m-0 min-w-0 border-0 p-0 disabled:opacity-60"
      aria-label="Manager module permissions"
    >
      {/* Toolbar: running count plus the two bulk actions that used to mean
          different things in the two dialogs. */}
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5">
        <p className="text-fine font-semibold text-ink-2">
          <span className="font-mono tabular-nums">{grantedCount}</span>
          {' '}of{' '}
          <span className="font-mono tabular-nums">{total}</span>
          {' '}modules granted
          {writeCount > 0 && (
            <span className="text-ink-4"> · {writeCount} with write</span>
          )}
        </p>
        <div className="flex items-center gap-1.5">
          <Button type="button" size="xs" variant="secondary" onClick={grantAllRead}>
            Grant all read
          </Button>
          {/* Revoking every grant is the one action here that cannot be
              undone by scrolling back for the previous value, and it used to
              fire on a single click. */}
          <Button type="button" size="xs" variant="ghost" onClick={confirmClearAll}>
            Clear everything
          </Button>
        </div>
      </div>

      {catalogue && catalogue.fromServer === false && (
        <p className="mb-2.5 rounded-ctrl border border-hair bg-inset px-2.5 py-1.5 text-fine text-ink-3">
          {catalogue.note || 'Showing the built-in module list; the server catalogue could not be reached.'}
        </p>
      )}

      <div className="space-y-3.5">
        {groups.map((group) => (
          <section key={group.name}>
            <h4 className="mb-1.5 text-micro font-semibold uppercase tracking-[0.12em] text-ink-4 font-mono">
              {group.name}
            </h4>
            <div className="space-y-1.5">
              {(group.modules || []).map((module) => {
                const entry = safe[module.key];
                const level = levelOf(entry, module);
                const single = module.toggle === 'single';
                const on = single ? level !== 'none' : null;

                // Severity rail: sensitive modules always read as deliberate.
                // Otherwise the rail tracks the grant, so the list is scannable
                // without leaning on the segmented control's fill.
                const rail = module.sensitive
                  ? 'border-l-4 border-l-warn'
                  : level === 'write'
                    ? 'border-l-4 border-l-acc'
                    : level === 'read'
                      ? 'border-l-4 border-l-hair'
                      : 'border-l-4 border-l-transparent';

                return (
                  <div
                    key={module.key}
                    className={`flex flex-wrap items-start justify-between gap-x-3 gap-y-2 rounded-ctrl border border-hair bg-inset p-2.5 sm:flex-nowrap ${rail}`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-label-sm font-semibold text-ink">{module.label}</span>
                        {module.sensitive && (
                          <span className="inline-flex items-center gap-1.5 rounded-full border border-hair bg-card px-2 py-0.5 text-micro font-semibold uppercase tracking-wide text-ink-2">
                            <span className="w-1.5 h-1.5 rounded-full bg-warn" aria-hidden="true" />
                            Sensitive
                          </span>
                        )}
                        {single && (
                          <span className="text-micro font-medium text-ink-4">single switch</span>
                        )}
                      </div>
                      {module.description && (
                        <p className="mt-0.5 text-fine text-ink-3">{module.description}</p>
                      )}
                      {module.sensitive && (
                        <p className="mt-1 text-fine text-ink-2">{SENSITIVE_WARNING}</p>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      {single ? (
                        <>
                          <span className={`text-fine font-semibold ${on ? 'text-ink' : 'text-ink-3'}`}>
                            {on ? 'Access' : 'No access'}
                          </span>
                          <Switch
                            checked={Boolean(on)}
                            label={`${module.label} access`}
                            disabled={disabled}
                            onChange={(next) => setLevel(module, next ? 'write' : 'none')}
                          />
                        </>
                      ) : (
                        <Segmented
                          size="sm"
                          ariaLabel={`${module.label} access level`}
                          value={level}
                          options={LEVEL_OPTIONS}
                          onChange={(next) => setLevel(module, next)}
                        />
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ))}
      </div>
    </fieldset>
  );
}
