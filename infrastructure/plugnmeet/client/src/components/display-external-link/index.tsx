import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { useAppSelector } from '../../store';
import { LoadingIcon } from '../../assets/Icons/Loading';
import { unframeableHost } from './unframeable';

const DisplayExternalLink = () => {
  const { t } = useTranslation();
  const link = useAppSelector(
    (state) => state.session.currentRoom.metadata?.roomFeatures?.displayExternalLinkFeatures?.link,
  );
  const isActive = useAppSelector(
    (state) =>
      state.session.currentRoom.metadata?.roomFeatures?.displayExternalLinkFeatures?.isActive,
  );
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    // Reset loaded state when the link changes
    setLoaded(false);
    // oxlint-disable-next-line react/exhaustive-effect-dependencies
  }, [link]);

  const blockedHost = useMemo(() => (link ? unframeableHost(link) : null), [link]);

  const onLoad = () => {
    setLoaded(true);
  };

  if (!isActive || !link) {
    return null;
  }

  return (
    <div className="external-display-link-wrapper m-auto h-[calc(100%-50px)] w-full max-w-[1100px] flex-1 sm:px-5 mt-9 p-2 relative">
      {blockedHost ? (
        <div className="flex h-full w-full flex-col items-center justify-center gap-3 rounded-2xl border border-Gray-200 bg-white p-8 text-center dark:border-Gray-800 dark:bg-dark-primary">
          <p className="text-base font-semibold text-Gray-950 dark:text-white">
            {t('external-display-link-display.blocked-title')}
          </p>
          <p className="max-w-md text-sm text-Gray-600 dark:text-Gray-300">
            {t('external-display-link-display.blocked-body', { host: blockedHost })}
          </p>
          <a
            href={link}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-1 inline-flex h-10 items-center rounded-full bg-Gray-950 px-5 text-sm font-semibold text-white transition-colors hover:bg-Gray-800 dark:bg-white dark:text-Gray-950 dark:hover:bg-Gray-200"
          >
            {t('external-display-link-display.open-in-new-tab')}
          </a>
          <p className="max-w-md truncate font-mono text-xs text-Gray-400 dark:text-Gray-500">
            {link}
          </p>
        </div>
      ) : (
        <>
          {!loaded && (
            <div className="loading-status absolute inset-0 z-10 flex h-full w-full items-center justify-center bg-white/50 dark:bg-black/50">
              <LoadingIcon
                className="inline h-10 w-10 animate-spin text-gray-200"
                fillColor="#3A5A85"
              />
            </div>
          )}
          {/* The frame's own load event is the only signal we get — there is
              no reliable way to detect a refused frame cross-origin — so the
              way out is always on screen, not gated on a state we cannot
              observe. */}
          <a
            href={link}
            target="_blank"
            rel="noopener noreferrer"
            className="absolute right-3 top-3 z-10 inline-flex h-8 items-center rounded-full border border-Gray-200 bg-white/90 px-3 text-xs font-semibold text-Gray-700 shadow-sm backdrop-blur transition-colors hover:bg-white dark:border-Gray-700 dark:bg-Gray-900/90 dark:text-Gray-200 dark:hover:bg-Gray-900"
          >
            {t('external-display-link-display.open-in-new-tab')}
          </a>
          <iframe
            key={link}
            height="100%"
            width="100%"
            src={link}
            onLoad={onLoad}
            title={t('external-display-link-display.iframe-title')}
            sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen"
            allowFullScreen
            className={!loaded ? 'hidden' : 'block'}
          />
        </>
      )}
    </div>
  );
};

export default DisplayExternalLink;
