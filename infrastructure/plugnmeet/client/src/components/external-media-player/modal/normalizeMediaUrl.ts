/**
 * One normalizer for every URL the external media player accepts.
 *
 * Three different failures all landed here with the same symptom (a video
 * that never plays and an error nobody can act on):
 *
 * 1. The server only accepts absolute http(s) URLs (`validateExternalUrl`),
 *    so a pasted `youtube.com/watch?v=…` with no scheme passed the client's
 *    regex check and was then refused by the server.
 * 2. `youtube.com/`, channel and playlist pages have no video in them. The
 *    player accepted anything matching /youtube/, framed the homepage, and
 *    YouTube answered X-Frame-Options — the "refused to display" console
 *    error with a dead rectangle on screen.
 * 3. Uploaded files arrive as a server-relative path
 *    (`/meet/download/uploadedFile/…`), which is also not absolute and was
 *    refused the same way.
 *
 * This module turns every input into the one form the pipeline accepts, or
 * says exactly why it cannot. The rules intentionally mirror
 * `reactPlayerComponent.tsx`'s `youtubeWatchUrl` triple, so entry-time
 * validation and the error panel's "Open on YouTube" link agree on what a
 * video is.
 */

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
  'www.youtube-nocookie.com',
  'youtube-nocookie.com',
]);

export type MediaUrlError = 'empty' | 'invalid' | 'youtube-not-video';

/** Pull an 11-char video id out of every YouTube URL shape we accept. */
export function extractYouTubeId(raw: string): string | null {
  const m =
    raw.match(/[?&]v=([\w-]{11})/) ||
    raw.match(/youtu\.be\/([\w-]{11})/) ||
    raw.match(/\/(?:embed|shorts|live)\/([\w-]{11})/);
  return m ? m[1] : null;
}

function startSeconds(params: URLSearchParams): string | null {
  const t = params.get('t') ?? params.get('start');
  if (t && /^\d+$/.test(t)) return t;
  return null;
}

export function toAbsoluteHttpUrl(raw: string): string {
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('/')) return `${window.location.origin}${trimmed}`;
  return `https://${trimmed}`;
}

export function normalizeMediaUrl(raw: string): { url?: string; error?: MediaUrlError } {
  const trimmed = (raw || '').trim();
  if (!trimmed) return { error: 'empty' };

  // Dangerous or unplayable schemes never reach the server or the player.
  if (/^(javascript|data|file|blob):/i.test(trimmed)) return { error: 'invalid' };
  if (/\s/.test(trimmed)) return { error: 'invalid' };

  let url: URL;
  try {
    url = new URL(toAbsoluteHttpUrl(trimmed));
  } catch {
    return { error: 'invalid' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { error: 'invalid' };
  if (!url.hostname) return { error: 'invalid' };

  const host = url.hostname.replace(/^www\./, '');
  if (YOUTUBE_HOSTS.has(host) || YOUTUBE_HOSTS.has(url.hostname)) {
    const id = extractYouTubeId(trimmed);
    if (!id) return { error: 'youtube-not-video' };
    // ReactPlayer's most reliable YouTube form is the canonical watch URL.
    // The nocookie /embed rewrite belongs to the framed *link* sharer, whose
    // player is a raw iframe; this player's backend is react-player, which
    // drives the IFrame API itself and wants the watch form.
    const canonical = new URL(`https://www.youtube.com/watch?v=${id}`);
    const start = startSeconds(url.searchParams);
    if (start) canonical.searchParams.set('start', start);
    return { url: canonical.toString() };
  }

  return { url: url.toString() };
}
