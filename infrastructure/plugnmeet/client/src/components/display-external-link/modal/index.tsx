import React, { SubmitEvent, useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { toast } from 'react-toastify';
import {
  CommonResponseSchema,
  ExternalDisplayLinkReqSchema,
  ExternalDisplayLinkTask,
} from 'plugnmeet-protocol-js';
import { create, fromBinary, toBinary } from '@bufbuild/protobuf';

import { store, useAppDispatch, useAppSelector } from '../../../store';
import {
  updateDisplayExternalLinkRoomModal,
  updateIsActiveWhiteboard,
} from '../../../store/slices/bottomIconsActivitySlice';
import sendAPIRequest from '../../../helpers/api/plugNmeetAPI';
import Modal from '../../../helpers/ui/modal';
import ActionButton from '../../../helpers/ui/actionButton';
import Checkbox from '../../../helpers/ui/checkbox';
import SavedLinks from './savedLinks';
import { unframeableHost } from '../unframeable';

/**
 * Rewrite the URL hosts that refuse to be framed into their embed form.
 *
 * YouTube answers `X-Frame-Options: DENY` on `/watch` and `/shorts` pages, so
 * sharing a normal video link produced a blank iframe for every participant
 * while the loading spinner happily reported success. `youtube-nocookie.com/embed`
 * is the URL YouTube itself provides for players.
 */
const toEmbeddableUrl = (url: URL): URL => {
  const host = url.hostname.replace(/^www\./, '');

  if (host === 'youtu.be') {
    const id = url.pathname.split('/').find(Boolean);
    if (id) return new URL(`https://www.youtube-nocookie.com/embed/${id}`);
  }

  if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com') {
    if (url.pathname === '/watch') {
      const id = url.searchParams.get('v');
      if (id) {
        const embed = new URL(`https://www.youtube-nocookie.com/embed/${id}`);
        // `t=90` (seconds) becomes the embed's `start=90`.
        const t = url.searchParams.get('t');
        if (t && /^\d+$/.test(t)) embed.searchParams.set('start', t);
        return embed;
      }
    }
    const m = url.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]+)/);
    if (m) return new URL(`https://www.youtube-nocookie.com/embed/${m[1]}`);
  }

  return url;
};

