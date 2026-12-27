import React, { useMemo } from 'react';
import { useTranslation } from 'react-i18next';

import { store, useAppSelector } from '../../store';
import {
  participantsSelector,
  selectRaisedHandsQueue,
  IRaisedHandsQueue,
} from '../../store/slices/participantSlice';
import { activeSpeakersSelector } from '../../store/slices/activeSpeakersSlice';
import { generateAvatarInitial, isUserRecorder } from '../../helpers/utils';
import { Microphone } from '../../assets/Icons/Microphone';
import { MicrophoneOff } from '../../assets/Icons/MicrophoneOff';
import { HandsIconSVG } from '../../assets/Icons/HandsIconSVG';
import { IParticipant } from '../../store/slices/interfaces/participant';

// Calm, high-contrast avatar surface tones that fit both light and dark themes.
const AVATAR_TONES = [
  'bg-slate-700 text-white',
  'bg-zinc-700 text-white',
  'bg-stone-700 text-white',
  'bg-sky-800 text-white',
  'bg-teal-800 text-white',
  'bg-indigo-800 text-white',
  'bg-emerald-800 text-white',
  'bg-amber-800 text-white',
];

const MAX_VISIBLE_TILES = 12;

function toneForId(userId: string): string {
  let hash = 0;
  for (let i = 0; i < userId.length; i++) {
    hash = (hash * 31 + userId.charCodeAt(i)) | 0;
  }
  return AVATAR_TONES[Math.abs(hash) % AVATAR_TONES.length];
}

interface IStageTileProps {
  participant: IParticipant;
  isLocal: boolean;
  isSpeaking: boolean;
  isRaisedHand: boolean;
  raisePosition?: number;
  showRaiseNumber: boolean;
  isSingle: boolean;
}

