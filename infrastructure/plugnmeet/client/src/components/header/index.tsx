import React, { useCallback, useEffect, useState } from 'react';
import { Menu, MenuButton } from '@headlessui/react';
import { useTranslation } from 'react-i18next';

import { store, useAppSelector } from '../../store';
import HeaderMenus from './menus';
import RoomSettings from './room-settings';
import KeyboardShortcuts from './keyboardShortcuts';
import ExportHub from '../export-hub';
import VolumeControl from './volumeControl';
import DurationView from './durationView';
import DarkThemeSwitcher from './darkThemeSwitcher';
import HeaderLogo from './headerLogo';
import ElapsedClock from './elapsedClock';
import { PollsIconSVG } from '../../assets/Icons/PollsIconSVG';
import { getNatsConn } from '../../helpers/nats';
import { HeaderMenuIcon } from '../../assets/Icons/HeaderMenuIcon';
import UserNotifications from '../user-notifications';
import ConnectionStatus from './connectionStatus';
import MediaDegradationBanner from './mediaDegradationBanner';
import ConfirmationModal from '../../helpers/ui/confirmationModal';
import BackToMainBtn from '../breakout-room/backToMainBtn';
import { APP_LAYOUT_CLASSES } from '../../helpers/dimensions';

const Header = () => {
  const roomTitle = useAppSelector((state) => state.session.currentRoom.metadata?.roomTitle);
  const isRecorder = store.getState().session.currentUser?.isRecorder;
  const isAdmin = useAppSelector((state) => !!state.session.currentUser?.metadata?.isAdmin);

  // The LMS embeds this room in an iframe beneath its own header, which meant
  // two stacked headers eating ~100px of a laptop viewport. The LMS header is
  // gone now — this bar is the single one — so it carries the three things the
  // old one owned: the elapsed session clock, the live recording pill, and
  // (for moderators) the poll button, which asks the parent LMS document to
  // open its own composer. Same-origin postMessage both ways; the LMS ignores
  // anything that is not from its own origin.
  const openLmsPoll = useCallback(() => {
    window.parent.postMessage({ type: 'acadynex:open-poll' }, window.location.origin);
  }, []);

  const { t } = useTranslation();
  const [title, setTitle] = useState<string>('');
  const [showModal, setShowModal] = useState<boolean>(false);
  const [modalText, setModalText] = useState('');
  const [onConfirm, setOnConfirm] = useState<() => void>(() => () => {});
  const [showExportHub, setShowExportHub] = useState<boolean>(false);

  useEffect(() => {
    if (roomTitle) {
      setTitle(roomTitle);
    }
  }, [roomTitle]);

  const handleLogout = useCallback(() => {
    const confirm = async () => {
      const conn = getNatsConn();
      await conn.endSession('notifications.user-logged-out');
    };
    setModalText(t('header.menus.alert.logout'));
    setOnConfirm(() => confirm);
    setShowModal(true);
  }, [t]);

  return (
    !isRecorder && (
      <>
        <header
          id="main-header"
          aria-label={t('header.aria-label').toString()}
          className={`relative z-99999 px-2.5 sm:px-4 ${APP_LAYOUT_CLASSES.headerHeight} py-1 md:py-0 flex flex-nowrap items-center justify-between gap-2 bg-white dark:bg-dark-primary transition-transform border-b border-Gray-200 dark:border-Gray-800`}
        >
          {/* Room identity lives top-left: mark, title, elapsed clock. The old
              centered title + right-side clock split the same information
              across the bar and crowded the control cluster on laptops. The
              cluster may shrink (the title truncates) and the theme switcher
              steps aside below md, so a 360px phone still fits. */}
          <div className="left relative z-20 flex items-center gap-1.5 sm:gap-2 md:gap-2.5 lg:gap-4 justify-start min-w-0 flex-1">
            <HeaderLogo />
            <div className="hidden md:block shrink-0">
              <DarkThemeSwitcher />
            </div>
            <div className="min-w-0 flex items-center gap-2">
              <h2 className="header-title text-xs sm:text-sm 3xl:text-base font-medium text-Gray-950 dark:text-white leading-tight truncate min-w-0 max-w-[36vw] sm:max-w-[320px]">
                {title}
              </h2>
              <span className="hidden sm:inline-flex items-center gap-2 shrink-0">
                <span
                  className="h-1 w-1 rounded-full bg-Gray-300 dark:bg-Gray-600"
                  aria-hidden="true"
                />
                <ElapsedClock />
              </span>
            </div>
          </div>
          <div className="right flex items-center justify-end relative end-0 md:-end-3 shrink-0 gap-0.5 z-30 order-3">
            <BackToMainBtn />
            <DurationView />
            {isAdmin && (
              <button
                type="button"
                onClick={openLmsPoll}
                title={t('header.open-poll').toString()}
                aria-label={t('header.open-poll').toString()}
                className="relative shrink-0 w-7 md:w-8 h-7 md:h-8 flex items-center justify-center rounded-[10px] cursor-pointer focus-ring text-gray-700 dark:text-white"
              >
                <PollsIconSVG classes="w-5 h-5" />
              </button>
            )}
            <UserNotifications />
            <div className="hidden md:block">
              <ConnectionStatus />
            </div>
            <div className="hidden md:block">
              <VolumeControl />
            </div>
            <Menu>
              {({ open }) => (
                <div>
                  <MenuButton
                    className={`relative shrink-0 w-7 md:w-8 h-7 md:h-8 flex items-center justify-center rounded-[10px] cursor-pointer focus-ring ${open ? 'bg-Gray-50 dark:bg-Gray-800' : ''}`}
                    aria-label={t('header.menus.menu').toString()}
                  >
                    <div className="text-gray-700 dark:text-white cursor-pointer">
                      <HeaderMenuIcon />
                    </div>
                  </MenuButton>

                  <HeaderMenus
                    onOpenAlert={() => handleLogout()}
                    onOpenExportHub={() => setShowExportHub(true)}
                  />
                </div>
              )}
            </Menu>
          </div>
        </header>
        <MediaDegradationBanner />
        <ConfirmationModal
          show={showModal}
          onClose={() => setShowModal(false)}
          onConfirm={() => {
            onConfirm();
            setShowModal(false);
          }}
          title={t('header.menus.alert.confirm')}
          text={modalText}
        />
        <RoomSettings />
        <KeyboardShortcuts />
        <ExportHub show={showExportHub} onClose={() => setShowExportHub(false)} />
      </>
    )
  );
};

export default React.memo(Header);
