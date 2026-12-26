import { useSearchParams } from 'react-router-dom';
import PageShell from '../components/PageShell';
import AdminPaymentsPage from './AdminPaymentsPage';
import AdminRevenuePage from './AdminRevenuePage';
import InvoicesPage from './InvoicesPage';
import NcrfPage from './NcrfPage';
import PayrollPage from './PayrollPage';

/**
 * FinanceHub — one destination for the money surfaces that used to be five
 * sidebar entries (Payments, Money & usage, Invoices, Credits, Payroll runs).
 *
 * Every tab renders the existing page EMBEDDED (no second shell). Only the
 * active tab mounts, so opening the hub fires one page's fetches, not five.
 * The tab lives in the query string so notifications and bookmarks can deep-link
 * (`/dashboard/finance?tab=invoices`) and the back button works.
 */
const TABS = [
  { id: 'payments', label: 'Payments', Page: AdminPaymentsPage },
  { id: 'usage', label: 'Money & usage', Page: AdminRevenuePage },
  { id: 'invoices', label: 'Invoices', Page: InvoicesPage },
  { id: 'credits', label: 'Credits ledger', Page: NcrfPage },
  { id: 'payroll', label: 'Payroll runs', Page: PayrollPage },
];

export default function FinanceHub() {
  const [params, setParams] = useSearchParams();
  const requested = params.get('tab');
  const active = TABS.some((t) => t.id === requested) ? requested : 'payments';
  const current = TABS.find((t) => t.id === active);
  const Active = current.Page;

  return (
    <PageShell>
      <div className="space-y-4">
        <div>
          <p className="text-[10px] font-mono uppercase tracking-[0.14em] text-ink-4">Finance</p>
          <h1 className="mt-1 text-h3 font-semibold text-ink">Money</h1>
          <p className="mt-1 text-body-sm text-ink-3">
            Payments, invoices, credits and payroll in one place.
          </p>
        </div>

        <div role="tablist" aria-label="Finance sections" className="flex flex-wrap gap-1 p-1 bg-slab border border-hair rounded-card sm:rounded-full w-fit">
          {TABS.map((t) => {
            const isActive = t.id === active;
            return (
              <button
                key={t.id}
                role="tab"
                aria-selected={isActive}
                onClick={() => setParams({ tab: t.id }, { replace: true })}
                className={`px-3 py-1.5 rounded-full text-xs font-semibold transition-colors duration-150 cursor-pointer ${
                  isActive ? 'bg-card text-ink shadow-e-card' : 'text-ink-3 hover:text-ink hover:bg-card/60'
                }`}
              >
                {t.label}
              </button>
            );
          })}
        </div>

        <div role="tabpanel" aria-label={current.label}>
          <Active embedded />
        </div>
      </div>
    </PageShell>
  );
}
