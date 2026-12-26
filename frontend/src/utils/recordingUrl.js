/**
 * recordingUrl.js — the paths and signed URLs for class recordings.
 *
 * WHY THESE LIVE HERE
 * ---------------------------------------------------------------------------
 * `<video>` and `<a download>` cannot send an `Authorization` header, so the
 * pages that show a recording used to append the user's 7-day ACCOUNT JWT to
 * the media URL:
 *
 *     src={`${rec.stream_url}?token=${localStorage.getItem('token')}`}
 *
 * That put a full-account credential into the nginx access log, the browser
 * history and the `Referer` of every outbound link on the page — and the
 * platform deliberately supports WhatsApp share links, so the token was being
 * handed to third parties. The server already has the answer:
 * `GET /api/files/sign` mints a short-lived signature scoped to ONE file, with
 * no API capability at all.
 *
 * The API returns `stream_path` (the storage-root-relative path, which is what
 * the signing endpoint accepts) alongside the absolute `stream_url`.
 */

import { signedFileUrl } from './fileUrl';

/**
 * The path the signer understands, or '' when there is nothing to sign.
 *
 * @param {object} rec  a recording row
 * @returns {string}
 */
export function recordingPath(rec) {
  if (!rec) return '';
  if (rec.stream_path) return rec.stream_path;
  // Fall back to the path component of an absolute URL when the server did not
  // provide `stream_path` (older API responses).
  const raw = rec.stream_url || '';
  if (!raw) return '';
  if (raw.startsWith('/')) return raw;
  try {
    const parsed = new URL(raw, typeof window !== 'undefined' ? window.location.origin : 'http://x');
    return parsed.pathname + parsed.search;
  } catch {
    return '';
  }
}

/**
 * Await the signed download URL for a recording.
 *
 * @param {object} rec  a recording row
 * @returns {Promise<string>}
 */
export async function awaitRecordingDownloadUrl(rec) {
  const path = recordingPath(rec);
  if (!path) return rec?.stream_url ? `${rec.stream_url}?download=1` : '';
  const signed = await signedFileUrl(path);
  return signed ? `${signed}&download=1` : '';
}
