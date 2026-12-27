import React, { useCallback, useEffect, useRef, useState } from 'react';
import ReactPlayer from 'react-player';
import { debounce } from 'es-toolkit';
import { toast } from 'react-toastify';
import { DataMsgBodyType } from 'plugnmeet-protocol-js';

import { useAppSelector } from '../../store';
import { getNatsConn } from '../../helpers/nats';
import {
  IExternalMediaPlayerEvent,
  playerActionEvent,
} from '../../store/slices/externalMediaPlayer';

interface IReactPlayerComponentProps {
  src: string;
  isPresenter: boolean;
}

// YouTube IFrame API error codes we can say something useful about. 101/150/153
// are the "owner disabled embedded playback" family: the embed handshake is
// fine, YouTube itself refuses the video, so no player setting can fix it —
// the only honest UI is a way out to youtube.com.
const EMBED_REFUSED = new Set([101, 150, 153]);

function youtubeWatchUrl(src: string): string | null {
  const m =
    src.match(/[?&]v=([\w-]{11})/) ||
    src.match(/youtu\.be\/([\w-]{11})/) ||
    src.match(/\/(?:embed|shorts|live)\/([\w-]{11})/);
  return m ? `https://www.youtube.com/watch?v=${m[1]}` : null;
}

function playerErrorMessage(code: number | undefined, src: string): string {
  // The numeric code means two different things depending on which backend
  // failed: a YouTube IFrame code for YouTube URLs, an HTMLMediaElement
  // MediaError code for direct files. Interpreting a file failure with the
  // YouTube table (or vice versa) tells the teacher the wrong story.
  const isYouTube = /youtu(\.be|be\.com)/i.test(src);
  if (!isYouTube) {
    switch (code) {
      case 1:
        return 'The video load was interrupted. Press Retry.';
      case 2:
        return 'The video file could not be loaded — it may have been removed, or the connection dropped. Retry, or re-upload the file.';
      case 3:
        return 'This file arrived but the browser cannot decode it — re-export it as H.264 MP4 and share it again.';
      case 4:
        return 'This format cannot play in a browser. Use MP4 (H.264), WebM or MP3.';
      default:
        return 'This video could not play inside the classroom.';
    }
  }
  if (code !== undefined && EMBED_REFUSED.has(code)) {
    return 'This video’s owner does not allow playback inside other apps. Open it on YouTube, or share your screen to show it.';
  }
  switch (code) {
    case 2:
      return 'That video link is invalid — check the URL and share it again.';
    case 5:
      return 'The browser player could not play this video. Try another browser or open it on YouTube.';
    case 100:
      return 'This video was not found — it may be private or deleted.';
    default:
      return 'This video could not play inside the classroom.';
  }
}