const StageTile = ({
  participant,
  isLocal,
  isSpeaking,
  isRaisedHand,
  raisePosition,
  showRaiseNumber,
  isSingle,
}: IStageTileProps) => {
  const { t } = useTranslation();
  const initials = generateAvatarInitial(participant.name || '?') || '?';
  const tone = toneForId(participant.userId);
  const isHost = !!participant.metadata?.isAdmin;
  const hasAudio = (participant.audioTracks ?? 0) > 0;
  const isMuted = participant.isMuted;

  return (
    <div
      className={`empty-stage-tile relative flex flex-col items-center justify-center rounded-2xl border transition-all duration-200 select-none overflow-hidden ${
        isSingle
          ? 'w-full max-w-[520px] min-h-[210px] sm:min-h-[340px] p-5 sm:p-8'
          : 'w-full min-h-[128px] sm:min-h-[190px] p-3.5 sm:p-5'
      } ${
        isSpeaking
          ? 'border-[#E94B36] shadow-[0_0_0_2px_#E94B36]'
          : 'border-Gray-200 dark:border-Gray-800 shadow-sm'
      } bg-white dark:bg-[#171719]`}
    >
      {/* Top status badges */}
      <div className="absolute top-3 start-3 end-3 flex items-center justify-between gap-2 pointer-events-none">
        <div className="flex items-center gap-1.5 min-w-0">
          {isHost && (
            <span className="inline-flex items-center rounded-full bg-Gray-900 text-white dark:bg-Gray-100 dark:text-Gray-950 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide">
              Host
            </span>
          )}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          {isRaisedHand && (
            <span
              className="relative flex h-7 w-7 items-center justify-center rounded-full bg-amber-500 text-white shadow-sm"
              title="Hand raised"
            >
              <HandsIconSVG classes="h-3.5 w-auto" />
              {showRaiseNumber && raisePosition && (
                <span className="absolute -top-1 -end-1 min-w-[14px] h-3.5 px-0.5 rounded-full bg-white text-amber-700 text-[9px] leading-[14px] font-bold text-center">
                  {raisePosition}
                </span>
              )}
            </span>
          )}
          <span
            className={`flex h-7 w-7 items-center justify-center rounded-full ${
              hasAudio && !isMuted
                ? isSpeaking
                  ? 'bg-[#E94B36] text-white'
                  : 'bg-emerald-600/15 text-emerald-700 dark:text-emerald-400'
                : 'bg-Gray-100 dark:bg-Gray-800 text-Gray-500 dark:text-Gray-400'
            }`}
            title={hasAudio && !isMuted ? 'Microphone on' : 'Microphone muted'}
          >
            {hasAudio && !isMuted ? (
              <Microphone classes="h-3.5 w-auto" />
            ) : (
              <MicrophoneOff classes="h-3.5 w-auto" />
            )}
          </span>
        </div>
      </div>

      {/* Centered circular initials / profile photo avatar */}
      <div className="relative flex items-center justify-center">
        {isSpeaking && (
          <span
            aria-hidden="true"
            className="absolute inset-[-8px] rounded-full border-2 border-[#E94B36]/60 animate-ping"
          />
        )}
        <div
          className={`relative flex items-center justify-center rounded-full font-semibold tracking-tight overflow-hidden shadow-md ${tone} ${
            isSingle
              ? 'h-24 w-24 sm:h-28 sm:w-28 text-3xl sm:text-4xl'
              : 'h-16 w-16 sm:h-20 sm:w-20 text-xl sm:text-2xl'
          }`}
        >
          {participant.metadata?.profilePic ? (
            <img
              src={participant.metadata.profilePic}
              alt={participant.name}
              className="h-full w-full object-cover"
            />
          ) : (
            <span>{initials}</span>
          )}
        </div>
      </div>

      {/* Participant name */}
      <div className="mt-4 max-w-full px-2 text-center">
        <p
          className={`font-semibold text-Gray-950 dark:text-white truncate ${
            isSingle ? 'text-base sm:text-lg' : 'text-sm sm:text-base'
          }`}
          title={participant.name}
        >
          {participant.name || 'Participant'}
          {isLocal && (
            <span className="ms-1.5 font-normal text-Gray-500 dark:text-Gray-400">
              {t('left-panel.me')}
            </span>
          )}
        </p>
        {isSingle && (
          <p className="mt-1 text-xs sm:text-sm text-Gray-500 dark:text-Gray-400">
            {isHost
              ? 'You are hosting this session'
              : 'You have joined the classroom'}
          </p>
        )}
      </div>
    </div>
  );
};

interface IEmptyStageProps {
  isRecorder: boolean;
}

