import React from 'react';
import { useTranslation } from 'react-i18next';
import { isSupported } from '@twilio/video-processors';

import { useAppDispatch, useAppSelector } from '../../../../store';
import { updateVirtualBackground } from '../../../../store/slices/roomSettingsSlice';
import { BackgroundConfig } from '../../../../helpers/libs/TwilioTrackProcessor';
import WebcamPreview from './webcamPreview';
import BackgroundItems from './backgroundItems';

interface WebcamSettingsProps {
  deviceId: string;
  resolution: string;
  onRetry?: () => void;
}

const WebcamSettings = ({ deviceId, resolution, onRetry }: WebcamSettingsProps) => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const allowVirtualBg = useAppSelector(
    (state) => state.session.currentRoom.metadata?.roomFeatures?.allowVirtualBg,
  );

  const onSelectBg = (bg: BackgroundConfig) => {
    dispatch(updateVirtualBackground(bg));
  };

  if (!deviceId) {
    return null;
  }

  const showVirtualBg = isSupported && allowVirtualBg !== false;

  return (
    <div className="w-full">
      <div className="w-full overflow-hidden rounded-lg relative bg-black h-40 sm:h-64 3xl:h-80">
        <WebcamPreview deviceId={deviceId} resolution={resolution} onRetry={onRetry} />
      </div>
      {showVirtualBg && (
        <>
          <div className="title text-xs md:text-sm leading-none text-Gray-700 dark:text-dark-text px-1 md:px-3 uppercase pt-4 sm:pt-5 3xl:pt-8 pb-3 sm:pb-4">
            {t('footer.modal.chose-virtual-bg')}
          </div>
          <BackgroundItems onSelect={onSelectBg} />
        </>
      )}
    </div>
  );
};

export default WebcamSettings;
