import { useEffect, useRef, useState } from 'react';
import { defineElements } from '@lumieducation/h5p-webcomponents';
import toast from 'react-hot-toast';
import api from '../../services/api';
import EmptyState from '../EmptyState';
import { EyeIcon } from '../Icon';

/**
 * H5PPlayerView — every H5P content type through the real player.
 *
 * This replaces the hand-written per-type renderers (MultiChoice, Blanks,
 * Essay…), which could only ever cover the types someone reimplemented —
 * everything else fell into an "unsupported" banner. The standard player
 * renders any installed library from the server-built model, so support now
 * means "installed", not "reimplemented".
 *
 * Contract preserved from the old viewer, so neither call site changes
 * meaning: `content` is an h5p_contents row, and `onComplete({ score })`
 * fires once per completion with score as a FRACTION (0..1). Results post to
 * the same `/:id/result` endpoint with the same shape; the server still caps
 * and passes at 70%.
 *
 * Scoring rule: submit on the xAPI `completed` verb only. A score travels as
 * scaled fraction when the statement carries one, else completion itself
 * counts as full marks (videos, presentations and lessons complete without a
 * numeric score — recording them as done is what progress means).
 */

function ensureElementsDefined() {
  if (typeof customElements !== 'undefined' && !customElements.get('h5p-player')) {
    defineElements();
  }
}

function statementFraction(statement) {
  const score = statement?.result?.score;
  if (!score) return null;
  if (Number.isFinite(Number(score.scaled))) {
    return Math.min(1, Math.max(0, Number(score.scaled)));
  }
  const raw = Number(score.raw);
  const min = Number.isFinite(Number(score.min)) ? Number(score.min) : 0;
  const max = Number(score.max);
  if (!Number.isFinite(raw) || !Number.isFinite(max) || max <= min) return null;
  return Math.min(1, Math.max(0, (raw - min) / (max - min)));
}

function isCompletedVerb(statement) {
  const id = statement?.verb?.id || '';
  return id.endsWith('/completed');
}

export default function H5PPlayerView({ content, onComplete, chrome = true }) {
  // Keyed by content: switching activities remounts with fresh loading,
  // error and submitted state, instead of resetting state inside an effect
  // (which cascades renders).
  if (!content) return null;
  return <PlayerBody key={content.id} content={content} onComplete={onComplete} chrome={chrome} />;
}

function PlayerBody({ content, onComplete, chrome }) {
  const hostRef = useRef(null);
  const onCompleteRef = useRef(onComplete);
  useEffect(() => {
    onCompleteRef.current = onComplete;
  }, [onComplete]);
  const [failed, setFailed] = useState(null);
  const [starting, setStarting] = useState(true);
  const submittedRef = useRef(false);
  const loadedForRef = useRef(null);
  const contentId = content?.id ?? null;
  const maxScore = Number(content?.max_score) > 0 ? Number(content.max_score) : 100;

  useEffect(() => {
    ensureElementsDefined();
    const el = hostRef.current;
    if (!el || contentId === null) return undefined;

    if (loadedForRef.current !== String(contentId)) {
      loadedForRef.current = String(contentId);
      if (el.getAttribute('content-id') !== String(contentId)) {
        el.setAttribute('content-id', String(contentId));
      }
      el.loadContentCallback = async (requestedId) => {
        if (requestedId === undefined || requestedId === null || String(requestedId) !== String(contentId)) {
          throw new Error(`Ignoring load request for "${String(requestedId)}"`);
        }
        try {
          const res = await api.get(`/h5p/player/${requestedId}/model`);
          setFailed(null);
          setStarting(false);
          return res.data.model;
        } catch (error) {
          const data = error.response?.data;
          setStarting(false);
          setFailed({
            status: error.response?.status || null,
            code: data?.code || null,
            message:
              data?.error ||
              (error.response?.status === 503
                ? 'Interactive playback is temporarily unavailable.'
                : 'This activity could not be loaded.'),
          });
          throw error;
        }
      };
    }

    const onXapi = async (event) => {
      const statement = event?.detail?.statement;
      if (!statement || !isCompletedVerb(statement) || submittedRef.current) return;
      submittedRef.current = true;
      const fraction = statementFraction(statement);
      const score = fraction === null ? maxScore : Math.round(fraction * maxScore * 100) / 100;
      try {
        await api.post(`/h5p/${contentId}/result`, {
          score,
          max_score: maxScore,
          result_data: {
            source: 'h5p-xapi',
            verb: statement.verb?.id || 'completed',
            scaled: fraction,
          },
        });
      } catch {
        submittedRef.current = false;
        toast.error('Score could not be saved — check your connection and reopen the activity.');
        return;
      }
      onCompleteRef.current?.({ score: fraction === null ? 1 : fraction });
    };

    el.addEventListener('xapi', onXapi);
    return () => {
      el.removeEventListener('xapi', onXapi);
    };
  }, [contentId, maxScore]);

  return (
    <div className={chrome ? 'bg-card rounded-card border border-hair p-4 sm:p-6 shadow-e-card' : 'w-full'}>
      {chrome && (
      <div className="mb-5">
        <div className="flex flex-wrap items-center gap-2 mb-1">
          <h2 className="text-h4 font-black text-ink">{content.title}</h2>
          {content.is_quiz && (
            <span className="text-xs bg-acc-tint text-acc-ink px-2 py-0.5 rounded-full font-bold">Quiz</span>
          )}
          {content.is_lesson && (
            <span className="text-xs bg-ok-tint text-ok-ink px-2 py-0.5 rounded-full font-bold">Lesson</span>
          )}
        </div>
        {content.description && <p className="text-sm text-ink-3">{content.description}</p>}
      </div>
      )}

      {failed ? (
        <EmptyState
          icon={EyeIcon}
          title={failed.code === 'LIBRARY_MISSING' ? 'Content type not installed' : 'Activity unavailable'}
          helper={failed.message}
        />
      ) : (
        <div className="relative min-h-[260px] w-full rounded-inner bg-white text-slate-900 border border-hair p-2 sm:p-4 overflow-x-auto">
          {starting && (
            <div className="absolute inset-0 z-10 grid place-items-center bg-white/80" aria-hidden="true">
              <div className="h-9 w-9 animate-spin rounded-full border-2 border-hairS border-t-acc" />
            </div>
          )}
          <h5p-player ref={hostRef} className="block w-full min-h-[220px]" />
        </div>
      )}
    </div>
  );
}
