/**
 * SignedRecordingPlayer — plays a class recording through a signed URL.
 *
 * WHY THIS COMPONENT EXISTS
 * ---------------------------------------------------------------------------
 * `<video>` and `<a download>` cannot send an `Authorization` header, so the
 * pages that show a recording used to append the user's 7-day ACCOUNT JWT to
 * the media URL, which put a full-account credential into the nginx access
 * log, the browser history and the `Referer` of every outbound link on the
 * page. The server already has the answer: `GET /api/files/sign` mints a
 * short-lived signature scoped to ONE file, with no API capability at all.
 *
 * See utils/recordingUrl.js for the path helpers.
 */

import React, { useState } from 'react';
import toast from 'react-hot-toast';
import EnhancedVideoPlayer from './EnhancedVideoPlayer';
import { useFileUrl } from '../utils/fileUrl';
import { recordingPath, awaitRecordingDownloadUrl } from '../utils/recordingUrl';

/**
 * A recording player bound to a signed URL.
 *
 * Renders nothing until the signature arrives (a cold miss is one round-trip),
 * so there is no "video failed to load" flash on a page that is merely still
 * fetching.
 */
export default function SignedRecordingPlayer({ recording, ...rest }) {
  const path = recordingPath(recording);
  const signed = useFileUrl(path);

  // An absolute URL that is not a storage path (an S3/R2 link) is already
  // usable as-is.
  const direct = recording?.stream_url && !path ? recording.stream_url : '';

  const src = signed || direct;
  if (!src) return null;

  return <EnhancedVideoPlayer src={src} {...rest} />;
}

/**
 * A download control for a recording.
 *
 * A plain `<a href>` would be DEAD on a cold miss: the signed URL does not
 * exist until the signing round-trip completes, and a link whose href is
 * empty is a link that goes nowhere. This awaits the signature on click
 * instead, so the control is always usable and never renders a broken URL.
 */
export function SignedRecordingDownload({ recording, className = '', children = 'Download' }) {
  const [busy, setBusy] = useState(false);

  const handleClick = async (event) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    try {
      const url = await awaitRecordingDownloadUrl(recording);
      if (!url) {
        toast.error('This recording could not be opened. Please try again.');
        return;
      }
      const a = document.createElement('a');
      a.href = url;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    } catch (err) {
      console.error('[recordings] download failed:', err);
      toast.error('This recording could not be downloaded.');
    } finally {
      setBusy(false);
    }
  };

  if (!recording?.stream_url && !recording?.stream_path) return null;

  return (
    <a href="#" onClick={handleClick} aria-busy={busy} className={className}>
      {busy ? 'Preparing…' : children}
    </a>
  );
}