const DisplayExternalLinkModal = () => {
  const dispatch = useAppDispatch();
  const { t } = useTranslation();
  const isActive = useAppSelector(
    (state) =>
      state.session.currentRoom.metadata?.roomFeatures?.displayExternalLinkFeatures?.isActive,
  );
  const lastLink = useAppSelector(
    (state) => state.session.currentRoom.metadata?.roomFeatures?.displayExternalLinkFeatures?.link,
  );
  const [link, setLink] = useState<string>(lastLink ?? '');
  const [extraValues, setExtraValues] = useState({
    name: false,
    userId: false,
    role: false,
    meetingId: false,
  });
  const [isLoading, setIsLoading] = useState(false);

  const closeStartModal = () => {
    dispatch(updateDisplayExternalLinkRoomModal(false));
  };

  const handleCheckboxChange = useCallback((key: keyof typeof extraValues) => {
    setExtraValues((prev) => ({
      ...prev,
      [key]: !prev[key],
    }));
  }, []);

  const onSubmit = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();

    // Accept a pasted URL with no scheme ("youtube.com/watch?v=…").
    const raw = link.trim();
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;

    let url: URL;
    try {
      url = toEmbeddableUrl(new URL(withScheme));
    } catch (e) {
      console.error(e);
      toast.error(t('external-display-link-display.link-invalid'));
      return;
    }

    // Known-unframeable hosts are shared anyway — viewers get an explicit
    // panel with an "Open in new tab" way out — but the presenter is told up
    // front, so a dead-looking stage is never a surprise.
    const blocked = unframeableHost(url.toString());
    if (blocked) {
      toast.warn(t('external-display-link-display.blocked-warning', { host: blocked }));
    }

    const session = store.getState().session;
    if (extraValues.name) {
      url.searchParams.set('name', session.currentUser?.name ?? '');
    }
    if (extraValues.userId) {
      url.searchParams.set('userId', session.currentUser?.userId ?? '');
    }
    if (extraValues.role) {
      url.searchParams.set(
        'role',
        session.currentUser?.metadata?.isAdmin ? 'admin' : 'participant',
      );
    }
    if (extraValues.meetingId) {
      url.searchParams.set('meetingId', session.currentRoom.roomId);
    }

    setIsLoading(true);
    const id = toast.loading(t('please-wait'), {
      type: 'info',
    });

    let ok = false;
    let errMsg = '';
    try {
      const body = create(ExternalDisplayLinkReqSchema, {
        task: ExternalDisplayLinkTask.START_EXTERNAL_LINK,
        url: url.toString(),
      });
      const r = await sendAPIRequest(
        'externalDisplayLink',
        toBinary(ExternalDisplayLinkReqSchema, body),
        false,
        'application/protobuf',
        'arraybuffer',
      );
      const res = fromBinary(CommonResponseSchema, new Uint8Array(r));
      ok = res.status;
      errMsg = res.msg;
    } catch (err) {
      errMsg = err instanceof Error ? err.message : String(err);
    }

    if (!ok) {
      // Keep the error visible AND the modal open: the old code dismissed the
      // error toast on the next line and closed the modal anyway, so a failed
      // start looked exactly like a successful one.
      toast.update(id, {
        render: t(errMsg) || errMsg,
        type: 'error',
        isLoading: false,
        autoClose: 5000,
      });
      setIsLoading(false);
      return;
    }

    toast.dismiss(id);
    setIsLoading(false);
    // hide whiteboard to make this visible
    dispatch(updateIsActiveWhiteboard(false));
    dispatch(updateDisplayExternalLinkRoomModal(false));
  };

  const renderDisplayForm = () => {
    return (
      <Modal
        show={!isActive}
        onClose={closeStartModal}
        title={t('external-display-link-display.modal-title')}
        customClass="externalDisplayLink"
      >
        <form method="POST" onSubmit={onSubmit}>
          <SavedLinks link={link} setLink={setLink} />

          <div className="mt-4">
            <fieldset>
              <div
                className="text-sm 3xl:text-base font-medium text-gray-900 dark:text-white"
                aria-hidden="true"
              >
                {t('external-display-link-display.send-extra-values')}
              </div>
              <div className="mt-4 grid grid-cols-1 sm:grid-cols-2 gap-5">
                <Checkbox
                  id="name"
                  label={t('external-display-link-display.name')}
                  description={t('external-display-link-display.name-des')}
                  checked={extraValues.name}
                  onChange={() => handleCheckboxChange('name')}
                />
                <Checkbox
                  id="user-id"
                  label={t('external-display-link-display.user-id')}
                  description={t('external-display-link-display.user-id-des')}
                  checked={extraValues.userId}
                  onChange={() => handleCheckboxChange('userId')}
                />
                <Checkbox
                  id="user-role"
                  label={t('external-display-link-display.user-role')}
                  description={t('external-display-link-display.user-role-des')}
                  checked={extraValues.role}
                  onChange={() => handleCheckboxChange('role')}
                />
                <Checkbox
                  id="meeting-id"
                  label={t('external-display-link-display.meeting-id')}
                  description={t('external-display-link-display.meeting-id-des')}
                  checked={extraValues.meetingId}
                  onChange={() => handleCheckboxChange('meetingId')}
                />
              </div>
            </fieldset>
          </div>

          <div className="mt-8 flex justify-end">
            <ActionButton isLoading={isLoading} disabled={!link}>
              {t('external-display-link-display.display')}
            </ActionButton>
          </div>
        </form>
      </Modal>
    );
  };

  return !isActive && renderDisplayForm();
};

export default DisplayExternalLinkModal;
