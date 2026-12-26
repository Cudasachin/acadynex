import { useCallback, useMemo, useRef, useState } from 'react';
import Modal from './Modal';
import Button from './Button';
import { ConfirmContext } from '../hooks/useConfirm';

// ─── ConfirmDialog ───────────────────────────────────────────────────────────
// `window.confirm` was used at ~20 call sites. It cannot be themed, it blocks
// the main thread (so a slow page looks frozen while it waits), its buttons are
// "OK"/"Cancel" whatever is being destroyed, and Safari can suppress it after
// repeated use — meaning a delete silently stopped asking. This is the drop-in
// replacement, promise-based:
//
//   const confirm = useConfirm();
//   if (!(await confirm({ title: 'Delete user', message: '…', confirmLabel: 'Delete' }))) return;
//
// A bare string works too, mirroring `window.confirm('…')`. Mount
// <ConfirmProvider> once (App.jsx); the hook itself lives in hooks/useConfirm.js
// so this file exports components only and keeps Fast Refresh working.

const DEFAULTS = {
  title: 'Are you sure?',
  message: '',
  detail: '',
  confirmLabel: 'Confirm',
  cancelLabel: 'Cancel',
  tone: 'danger',
};

function ConfirmDialogView({ options, onResolve }) {
  return (
    <Modal
      open={Boolean(options)}
      onClose={() => onResolve(false)}
      size="sm"
      hideClose
      labelledBy="confirm-dialog-title"
    >
      {options && (
        <div className="text-center">
          <h3 id="confirm-dialog-title" className="text-lg font-bold text-ink mb-1.5">
            {options.title}
          </h3>
          {options.message && (
            <p className="text-sm text-ink-3 leading-relaxed">{options.message}</p>
          )}
          {options.detail && (
            <p className="text-fine text-ink-4 mt-1.5 font-mono break-all">{options.detail}</p>
          )}
          <div className="flex gap-2.5 mt-5">
            <Button
              variant={options.tone === 'primary' ? 'primary' : 'danger'}
              className="flex-1"
              onClick={() => onResolve(true)}
            >
              {options.confirmLabel}
            </Button>
            {/* Cancel takes focus: the keyboard default on a confirmation must
                never be the destructive one. */}
            <Button
              variant="secondary"
              className="flex-1"
              data-autofocus
              onClick={() => onResolve(false)}
            >
              {options.cancelLabel}
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

export function ConfirmProvider({ children }) {
  const [options, setOptions] = useState(null);
  const resolver = useRef(null);

  const confirm = useCallback((input) => {
    const next = typeof input === 'string' ? { message: input } : input;
    return new Promise((resolve) => {
      // A second confirm() while one is open would orphan the first promise;
      // settle it as cancelled instead of hanging its caller forever.
      resolver.current?.(false);
      resolver.current = resolve;
      setOptions({ ...DEFAULTS, ...next });
    });
  }, []);

  const handleResolve = useCallback((result) => {
    setOptions(null);
    resolver.current?.(result);
    resolver.current = null;
  }, []);

  const value = useMemo(() => ({ confirm }), [confirm]);

  return (
    <ConfirmContext.Provider value={value}>
      {children}
      <ConfirmDialogView options={options} onResolve={handleResolve} />
    </ConfirmContext.Provider>
  );
}

export default ConfirmProvider;
