import { useEffect, useState } from 'react';
import toast from 'react-hot-toast';
import api from '../services/api';

/**
 * CurrencySelector — tenant currency picker for billing surfaces.
 * Options come from GET /billing/currencies (allowlist + live rates);
 * on any failure it degrades to INR-only rather than blocking checkout.
 */
export default function CurrencySelector({ value = 'INR', onChange, disabled = false, id = 'currency' }) {
  const [currencies, setCurrencies] = useState([{ code: 'INR', rate_to_inr: 1 }]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    api.get('/billing/currencies')
      .then(({ data }) => {
        if (cancelled) return;
        const list = data?.currencies || [];
        if (list.length) setCurrencies(list);
      })
      .catch(() => {
        if (!cancelled) toast.error('Could not load currencies — showing INR only');
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  return (
    <div className="flex items-center gap-2">
      <label htmlFor={id} className="text-micro font-semibold uppercase tracking-wider text-ink-3">
        Currency
      </label>
      <select
        id={id}
        value={value}
        disabled={disabled || loading}
        onChange={(e) => onChange?.(e.target.value)}
        className="h-11 px-3 text-sm font-mono rounded-ctrl bg-card border border-hair text-ink focus:outline-none focus:border-acc disabled:opacity-50 cursor-pointer"
      >
        {currencies.map((c) => (
          <option key={c.code} value={c.code}>{c.code}</option>
        ))}
      </select>
    </div>
  );
}