const ReactPlayerComponent = ({ src, isPresenter }: IReactPlayerComponentProps) => {
  const player = useRef<HTMLVideoElement | null>(null);
  const isSeeking = useRef(false);

  const playerEvent = useAppSelector((state) => state.externalMediaPlayer);
  const isAdmin = useAppSelector((state) => state.session.currentUser?.metadata?.isAdmin);
  const isEffectivePresenter = isPresenter || !!isAdmin;
  const height = useAppSelector((state) => state.bottomIconsActivity.screenHeight);
  const width = useAppSelector((state) => state.bottomIconsActivity.screenWidth);

  useEffect(() => {
    const media = player.current;
    if (!media || isEffectivePresenter) {
      // only for non-presenter to follow presenter
      return;
    }

    // Not every backend is an <video> element — YouTube renders its own
    // element, which may expose a different (or no) control surface. Only
    // touch what actually exists; calling play() unconditionally here threw
    // inside this effect and produced a console error on every sync event.
    const canSeek = typeof media.currentTime === 'number';
    const canPlayPause = typeof media.play === 'function' && typeof media.pause === 'function';

    switch (playerEvent.action) {
      case 'play':
        if (canSeek && playerEvent.seekTo && playerEvent.seekTo > 1) {
          media.currentTime = playerEvent.seekTo;
        }
        if (canPlayPause) {
          // play() rejects when autoplay is blocked — swallow it, an
          // unhandled rejection is a console error for every follower.
          Promise.resolve(media.play()).catch(() => {});
        }
        break;
      case 'pause':
        if (canPlayPause) {
          media.pause();
        }
        break;
      case 'seeked':
        if (canSeek && playerEvent.seekTo) {
          media.currentTime = playerEvent.seekTo;
        }
        break;
    }
  }, [playerEvent, isEffectivePresenter]);

  const broadcast = useCallback(
    async (action: playerActionEvent) => {
      if (!player.current || !isEffectivePresenter) {
        return;
      }

      let msg: IExternalMediaPlayerEvent = {
        action,
      };

      if (
        (action === 'play' || action === 'seeked') &&
        typeof player.current.currentTime === 'number'
      ) {
        msg.seekTo = player.current.currentTime;
      }

      const conn = getNatsConn();
      await conn.sendDataMessage(DataMsgBodyType.EXTERNAL_MEDIA_PLAYER_EVENTS, JSON.stringify(msg));
    },
    [isEffectivePresenter],
  );

  const onPause = useCallback(async () => {
    if (isSeeking.current) {
      return;
    }
    await broadcast('pause');
  }, [broadcast]);

  const onPlay = useCallback(async () => {
    if (isSeeking.current) {
      return;
    }
    await broadcast('play');
  }, [broadcast]);

  // oxlint-disable-next-line exhaustive-deps
  const onSeeked = useCallback(
    // oxlint-disable-next-line react/use-memo
    debounce(async () => {
      if (!player.current) return;

      // After seeking, check the player's state.
      if (typeof player.current.paused === 'boolean' && player.current.paused) {
        // If paused, just send the new position.
        await broadcast('seeked');
      } else {
        // If playing, send the play event to sync position and state.
        await broadcast('play');
      }
      isSeeking.current = false;
    }, 500),
    [broadcast],
  );

  const onSeeking = useCallback(() => {
    isSeeking.current = true;
  }, []);

  const ref = useCallback((_player: HTMLVideoElement) => {
    player.current = _player;
  }, []);

  // A failed embed used to be silent: the room showed a player that never
  // played and the only trace was an opaque `Object` in the console. The
  // player stores its error (YouTube IFrame API code/message) on
  // element.error before dispatching the event, so surface that here.
  const [playerError, setPlayerError] = useState<{ code?: number } | null>(null);
  const [retryKey, setRetryKey] = useState(0);
  // `ready` flips on the player's first ready/start event. Until then the
  // area shows a loader on a dark stage — a bare white box is what a
  // loading-but-silent player used to look like, and it is
  // indistinguishable from a broken one.
  const [ready, setReady] = useState(false);
  // If neither ready nor error arrives, say so instead of spinning forever:
  // a stalled file (deleted upload, truncated merge, dead origin) otherwise
  // looks identical to a slow one.
  const [slow, setSlow] = useState(false);

  // A new source is a new attempt: an error from the previous video must not
  // keep the next one behind the fallback panel.
  useEffect(() => {
    setPlayerError(null);
    setReady(false);
    setSlow(false);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies
  }, [src]);

  useEffect(() => {
    if (ready || playerError) return undefined;
    const id = setTimeout(() => setSlow(true), 12000);
    return () => clearTimeout(id);
    // src/retryKey restart the clock per attempt; they are intentionally
    // listed without being read.
    // oxlint-disable-next-line react/exhaustive-effect-dependencies
  }, [ready, playerError, src, retryKey]);

  const markReady = useCallback(() => {
    setReady(true);
    setSlow(false);
  }, []);

  const onPlayerError = useCallback((event: React.SyntheticEvent<HTMLVideoElement>) => {
    const detail = event.currentTarget?.error;
    console.error('external media player error', detail ?? event);
    // Owner-disabled embeds get their explanation from the fallback panel
    // below (with the way out to youtube.com); echoing the raw API message
    // as a toast only adds a second, uglier error shouting a doc URL.
    if (detail?.code === undefined || !EMBED_REFUSED.has(detail.code)) {
      toast.error(detail?.message || `Video player error${detail ? ` #${detail.code}` : ''}`);
    }
    setPlayerError({ code: detail?.code });
  }, []);

  if (playerError) {
    const watchUrl = youtubeWatchUrl(src);
    return (
      <div
        className="flex h-full w-full flex-col items-center justify-center gap-3 rounded-lg bg-black/80 p-6 text-center"
        style={{ width: width * 0.7, height: height * 0.7 }}
      >
        <p className="max-w-md text-sm text-white/90">{playerErrorMessage(playerError.code, src)}</p>
        {playerError.code !== undefined && (
          <p className="text-xs text-white/50">YouTube player error #{playerError.code}</p>
        )}
        <div className="flex items-center gap-2">
          {watchUrl && (
            <a
              href={watchUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="rounded-md bg-white px-3 py-1.5 text-sm font-semibold text-black hover:bg-white/90"
            >
              Open on YouTube
            </a>
          )}
          <button
            type="button"
            onClick={() => {
              setPlayerError(null);
              setRetryKey((k) => k + 1);
            }}
            className="rounded-md border border-white/30 px-3 py-1.5 text-sm font-semibold text-white hover:bg-white/10"
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  return (
    <div
      className="relative overflow-hidden rounded-xl bg-black"
      style={{ width: width * 0.7, height: height * 0.7 }}
    >
      {!ready && !playerError && (
        <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-black">
          <span
            className="inline-block h-9 w-9 animate-spin rounded-full border-2 border-white/15 border-t-white/80"
            aria-hidden="true"
          />
          <p className="text-sm text-white/70">
            {slow ? 'Still loading — this is taking longer than usual.' : 'Loading video…'}
          </p>
          {slow && (
            <button
              type="button"
              onClick={() => {
                setSlow(false);
                setRetryKey((k) => k + 1);
              }}
              className="rounded-md border border-white/30 px-3 py-1.5 text-sm font-semibold text-white hover:bg-white/10"
            >
              Retry
            </button>
          )}
        </div>
      )}
      <ReactPlayer
        key={retryKey}
        ref={ref}
        src={src}
        // enablejsapi handshake: without the embedding origin in the embed URL
        // the player postMessages its parent with targetOrigin
        // https://www.youtube.com, every message bounces against our origin
        // ("does not match the recipient window's origin"), and the video never
        // plays. The upstream youtube-video-element ships this param commented
        // out; its own types (origin?: string) expect it.
        config={{ youtube: { origin: window.location.origin } }}
        onError={onPlayerError}
        onReady={markReady}
        onStart={markReady}
        width="100%"
        height="100%"
        controls={isEffectivePresenter}
        onPause={onPause}
        onPlay={onPlay}
        onSeeking={onSeeking}
        onSeeked={onSeeked}
        autoPlay={false}
      />
    </div>
  );
};

export default ReactPlayerComponent;
