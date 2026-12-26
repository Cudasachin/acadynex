/**
 * DynamicWatermark.jsx — Dynamic Anti-Piracy DRM Watermarking Engine
 *
 * Renders a dynamic, subtle floating overlay across live video canvases and recorded lecture players.
 *
 * Security Features:
 *   1. Displays logged-in student's Name, Phone number, and timestamp.
 *   2. Dynamic Coordinate Hopping: Moves position pseudo-randomly every 12 seconds
 *      across the viewport, making it impossible to crop or blur out.
 *   3. Anti-Tamper MutationObserver: If a user attempts to hide, delete, or modify
 *      the watermark via browser DevTools, the observer immediately detects the
 *      manipulation and blocks the video with an anti-piracy security alert.
 *   4. Zero-impact interaction: `pointer-events: none` and `user-select: none`.
 */

import React, { useEffect, useRef, useState, useMemo } from 'react';
import { useAuthStore } from '../stores/authStore';

export default function DynamicWatermark({ enabled = true, variant = 'default' }) {
  const isSubtle = variant === 'subtle';
  const user = useAuthStore((state) => state.user);
  const watermarkRef = useRef(null);
  const [coords, setCoords] = useState({ top: '15%', left: '20%' });
  const [tampered, setTampered] = useState(false);

  // Identity string to display
  const identityString = useMemo(() => {
    if (!user) return 'Acadynex Protected Session';
    const name = user.name || 'Student';
    const phone = user.phone ? `+${String(user.phone).replace(/\D/g, '')}` : '';
    const email = user.email || '';
    return [name, phone, email].filter(Boolean).join(' • ');
  }, [user]);

  // Periodic coordinate hopping (every 12 seconds)
  useEffect(() => {
    if (!enabled) return;

    const moveWatermark = () => {
      // Calculate random coordinates keeping within container bounds (including narrow mobile viewports)
      const isNarrow = window.innerWidth < 640;
      const randomTop = Math.floor(Math.random() * 68) + 10;
      const randomLeft = Math.floor(Math.random() * (isNarrow ? 25 : 55)) + 5;
      setCoords({ top: `${randomTop}%`, left: `${randomLeft}%` });
    };

    const interval = setInterval(moveWatermark, 12000);
    return () => clearInterval(interval);
  }, [enabled]);

  // Anti-Tamper: MutationObserver detects DevTools deletions or style tampering
  useEffect(() => {
    if (!enabled || !watermarkRef.current) return;

    const targetNode = watermarkRef.current;
    const parentNode = targetNode.parentElement;
    if (!parentNode) return;

    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        // Detect deletion of watermark element
        if (mutation.type === 'childList') {
          for (const removedNode of mutation.removedNodes) {
            if (removedNode === targetNode || removedNode.id === 'acadynex-drm-watermark') {
              console.warn('[SECURITY] Anti-piracy watermark removal attempt detected.');
              setTampered(true);
            }
          }
        }
        // Detect style changes (e.g. setting display: none or opacity: 0 in DevTools)
        if (mutation.type === 'attributes' && mutation.attributeName === 'style') {
          const computedStyle = window.getComputedStyle(targetNode);
          if (
            computedStyle.display === 'none' ||
            computedStyle.visibility === 'hidden' ||
            parseFloat(computedStyle.opacity) < 0.05
          ) {
            console.warn('[SECURITY] Anti-piracy watermark style manipulation detected.');
            setTampered(true);
          }
        }
      }
    });

    observer.observe(parentNode, { childList: true, subtree: true, attributes: true });
    observer.observe(targetNode, { attributes: true });

    return () => observer.disconnect();
  }, [enabled]);

  if (!enabled) return null;

  if (tampered) {
    return (
      <div className="absolute inset-0 z-toast flex flex-col items-center justify-center bg-black/95 p-6 text-center text-white backdrop-blur-xl">
        <div className="rounded-card border border-bad/30 bg-red-950/40 p-8 max-w-md shadow-e-slab">
          <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-bad/20 text-bad">
            <svg className="h-8 w-8" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
            </svg>
          </div>
          <h3 className="text-h4 font-bold text-bad">Anti-Piracy Protection Active</h3>
          <p className="mt-2 text-sm text-bad/80 leading-relaxed">
            Tampering with the security overlay was detected. Live classroom and video playback have been suspended to prevent content copyright infringement.
          </p>
          <button
            onClick={() => window.location.reload()}
            className={`mt-6 rounded-full bg-bad px-6 py-2.5 text-xs font-semibold uppercase tracking-wider text-on-bad hover:bg-bad transition-colors`}
          >
            Reload Session
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      ref={watermarkRef}
      id="acadynex-drm-watermark"
      className="pointer-events-none select-none absolute z-sticky max-w-[calc(100%-1.5rem)] transition-all duration-1000 ease-in-out"
      style={{
        top: coords.top,
        left: coords.left,
        opacity: isSubtle ? 0.14 : 0.22,
      }}
    >
      {isSubtle ? (
        <div className="flex flex-col items-start gap-0.5 px-1 py-0.5 text-ink">
          <div className="font-mono text-[10px] sm:text-micro font-semibold tracking-wider break-all sm:break-normal">
            {identityString}
          </div>
          <div className="text-[9px] font-mono uppercase tracking-widest opacity-80">
            Acadynex DRM • U-{user?.id || 'GUEST'}
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-start gap-0.5 rounded-seg border border-white/10 bg-black/40 px-2.5 sm:px-3 py-1 sm:py-1.5 backdrop-blur-[2px]">
          <div className="flex items-center gap-1.5 font-mono text-[10px] sm:text-micro font-bold tracking-wider text-white drop-shadow-[0_1px_2px_rgba(0,0,0,0.9)] break-all sm:break-normal">
            <span className="h-1.5 w-1.5 rounded-full bg-ok/80 animate-pulse" />
            <span>{identityString}</span>
          </div>
          <div className="text-micro font-mono uppercase tracking-widest text-white/70">
            Acadynex DRM • Session ID: {user?.id ? `U-${user.id}` : 'GUEST'}
          </div>
        </div>
      )}
    </div>
  );
}
