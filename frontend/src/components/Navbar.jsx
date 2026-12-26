import { Link } from 'react-router-dom';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Mail } from 'lucide-react';
import Button from './Button';
import { LogoFull } from './Logo';
import useDialog from '../hooks/useDialog';
import { useThemeStore } from '../stores/themeStore';

/**
 * Navbar.
 *
 * `surface` decides how the bar sits against the page:
 *
 *   solid  (default) — an opaque bar that stays with the content. Used by
 *     every screen inside the product.
 *   overlay — a bar that floats over a dark opening section. It is fixed,
 *     starts transparent with the light brand artwork (so it reads against a
 *     dark field), and turns into the ordinary opaque bar as soon as the
 *     page scrolls. Scrolling is watched rather than animated so the
 *     transition cannot lag behind the content.
 */
export default function Navbar({
  surface = 'solid',
  forceDark = false,
  forceLight = false,
  showThemeToggle = true,
  demoCta = false,
}) {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const { theme, toggleTheme } = useThemeStore();
  const isOverlay = surface === 'overlay';
  const isDark = forceLight ? false : forceDark || theme === 'dark';
  const menuRef = useRef(null);
  const closeMenu = useCallback(() => setMobileMenuOpen(false), []);

  useDialog({ open: mobileMenuOpen, onClose: closeMenu, contentRef: menuRef });

  useEffect(() => {
    if (!mobileMenuOpen) return undefined;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previousOverflow; };
  }, [mobileMenuOpen]);

  useEffect(() => {
    if (!isOverlay) return undefined;
    const onScroll = () => setScrolled(window.scrollY > 24);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [isOverlay]);

  // While the bar floats over the dark opening section the light artwork is
  // the only one that reads. Once it lifts onto the page it follows the
  // theme again.
  const onStage = isOverlay && !scrolled;
  const variant = forceLight ? 'light' : isDark ? 'dark' : 'light';

  const shellClass = forceDark
    ? onStage
      ? 'bg-transparent border-transparent'
      : 'border-stage-hair bg-stage/85 shadow-[0_1px_0_rgba(255,255,255,0.06)] backdrop-blur-xl'
    : onStage
      ? 'bg-transparent border-transparent'
      : 'bg-card border-hair shadow-[0_1px_0_rgba(0,0,0,0.04)]';

  const linkClass = isDark && (onStage || forceDark)
    ? 'text-stage-ink/70 hover:text-stage-ink'
    : 'text-ink-2 hover:text-acc';
  const activeLinkClass = isDark && (onStage || forceDark) ? 'text-stage-ink' : 'text-acc';
  const iconClass = isDark && (onStage || forceDark)
    ? 'text-stage-ink/70 hover:bg-white/10 hover:text-stage-ink'
    : 'text-ink-2 hover:bg-slab';

  return (
    <>
      <nav
        className={`${isOverlay ? 'fixed' : 'sticky'} top-0 left-0 right-0 z-popover w-full ${shellClass} border-b px-4 sm:px-8 md:px-12 ${
          demoCta ? 'py-3' : scrolled ? 'py-2.5' : 'py-3.5'
        } flex justify-between items-center transition-all duration-300`}
      >
        <Link to="/" className="flex items-center gap-2.5">
          <LogoFull variant={variant} width={146} />
        </Link>

        <div className="hidden lg:flex gap-6 xl:gap-8 items-center">
          <Link to="/" className={`nav-link font-semibold text-sm transition-colors ${activeLinkClass}`}>
            Platform
          </Link>
          <a href="#outcomes" className={`nav-link font-medium text-sm transition-colors ${linkClass}`}>
            Use cases
          </a>
          <a href="#workflows" className={`nav-link font-medium text-sm transition-colors ${linkClass}`}>
            Capabilities
          </a>
          <a href="#programs" className={`nav-link font-medium text-sm transition-colors ${linkClass}`}>
            Programs
          </a>
          <a href="#principles" className={`nav-link font-medium text-sm transition-colors ${linkClass}`}>
            Why Acadynex
          </a>
          <a href="#faq" className={`nav-link font-medium text-sm transition-colors ${linkClass}`}>
            FAQ
          </a>
        </div>

        <div className="flex items-center gap-2 sm:gap-3">
          {/* Theme toggle — hidden on the permanently dark marketing stage. */}
          {showThemeToggle && (
            <button
              onClick={toggleTheme}
              className={`flex items-center justify-center rounded-full p-2 transition-colors cursor-pointer max-sm:min-h-11 max-sm:min-w-11 ${iconClass}`}
              title={`Switch to ${theme === 'dark' ? 'Light' : 'Dark'} Mode`}
              aria-label="Toggle theme"
            >
              {theme === 'dark' ? (
                <svg className="w-4 h-4 text-warn-ink" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z" />
                </svg>
              ) : (
                <svg className={`w-4 h-4 ${isDark && onStage ? 'text-stage-ink/80' : 'text-ink-2'}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z" />
                </svg>
              )}
            </button>
          )}

          {demoCta || isOverlay ? (
            <Button
              type="button"
              onClick={() => window.dispatchEvent(new CustomEvent('openDemoModal'))}
              size="sm"
              variant={isOverlay && onStage ? 'inverse' : 'outline'}
              className={`btn-rect hidden text-xs sm:inline-flex ${demoCta ? 'landing-demo-button' : ''}`}
            >
              Book a demo
            </Button>
          ) : (
            <Link to="/login" className="hidden sm:block">
              <Button size="sm" variant="primary" className="text-xs">Get Started</Button>
            </Link>
          )}

          {/* Mobile menu button */}
          <button
            onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
            className={`flex items-center justify-center rounded-full p-2 transition-all cursor-pointer lg:hidden max-sm:min-h-11 max-sm:min-w-11 ${iconClass}`}
            aria-label="Toggle menu"
          >
            <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              {mobileMenuOpen ? (
                <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
              ) : (
                <path strokeLinecap="round" strokeLinejoin="round" d="M4 6h16M4 12h16M4 18h16" />
              )}
            </svg>
          </button>
        </div>
      </nav>

      {/* Mobile menu */}
      {mobileMenuOpen && (
        <>
          <div
            className="lg:hidden fixed inset-0 bg-black/40 backdrop-blur-xl z-drawer animate-fade-in"
            onClick={() => setMobileMenuOpen(false)}
          />
          {/* The menu is a dialog, so it is announced as one, closes on Escape,
              and scrolls inside itself: eight links plus the wordmark and a
              Get Started button do not fit a 640px-tall phone, and the panel
              used to clip them with `overflow-hidden`. */}
          <div
            ref={menuRef}
            role="dialog"
            aria-modal="true"
            aria-label="Site navigation"
            className="lg:hidden fixed top-1/2 left-1/2 z-popover max-h-[85dvh] w-[90%] max-w-md min-w-0 -translate-x-1/2 -translate-y-1/2 overflow-y-auto overscroll-contain rounded-modal border border-hair bg-card shadow-e-float animate-fade-in"
          >
            <div className="p-6 sm:p-8">
              <div className="flex justify-center mb-6">
                <LogoFull variant={forceLight ? 'light' : theme === 'dark' ? 'dark' : 'light'} width={200} />
              </div>
              <div className="flex flex-col space-y-2 mb-6">
                <Link to="/" className="text-acc font-semibold text-sm py-2 px-4 rounded-ctrl bg-acc-tint text-center" onClick={() => setMobileMenuOpen(false)}>Overview</Link>
                <a href="#outcomes" className="text-ink-2 font-medium text-sm py-2 px-4 rounded-ctrl hover:bg-slab text-center transition-colors" onClick={() => setMobileMenuOpen(false)}>Use cases</a>
                <a href="#workflows" className="text-ink-2 font-medium text-sm py-2 px-4 rounded-ctrl hover:bg-slab text-center transition-colors" onClick={() => setMobileMenuOpen(false)}>Capabilities</a>
                <a href="#programs" className="text-ink-2 font-medium text-sm py-2 px-4 rounded-ctrl hover:bg-slab text-center transition-colors" onClick={() => setMobileMenuOpen(false)}>Programs</a>
                <a href="#principles" className="text-ink-2 font-medium text-sm py-2 px-4 rounded-ctrl hover:bg-slab text-center transition-colors" onClick={() => setMobileMenuOpen(false)}>Why Acadynex</a>
                <a href="#faq" className="text-ink-2 font-medium text-sm py-2 px-4 rounded-ctrl hover:bg-slab text-center transition-colors" onClick={() => setMobileMenuOpen(false)}>FAQ</a>
                {!demoCta && (
                  <button onClick={() => { setMobileMenuOpen(false); window.dispatchEvent(new CustomEvent('openDemoModal')); }} className="text-ink-2 font-medium text-sm py-2 px-4 rounded-ctrl hover:bg-slab text-center transition-colors cursor-pointer">Book a Demo</button>
                )}
                <a href="mailto:business@vita-m.com" className="text-ink-2 font-medium text-sm py-2 px-4 rounded-ctrl hover:bg-slab text-center transition-colors flex items-center justify-center gap-1.5"><Mail className="w-4 h-4" /> business@vita-m.com</a>
                <a href="tel:+918595623713" className="text-ink-2 font-medium text-sm py-2 px-4 rounded-ctrl hover:bg-slab text-center transition-colors">+91 8595623713 (Call / WhatsApp)</a>
                <a href="https://wa.me/918595623713?text=Hi%2C%20I%20need%20help%20with%20Acadynex." target="_blank" rel="noopener noreferrer" className="text-ok font-medium text-sm py-2 px-4 rounded-ctrl hover:bg-slab text-center transition-colors">Chat on WhatsApp →</a>
                <a href="https://vita-m.com" target="_blank" rel="noopener noreferrer" className="text-ink-2 font-medium text-sm py-2 px-4 rounded-ctrl hover:bg-slab text-center transition-colors">Visit vita-m.com →</a>
              </div>
              {isOverlay || demoCta ? (
                <Button
                  type="button"
                  onClick={() => { setMobileMenuOpen(false); window.dispatchEvent(new CustomEvent('openDemoModal')); }}
                  size="lg"
                  variant={isOverlay && isDark ? 'inverse' : 'primary'}
                  className={`w-full text-sm font-bold ${demoCta ? 'landing-demo-button' : ''}`}
                >
                  Book a demo
                </Button>
              ) : (
                <Link to="/login" onClick={() => setMobileMenuOpen(false)} className="block">
                  <Button size="lg" className="w-full text-sm font-bold">Get Started</Button>
                </Link>
              )}
              <button onClick={() => setMobileMenuOpen(false)} className="mt-4 w-full py-2 text-ink-3 hover:text-ink text-xs font-semibold cursor-pointer">Close</button>
            </div>
          </div>
        </>
      )}
    </>
  );
}
