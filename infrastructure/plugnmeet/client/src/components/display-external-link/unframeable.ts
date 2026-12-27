/**
 * Hosts known to refuse framing, so the room can say so up front instead of
 * presenting a dead gray box.
 *
 * There is no reliable way to detect a refused frame from the outside: the
 * load event fires even when X-Frame-Options kills the content, and reading
 * the frame is a cross-origin violation by design. So this list names the
 * big sites whose framing policy is stable and public (DENY or SAMEORIGIN on
 * their pages), and everything else gets the benefit of the doubt plus an
 * always-visible "Open in new tab" way out.
 *
 * YouTube is the special case with a real answer rather than a fallback: any
 * YouTube URL carrying a video id is rewritten to the nocookie embed form
 * (see toEmbeddableUrl in the share modal) before it ever reaches a frame.
 * What lands here is the unplayable remainder — homepages, channels,
 * playlists, search — which have no embed form at all.
 */
const REFUSING_HOSTS = new Set([
  'google.com',
  'facebook.com',
  'instagram.com',
  'x.com',
  'twitter.com',
  'linkedin.com',
  'github.com',
  'amazon.com',
  'amazon.in',
  'netflix.com',
  'hotstar.com',
]);

const YOUTUBE_HOSTS = new Set(['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be']);

/**
 * Returns the offending host when `link` is known-unframeable, else null.
 * An /embed/ path is always trusted: it is either our own rewrite or a page
 * the site explicitly published for framing.
 */
export function unframeableHost(link: string): string | null {
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.pathname.startsWith('/embed/')) return null;
  const host = url.hostname.replace(/^www\./, '');
  if (REFUSING_HOSTS.has(host)) return host;
  if (YOUTUBE_HOSTS.has(host)) return host;
  return null;
}
