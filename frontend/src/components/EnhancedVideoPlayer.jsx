import React, { useState, useRef, useEffect } from 'react';
import toast from 'react-hot-toast';
import {
  Play,
  Pause,
  RotateCcw,
  RotateCw,
  Bookmark,
  BookmarkPlus,
  Volume2,
  VolumeX,
  Maximize,
  Minimize,
  Clock,
  Trash2,
  X,
  Plus,
} from 'lucide-react';
import Button from './Button';
import Badge from './Badge';
import DynamicWatermark from './DynamicWatermark';
import api from '../services/api';

const SPEED_OPTIONS = [0.75, 1.0, 1.25, 1.5, 2.0];

function formatTime(seconds) {
  if (isNaN(seconds) || seconds < 0) return '00:00';
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) {
    return `${h}:${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
  }
  return `${m < 10 ? '0' : ''}${m}:${s < 10 ? '0' : ''}${s}`;
}

export default function EnhancedVideoPlayer({
  src,
  recordingId,
  title,
  className = '',
  enableWatermark = true,
}) {
  const videoRef = useRef(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [playbackRate, setPlaybackRate] = useState(1.0);
  const [volume, setVolume] = useState(1.0);
  const [isMuted, setIsMuted] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  // Bookmarks & Notes
  const [bookmarks, setBookmarks] = useState([]);
  const [showBookmarksDrawer, setShowBookmarksDrawer] = useState(false);
  const [showAddBookmark, setShowAddBookmark] = useState(false);
  const [bookmarkTitle, setBookmarkTitle] = useState('');
  const [bookmarkNote, setBookmarkNote] = useState('');
  const [bookmarkTimestamp, setBookmarkTimestamp] = useState(0);
  const [savingBookmark, setSavingBookmark] = useState(false);

  // Load Bookmarks if recordingId exists
  useEffect(() => {
    if (!recordingId) return undefined;
    let cancelled = false;
    (async () => {
      try {
        const res = await api.get(`/recordings/${recordingId}/bookmarks`);
        if (!cancelled) setBookmarks(res.data.bookmarks || []);
      } catch (err) {
        if (!cancelled) console.warn('Could not load bookmarks for recording', err);
      }
    })();
    return () => { cancelled = true; };
  }, [recordingId]);

  const handleTimeUpdate = () => {
    if (videoRef.current) {
      setCurrentTime(videoRef.current.currentTime);
    }
  };

  const handleLoadedMetadata = () => {
    if (videoRef.current) {
      setDuration(videoRef.current.duration || 0);
    }
  };

  const togglePlay = () => {
    if (!videoRef.current) return;
    if (isPlaying) {
      videoRef.current.pause();
    } else {
      videoRef.current.play().catch(() => {});
    }
  };

  const skipTime = (seconds) => {
    if (!videoRef.current) return;
    const newTime = Math.min(Math.max(videoRef.current.currentTime + seconds, 0), duration);
    videoRef.current.currentTime = newTime;
    setCurrentTime(newTime);
  };

  const handleSeek = (e) => {
    if (!videoRef.current || !duration) return;
    const newTime = parseFloat(e.target.value);
    videoRef.current.currentTime = newTime;
    setCurrentTime(newTime);
  };

  const handleSpeedChange = (speed) => {
    if (!videoRef.current) return;
    videoRef.current.playbackRate = speed;
    setPlaybackRate(speed);
  };

  const toggleMute = () => {
    if (!videoRef.current) return;
    videoRef.current.muted = !isMuted;
    setIsMuted(!isMuted);
  };

  const handleVolumeChange = (e) => {
    if (!videoRef.current) return;
    const newVol = parseFloat(e.target.value);
    videoRef.current.volume = newVol;
    setVolume(newVol);
    setIsMuted(newVol === 0);
  };

  // The browser is the source of truth for fullscreen: Esc exits without going
  // through toggleFullscreen, so an optimistic flag desyncs the icon.
  useEffect(() => {
    const onFullscreenChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFullscreenChange);
    return () => document.removeEventListener('fullscreenchange', onFullscreenChange);
  }, []);

  const toggleFullscreen = () => {
    const video = videoRef.current;
    const el = video?.parentElement;
    if (!el) return;
    if (!document.fullscreenElement) {
      if (el.requestFullscreen) {
        el.requestFullscreen().catch(() => {
          video?.webkitEnterFullscreen?.();
        });
      } else {
        video?.webkitEnterFullscreen?.();
      }
    } else {
      document.exitFullscreen?.().catch(() => {});
    }
  };

  const openAddBookmark = () => {
    if (!videoRef.current) return;
    // Pause while creating note
    videoRef.current.pause();
    setIsPlaying(false);
    setBookmarkTimestamp(videoRef.current.currentTime);
    setBookmarkTitle(`Note at ${formatTime(videoRef.current.currentTime)}`);
    setBookmarkNote('');
    setShowAddBookmark(true);
    setShowBookmarksDrawer(true);
  };

  const handleSaveBookmark = async (e) => {
    e.preventDefault();
    if (!recordingId || !bookmarkTitle.trim()) return;
    setSavingBookmark(true);
    try {
      const res = await api.post(`/recordings/${recordingId}/bookmarks`, {
        timestamp_seconds: bookmarkTimestamp,
        title: bookmarkTitle.trim(),
        note: bookmarkNote.trim(),
      });
      setBookmarks((prev) => [...prev, res.data.bookmark].sort((a, b) => a.timestamp_seconds - b.timestamp_seconds));
      toast.success(`Bookmark saved at ${formatTime(bookmarkTimestamp)}`);
      setShowAddBookmark(false);
      setBookmarkTitle('');
      setBookmarkNote('');
    } catch {
      toast.error('Failed to save bookmark');
    } finally {
      setSavingBookmark(false);
    }
  };

  const handleDeleteBookmark = async (bookmarkId, e) => {
    e.stopPropagation();
    try {
      await api.delete(`/recordings/bookmarks/${bookmarkId}`);
      setBookmarks((prev) => prev.filter((b) => b.id !== bookmarkId));
      toast.success('Bookmark removed');
    } catch {
      toast.error('Failed to delete bookmark');
    }
  };

  const jumpToBookmark = (seconds) => {
    if (!videoRef.current) return;
    videoRef.current.currentTime = seconds;
    setCurrentTime(seconds);
    videoRef.current.play().catch(() => {});
  };

  return (
    <div className={`space-y-3 ${className}`}>
      {/* Video Container */}
      <div className="relative group rounded-inner overflow-hidden bg-black aspect-video select-none shadow-e-float border border-hair">
        <video
          ref={videoRef}
          src={src}
          playsInline
          className="w-full h-full object-contain cursor-pointer"
          onClick={togglePlay}
          onTimeUpdate={handleTimeUpdate}
          onLoadedMetadata={handleLoadedMetadata}
          onPlay={() => setIsPlaying(true)}
          onPause={() => setIsPlaying(false)}
          controlsList="nodownload"
          disablePictureInPicture
          onContextMenu={(e) => e.preventDefault()}
        />

        {/* Dynamic Screen Leak Watermark */}
        {enableWatermark && <DynamicWatermark />}

        {/* Session title.
            Every call site passes a title (the recording's class or session
            title) and it was never rendered, so a teacher scrubbing a list of
            replays could not tell which session they were watching. */}
        {title && (
          <div className="absolute top-0 inset-x-0 p-3 pt-4 bg-gradient-to-b from-black/80 to-transparent pointer-events-none">
            <p className="text-white/95 text-xs font-semibold truncate">{title}</p>
          </div>
        )}

        {/* Custom Controller Overlay */}
        <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/95 via-black/60 to-transparent p-3 pt-6 flex flex-col gap-2 transition-opacity">
          {/* Progress Slider with Bookmark Pins */}
          <div className="relative w-full flex items-center">
            <input
              type="range"
              min="0"
              max={duration}
              step="0.1"
              value={currentTime}
              disabled={!duration}
              aria-label="Seek"
              onChange={handleSeek}
              className="w-full h-1.5 bg-white/20 rounded-ctrl appearance-none cursor-pointer accent-acc hover:h-2 transition-all"
            />
            {/* Timeline Bookmark Markers */}
            {duration > 0 &&
              bookmarks.map((bm) => {
                const leftPct = (bm.timestamp_seconds / duration) * 100;
                return (
                  <div
                    key={bm.id}
                    title={`${bm.title} (${formatTime(bm.timestamp_seconds)})`}
                    onClick={() => jumpToBookmark(bm.timestamp_seconds)}
                    style={{ left: `${leftPct}%` }}
                    className="absolute top-1/2 -translate-y-1/2 w-2 h-2 rounded-full bg-warn border border-black shadow-e-card cursor-pointer hover:scale-150 transition-transform"
                  />
                );
              })}
          </div>

          {/* Controls Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2 text-white text-xs">
            {/* Left Controls: Play, Skip, Time */}
            <div className="flex items-center gap-2">
              {/* Play/Pause */}
              <button
                type="button"
                onClick={togglePlay}
                aria-label={isPlaying ? 'Pause' : 'Play'}
                className="w-7 h-7 rounded-ctrl bg-white/10 hover:bg-white/20 flex items-center justify-center font-bold transition-all text-white hover:text-white"
              >
                {isPlaying ? (
                  <Pause className="w-3.5 h-3.5 fill-current" />
                ) : (
                  <Play className="w-3.5 h-3.5 fill-current ml-0.5" />
                )}
              </button>

              {/* 10s Back */}
              <button
                type="button"
                onClick={() => skipTime(-10)}
                className="px-2 py-1 rounded-ctrl bg-white/10 hover:bg-white/20 font-mono text-micro font-semibold transition-all flex items-center gap-1 text-white/90 hover:text-white"
                title="Rewind 10s"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>10s</span>
              </button>

              {/* 10s Forward */}
              <button
                type="button"
                onClick={() => skipTime(10)}
                className="px-2 py-1 rounded-ctrl bg-white/10 hover:bg-white/20 font-mono text-micro font-semibold transition-all flex items-center gap-1 text-white/90 hover:text-white"
                title="Forward 10s"
              >
                <span>10s</span>
                <RotateCw className="w-3.5 h-3.5" />
              </button>

              {/* Time display */}
              <span className="font-mono text-micro text-white/80 pl-1">
                {formatTime(currentTime)} / {formatTime(duration)}
              </span>
            </div>

            {/* Right Controls: Speed Selector, Bookmark Button, Volume, Fullscreen */}
            <div className="flex items-center gap-2">
              {/* Speed Pills */}
              <div className="hidden sm:flex items-center bg-white/10 rounded-ctrl p-0.5 border border-white/10">
                {SPEED_OPTIONS.map((rate) => (
                  <button
                    key={rate}
                    type="button"
                    onClick={() => handleSpeedChange(rate)}
                    className={`px-1.5 py-0.5 rounded text-micro font-semibold transition-all ${
                      playbackRate === rate
                        ? 'bg-ok text-on-ok shadow-e-card'
                        : 'text-on-ok/70 hover:text-on-ok'
                    }`}
                  >
                    {rate}x
                  </button>
                ))}
              </div>

              {/* Add Bookmark Pin */}
              {recordingId && (
                <button
                  type="button"
                  onClick={openAddBookmark}
                  className="px-2 py-1 rounded-ctrl bg-ok/20 hover:bg-ok/30 text-ok font-medium text-micro transition-all flex items-center gap-1.5 border border-ok/30"
                  title="Bookmark current timestamp"
                >
                  <BookmarkPlus className="w-3.5 h-3.5" />
                  <span className="hidden md:inline">Note</span>
                </button>
              )}

              {/* Toggle Notes Drawer */}
              {recordingId && (
                <button
                  type="button"
                  onClick={() => setShowBookmarksDrawer(!showBookmarksDrawer)}
                  className={`px-2 py-1 rounded-ctrl text-micro font-medium transition-all flex items-center gap-1.5 ${
                    showBookmarksDrawer
                      ? 'bg-white/30 text-white'
                      : 'bg-white/10 hover:bg-white/20 text-white/80'
                  }`}
                  title="Toggle Notes Drawer"
                >
                  <Bookmark className="w-3.5 h-3.5" />
                  <span className="font-mono">{bookmarks.length}</span>
                </button>
              )}

              {/* Volume / Mute */}
              <div className="hidden md:flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={toggleMute}
                  aria-label={isMuted || volume === 0 ? 'Unmute' : 'Mute'}
                  className="text-white/80 hover:text-white p-1"
                >
                  {isMuted || volume === 0 ? (
                    <VolumeX className="w-4 h-4" />
                  ) : (
                    <Volume2 className="w-4 h-4" />
                  )}
                </button>
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  value={isMuted ? 0 : volume}
                  onChange={handleVolumeChange}
                  className="w-12 h-1 bg-white/20 rounded accent-acc cursor-pointer"
                />
              </div>

              {/* Fullscreen */}
              <button
                type="button"
                onClick={toggleFullscreen}
                className="w-7 h-7 rounded-ctrl bg-white/10 hover:bg-white/20 flex items-center justify-center text-xs text-white/80 hover:text-white transition-all"
                title={isFullscreen ? 'Exit Fullscreen' : 'Fullscreen'}
              >
                {isFullscreen ? <Minimize className="w-3.5 h-3.5" /> : <Maximize className="w-3.5 h-3.5" />}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Speed Controls for mobile viewports */}
      <div className="flex sm:hidden items-center justify-between bg-card p-2 rounded-inner border border-hair text-xs">
        <span className="text-ink-3 text-micro font-medium">Playback Speed:</span>
        <div className="flex items-center gap-1">
          {SPEED_OPTIONS.map((rate) => (
            <button
              key={rate}
              type="button"
              onClick={() => handleSpeedChange(rate)}
              className={`px-2 py-1 rounded text-xs font-semibold ${
                playbackRate === rate
                  ? 'bg-ok text-on-ok'
                  : 'bg-ink/5 text-ink-2 hover:bg-ink/10'
              }`}
            >
              {rate}x
            </button>
          ))}
        </div>
      </div>

      {/* Bookmarks & Timestamp Notes Drawer / Panel */}
      {recordingId && showBookmarksDrawer && (
        <div className="p-4 rounded-inner bg-card border border-hair space-y-3 shadow-e-card">
          <div className="flex items-center justify-between pb-2 border-b border-hair">
            <div>
              <h4 className="text-fine font-bold uppercase tracking-wider text-ink flex items-center gap-1.5">
                <span>Timestamp Notes & Bookmarks</span>
                <Badge variant="neutral" size="xs">{bookmarks.length}</Badge>
              </h4>
              <p className="text-micro text-ink-3">
                Click any bookmark to jump directly to that point in the lecture.
              </p>
            </div>

            <Button
              size="xs"
              variant="outline"
              onClick={openAddBookmark}
              className="flex items-center gap-1"
            >
              <Plus className="w-3 h-3" /> Add Note at {formatTime(currentTime)}
            </Button>
          </div>

          {/* Add Bookmark Inline Form */}
          {showAddBookmark && (
            <form onSubmit={handleSaveBookmark} className="p-3 rounded-ctrl bg-ink/[0.03] border border-hair space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-ink">
                  New Note at <span className="font-mono text-ok-ink font-bold">{formatTime(bookmarkTimestamp)}</span>
                </span>
                <button
                  type="button"
                  onClick={() => setShowAddBookmark(false)}
                  className="p-1 text-ink-4 hover:text-ink rounded transition-colors"
                  aria-label="Close"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>

              <input
                type="text"
                placeholder="Topic or bookmark title (e.g., Derivation starts)"
                value={bookmarkTitle}
                onChange={(e) => setBookmarkTitle(e.target.value)}
                className="w-full text-xs px-2.5 py-1.5 rounded-ctrl border border-hair bg-card text-ink focus:outline-none focus:ring-1 focus:ring-acc"
                required
              />

              <textarea
                rows={2}
                placeholder="Personal student notes / key formula summary..."
                value={bookmarkNote}
                onChange={(e) => setBookmarkNote(e.target.value)}
                className="w-full text-xs p-2 rounded-ctrl border border-hair bg-card text-ink focus:outline-none focus:ring-1 focus:ring-acc"
              />

              <div className="flex justify-end gap-2 pt-1">
                <Button size="xs" variant="ghost" onClick={() => setShowAddBookmark(false)}>
                  Cancel
                </Button>
                <Button size="xs" type="submit" disabled={savingBookmark}>
                  {savingBookmark ? 'Saving...' : 'Save Note'}
                </Button>
              </div>
            </form>
          )}

          {/* Bookmarks List */}
          {bookmarks.length === 0 ? (
            <div className="py-4 text-center text-xs text-ink-4">
              No notes added yet. Use "Note" on the player or "+ Add Note" to mark key lecture moments.
            </div>
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2.5 max-h-48 overflow-y-auto pr-1">
              {bookmarks.map((bm) => (
                <div
                  key={bm.id}
                  onClick={() => jumpToBookmark(bm.timestamp_seconds)}
                  className="p-2.5 rounded-ctrl border border-hair bg-card hover:border-acc/40 hover:bg-ink/[0.02] cursor-pointer transition-all space-y-1 relative group"
                >
                  <div className="flex items-center justify-between gap-1">
                    <span className="text-micro font-mono font-bold px-1.5 py-0.5 rounded bg-ok/10 text-ok-ink dark:text-ok flex items-center gap-1">
                      <Clock className="w-2.5 h-2.5" /> {formatTime(bm.timestamp_seconds)}
                    </span>
                    <button
                      type="button"
                      onClick={(e) => handleDeleteBookmark(bm.id, e)}
                      className="p-1 text-ink-4 hover:text-bad rounded transition-colors opacity-0 group-hover:opacity-100"
                      title="Delete bookmark"
                      aria-label="Delete bookmark"
                    >
                      <Trash2 className="w-3 h-3" />
                    </button>
                  </div>

                  <h5 className="text-xs font-semibold text-ink line-clamp-1">
                    {bm.title}
                  </h5>

                  {bm.note && (
                    <p className="text-micro text-ink-3 line-clamp-2">
                      {bm.note}
                    </p>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
