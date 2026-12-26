import { createContext, useContext } from 'react';

// The context lives apart from <ConfirmProvider> so the component file exports
// components only (`react-refresh/only-export-components` — Fast Refresh stops
// working on a file that mixes components with bare functions).

export const ConfirmContext = createContext(null);

/**
 * @returns {(opts: string | object) => Promise<boolean>} ask the user to confirm.
 *   await confirm('Delete this?')                       — window.confirm style
 *   await confirm({ title, message, detail, confirmLabel, cancelLabel, tone })
 * Resolves `true` only on an explicit confirm; Escape, backdrop and Cancel give `false`.
 */
export function useConfirm() {
  const ctx = useContext(ConfirmContext);
  if (!ctx) throw new Error('useConfirm() must be used inside <ConfirmProvider>');
  return ctx.confirm;
}
