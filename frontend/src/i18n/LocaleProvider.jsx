import { LocaleContext, useLocaleState } from './locale';

/** Owns the single copy of locale state for the whole app. */
export function LocaleProvider({ children }) {
  const value = useLocaleState();
  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}

export default LocaleProvider;
