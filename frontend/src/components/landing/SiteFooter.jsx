import { Link } from 'react-router-dom';
import useReveal from '../../hooks/useReveal';
import { LogoFull } from '../Logo';

const GROUPS = [
  {
    title: 'Platform',
    links: [
      { label: 'What we do differently', href: '#principles' },
      { label: 'Workflows', href: '#workflows' },
      { label: 'Programmes', href: '#programs' },
      { label: 'FAQ', href: '#faq' },
    ],
  },
  {
    title: 'Product',
    links: [
      { label: 'Open the platform', href: '/login', internal: true },
      { label: 'Who it serves', href: '#outcomes' },
      { label: 'Book a demo', action: 'demo' },
    ],
  },
  {
    title: 'Support & Contact',
    links: [
      { label: 'business@vita-m.com', href: 'mailto:business@vita-m.com' },
      { label: '+91 8595623713', href: 'tel:+918595623713' },
      { label: 'WhatsApp Support', href: 'https://wa.me/918595623713?text=Hi%2C%20I%20need%20help%20with%20Acadynex.', external: true },
    ],
  },
];

/** Dark institutional colophon with a barely visible wordmark behind it. */
export default function SiteFooter() {
  const footerRef = useReveal({ threshold: 0.1 });
  return (
    <footer ref={footerRef} className="relative overflow-hidden bg-[var(--stage-2)] text-stage-ink">
      <div className="relative z-10 mx-auto w-full max-w-shell px-[var(--shell-pad)] pb-10 pt-16">
        <div className="grid gap-12 lg:grid-cols-12 lg:gap-16">
          <div className="lg:col-span-5">
            <LogoFull variant="dark" width={148} />
            <p className="mt-5 max-w-xs text-sm leading-relaxed text-stage-ink-2">
              Built for teaching. Ready for the work around it.
            </p>
          </div>

          <div className="grid grid-cols-2 gap-8 sm:grid-cols-3 lg:col-span-7">
            {GROUPS.map((group) => (
              <div key={group.title}>
                <p className="text-sm font-medium text-stage-ink">{group.title}</p>
                <ul className="mt-4 space-y-3">
                  {group.links.map((link) => (
                    <li key={link.label}>
                      {link.action === 'demo' ? (
                        <button type="button" onClick={() => window.dispatchEvent(new CustomEvent('openDemoModal'))} className="text-sm text-stage-ink-2 transition-colors hover:text-stage-ink">
                          {link.label}
                        </button>
                      ) : link.internal ? (
                        <Link to={link.href} className="text-sm text-stage-ink-2 transition-colors hover:text-stage-ink">
                          {link.label}
                        </Link>
                      ) : link.external ? (
                        <a href={link.href} target="_blank" rel="noopener noreferrer" className="text-sm text-stage-ink-2 transition-colors hover:text-stage-ink">
                          {link.label}
                        </a>
                      ) : link.href.startsWith('#') ? (
                        <a href={link.href} className="text-sm text-stage-ink-2 transition-colors hover:text-stage-ink">
                          {link.label}
                        </a>
                      ) : (
                        <a href={link.href} className="text-sm text-stage-ink-2 transition-colors hover:text-stage-ink">
                          {link.label}
                        </a>
                      )}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>

        <div className="mt-14 flex flex-col gap-3 border-t border-stage-hair pt-6 text-xs text-stage-ink-3 sm:flex-row sm:items-center sm:justify-between">
          <p>
            © 2026 Acadynex. A product by{' '}
            <a
              href="https://vita-m.com"
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-stage-ink-2 underline underline-offset-4 transition-colors hover:text-stage-ink"
            >
              VITA-M
            </a>
            .
          </p>
        </div>
      </div>

      <div
        aria-hidden="true"
        className="pointer-events-none absolute -bottom-8 left-0 right-0 select-none whitespace-nowrap text-center font-display text-[clamp(6rem,20vw,17rem)] font-bold leading-none tracking-[-0.05em] text-white/[0.035]"
      >
        ACADYNEX
      </div>
    </footer>
  );
}