const EmptyStage = ({ isRecorder }: IEmptyStageProps) => {
  const allParticipants = useAppSelector(participantsSelector.selectAll);
  const activeSpeakers = useAppSelector(activeSpeakersSelector.selectAll);
  const raisedHands = useAppSelector(selectRaisedHandsQueue) as IRaisedHandsQueue;

  const { currentUser, allowViewOtherUsers, isCurrentAdmin } = useMemo(() => {
    const session = store.getState().session;
    return {
      currentUser: session.currentUser,
      isCurrentAdmin: !!session.currentUser?.metadata?.isAdmin,
      allowViewOtherUsers:
        session.currentRoom.metadata?.roomFeatures?.allowViewOtherUsersList !== false,
    };
  }, []);

  const speakingSet = useMemo(() => {
    const s = new Set<string>();
    for (const sp of activeSpeakers) {
      if (sp.isSpeaking) s.add(sp.userId);
    }
    return s;
  }, [activeSpeakers]);

  const orderedParticipants = useMemo(() => {
    const myId = currentUser?.userId;
    const filtered = allParticipants.filter((p) => {
      if (isUserRecorder(p.userId)) return false;
      if (p.metadata?.waitForApproval) return false;
      if (!isCurrentAdmin && !allowViewOtherUsers && p.userId !== myId && !p.metadata?.isAdmin) {
        return false;
      }
      return true;
    });

    // If the current user hasn't synced into participants slice yet, synthesize a tile
    if (
      !isRecorder &&
      currentUser?.userId &&
      !filtered.some((p) => p.userId === currentUser.userId)
    ) {
      filtered.unshift({
        userId: currentUser.userId,
        sid: currentUser.userId,
        name: currentUser.name || 'You',
        metadata: currentUser.metadata,
        isMuted: true,
        isLocal: true,
        isOnline: true,
        audioTracks: 0,
        videoTracks: 0,
        screenShareTrack: 0,
        joinedAt: 0,
        visibility: 'visible',
        connectionQuality: 0,
      } as unknown as IParticipant);
    }

    return [...filtered].sort((a, b) => {
      const aHost = a.metadata?.isAdmin ? 0 : 1;
      const bHost = b.metadata?.isAdmin ? 0 : 1;
      if (aHost !== bHost) return aHost - bHost;
      const aMe = a.userId === myId ? 0 : 1;
      const bMe = b.userId === myId ? 0 : 1;
      if (aMe !== bMe) return aMe - bMe;
      const aSpeak = speakingSet.has(a.userId) ? 0 : 1;
      const bSpeak = speakingSet.has(b.userId) ? 0 : 1;
      if (aSpeak !== bSpeak) return aSpeak - bSpeak;
      return (a.name || '').localeCompare(b.name || '');
    });
  }, [allParticipants, currentUser, isCurrentAdmin, allowViewOtherUsers, isRecorder, speakingSet]);

  const visibleCount =
    orderedParticipants.length > MAX_VISIBLE_TILES
      ? MAX_VISIBLE_TILES - 1
      : orderedParticipants.length;
  const visible = orderedParticipants.slice(0, visibleCount);
  const overflowCount = Math.max(0, orderedParticipants.length - visibleCount);
  const isSingle = orderedParticipants.length <= 1;

  const gridClass = useMemo(() => {
    const total = visible.length + (overflowCount > 0 ? 1 : 0);
    if (total <= 1) return 'flex items-center justify-center';
    if (total === 2) return 'grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4 max-w-4xl';
    if (total <= 4) return 'grid grid-cols-2 gap-3 sm:gap-4 max-w-4xl';
    if (total <= 6) return 'grid grid-cols-2 lg:grid-cols-3 gap-3 sm:gap-4 max-w-5xl';
    return 'grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3 sm:gap-4 max-w-6xl';
  }, [visible.length, overflowCount]);

  return (
    <div
      className="empty-stage w-full h-full flex flex-col items-center p-3 sm:p-6 overflow-y-auto overscroll-contain touch-pan-y"
      style={{ WebkitOverflowScrolling: 'touch' }}
      aria-label="Meeting participants"
    >
      <div className={`w-full my-auto ${gridClass}`}>
        {visible.map((p) => (
          <StageTile
            key={p.userId}
            participant={p}
            isLocal={p.userId === currentUser?.userId}
            isSpeaking={speakingSet.has(p.userId)}
            isRaisedHand={!!p.metadata?.raisedHand?.isRaised}
            raisePosition={raisedHands.positions[p.userId]}
            showRaiseNumber={raisedHands.count >= 2}
            isSingle={isSingle}
          />
        ))}
        {overflowCount > 0 && (
          <div className="empty-stage-tile flex flex-col items-center justify-center rounded-2xl border border-Gray-200 dark:border-Gray-800 bg-Gray-50 dark:bg-[#171719] min-h-[150px] sm:min-h-[190px] p-5 select-none">
            <div className="flex h-16 w-16 sm:h-20 sm:w-20 items-center justify-center rounded-full bg-Gray-200 dark:bg-Gray-800 text-Gray-900 dark:text-white text-xl font-semibold">
              +{overflowCount}
            </div>
            <p className="mt-3 text-sm font-medium text-Gray-600 dark:text-Gray-300">
              more in room
            </p>
          </div>
        )}
      </div>
      {!isRecorder && (
        <p className="mt-3 sm:mt-5 pb-1 shrink-0 text-center text-[11px] sm:text-sm text-Gray-500 dark:text-Gray-400 max-w-md px-2">
          No camera or screen shared yet · Turn on your camera, mic, or whiteboard from the toolbar below
        </p>
      )}
    </div>
  );
};

export default React.memo(EmptyStage);
