import React, { useEffect, useState } from 'react';

import { useAppSelector } from '../../store';

/**
 * Elapsed session clock for the single merged header.
 *
 * DurationView is a countdown that only appears in the last hour; the room
 * still needs the always-on "how long have we been live" readout the LMS
 * header used to carry. Ticks locally once a second from the server-issued
 * room start (seconds since epoch); never network-bound, so it cannot stall
 * the room.
 */
function formatElapsed(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${pad(m)}:${pad(s % 60)}`;
}

const ElapsedClock = () => {
  const startedAt = useAppSelector((state) => state.session.currentRoom.metadata?.startedAt);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const startMs = startedAt ? Number(startedAt) * 1000 : NaN;
  if (!Number.isFinite(startMs)) return null;

  return (
    <span
      className="font-mono text-xs tabular-nums text-Gray-600 dark:text-Gray-300"
      title="Time in session"
      aria-label={`Time in session: ${formatElapsed((now - startMs) / 1000)}`}
    >
      {formatElapsed((now - startMs) / 1000)}
    </span>
  );
};

export default ElapsedClock;
