import { useSearchParams } from 'react-router-dom';
import PageShell from './PageShell';

/**
 * TabHub — one route, several surfaces as tabs.
 *
 * Consolidates sidebar sprawl: the child pages render EMBEDDED (PageShell
 * returns their body without a second shell) and only the active tab mounts,
 * so a hub fires one page's fetches, not all of them. The tab lives in the
 * query string so deep links and the back button work.
 */
export default function TabHub({ eyebrow, title, subtitle, tabs, defaultTab }) {
  const [params, setParams] = useSearchParams();
  const requested = params.get('tab');
  const active = tabs.some((t) => t.id === requested) ? requested : (defaultTab || tabs[0].id);
  const current = tabs.find((t) => t.id === active);
  const Active = current.Component;

  return (
    <PageShell>
      <div className="space-y-4">
        <div>
          {eyebrow && (
            <p className="text-[10px] font-mono uppercase tracking-[0.14em] text-ink-4">{eyebrow}</p>
          )}
          <h1 className="mt-1 text-h3 font-semibold text-ink">{title}</h1>
          {subtitle && <p className="mt-1 text-body-sm text-ink-3">{subtitle}</p>}
        </div>

        <div
          role="tablist"
          aria-label={title}
          className="flex flex-wrap gap-1 p-1 bg-slab border border-hair rounded-card sm:rounded-full w-fit"
        >
          {tabs.map((tab) => {
            const isActive = tab.id === active;
            return (
              <button
                key={tab.id}
                role="tab"
                aria-selected={isActive}
                onClick={() => setParams({ tab: tab.id }, { replace: true })}
                className={`px-3 py-1.5 rounded-full text-xs font-semibold transition-colors duration-150 cursor-pointer ${
                  isActive ? 'bg-card text-ink shadow-e-card' : 'text-ink-3 hover:text-ink hover:bg-card/60'
                }`}
              >
                {tab.label}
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
