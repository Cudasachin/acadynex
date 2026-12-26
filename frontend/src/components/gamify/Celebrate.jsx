import { useCallback, useEffect, useRef, useState } from 'react';

const CELEBRATE_EVENT = 'acadynex:celebrate';
const PARTICLE_COLORS = ['bg-acc', 'bg-info', 'bg-lilac', 'bg-ok', 'bg-warn'];
const PARTICLE_SIZES = ['w-1.5 h-2.5', 'w-2 h-1', 'w-1.5 h-1.5'];

// Fixed, deterministic geometry — 30 particles, no per-render randomness.
const PARTICLES = Array.from({ length: 30 }, (_, index) => {
  const angle = (Math.PI * 2 * index) / 30;
  const distance = 70 + ((index * 41) % 110);
  return {
    dx: Math.round(Math.cos(angle) * distance),
    dy: Math.round(Math.sin(angle) * distance * 0.65 - 20),
    rot: ((index * 53) % 360) - 180,
    delay: (index % 6) * 18,
    color: PARTICLE_COLORS[index % PARTICLE_COLORS.length],
    size: PARTICLE_SIZES[index % PARTICLE_SIZES.length],
  };
});

function prefersReducedMotion() {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Returns a stable `celebrate()` function. The burst is rendered by the
 * <Celebrate /> component, which listens for the same event; under
 * `prefers-reduced-motion` nothing is dispatched.
 */
// The hook lives beside its component by design; it is not a Fast Refresh
// boundary on its own.
// eslint-disable-next-line react-refresh/only-export-components
export function useCelebration() {
  return useCallback(() => {
    if (typeof window === 'undefined' || prefersReducedMotion()) return;
    window.dispatchEvent(new Event(CELEBRATE_EVENT));
  }, []);
}

/**
 * A small confetti burst: 30 absolutely-positioned divs, CSS-keyframed, gone
 * after 1.2s. Mount once on the page that calls `celebrate()`.
 */
export default function Celebrate() {
  const [visible, setVisible] = useState(false);
  const [burst, setBurst] = useState(0);
  const hideTimer = useRef(null);

  useEffect(() => {
    const onCelebrate = () => {
      if (prefersReducedMotion()) return;
      if (hideTimer.current) clearTimeout(hideTimer.current);
      setVisible(true);
      setBurst((count) => count + 1);
      hideTimer.current = setTimeout(() => {
        setVisible(false);
        hideTimer.current = null;
      }, 1200);
    };

    window.addEventListener(CELEBRATE_EVENT, onCelebrate);
    return () => {
      window.removeEventListener(CELEBRATE_EVENT, onCelebrate);
      if (hideTimer.current) clearTimeout(hideTimer.current);
    };
  }, []);

  if (!visible) return null;

  return (
    <div
      key={burst}
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-toast overflow-hidden"
    >
      <style>{`
        @keyframes edu-celebrate-burst {
          0% {
            opacity: 0;
            transform: translate(-50%, -50%) rotate(0deg) scale(.6);
          }
          12% { opacity: 1; }
          100% {
            opacity: 0;
            transform: translate(calc(-50% + var(--dx)), calc(-50% + var(--dy))) rotate(var(--rot)) scale(.85);
          }
        }
        .edu-celebrate-particle {
          animation: edu-celebrate-burst 1.05s cubic-bezier(.2, .65, .35, 1) both;
        }
        @media (prefers-reduced-motion: reduce) {
          .edu-celebrate-particle { animation: none !important; opacity: 0 !important; }
        }
      `}</style>
      {PARTICLES.map((particle, index) => (
        <div
          key={index}
          className={`edu-celebrate-particle absolute left-1/2 top-1/3 rounded-[2px] ${particle.color} ${particle.size}`}
          style={{
            '--dx': `${particle.dx}px`,
            '--dy': `${particle.dy}px`,
            '--rot': `${particle.rot}deg`,
            animationDelay: `${particle.delay}ms`,
          }}
        />
      ))}
    </div>
  );
}
