import React, { useState } from 'react';
import {
  RoomUploadedFileMetadata,
  RoomUploadedFileMetadataSchema,
  RoomUploadedFileType,
} from 'plugnmeet-protocol-js';
import { create } from '@bufbuild/protobuf';

import UploadFile from './UploadFile';
import UploadedFileList from './UploadedFileList';
import { toAbsoluteHttpUrl } from './normalizeMediaUrl';
import { getConfigValue } from '../../../helpers/utils';

interface UploadProps {
  isPlayBtnLoading: boolean;
  setSelectedUrl: React.Dispatch<React.SetStateAction<string>>;
}

const Upload = ({ setSelectedUrl, isPlayBtnLoading }: UploadProps) => {
  const [newlyUploadedFile, setNewlyUploadedFile] = useState<RoomUploadedFileMetadata>();
  const [selectedFile, setSelectedFile] = useState<RoomUploadedFileMetadata>();

  const onAfterFileUploaded = (fileId: string, fileName: string, filePath: string) => {
    const newFile: RoomUploadedFileMetadata = create(RoomUploadedFileMetadataSchema, {
      fileId,
      fileName,
      filePath,
      fileType: RoomUploadedFileType.EXTERNAL_MEDIA_PLAYER_FILE,
    });
    setNewlyUploadedFile(newFile);
    // select the newly uploaded file.
    setSelectedFile(newFile);
    onFileSelectFromList(newFile);
  };

  const onFileSelectedForUpload = () => {
    // if a file was selected from the list, unselect it
    // as we are now in upload mode.
    setSelectedFile(undefined);
    setSelectedUrl('');
  };

  const onFileSelectFromList = (file: RoomUploadedFileMetadata) => {
    setSelectedFile(file);

    // The configured serverUrl is relative ('/meet'), so the naive join is a
    // relative path — and the server refuses anything that is not an absolute
    // http(s) URL. Every uploaded MP4/MP3/WebM died here with "only http and
    // https URLs are allowed". The room is same-origin for all participants,
    // so the document origin is the correct base.
    const playbackUrl = toAbsoluteHttpUrl(
      getConfigValue<string>('serverUrl', 'http://localhost:8080', 'PLUG_N_MEET_SERVER_URL') +
        '/download/uploadedFile/' +
        file.filePath,
    );
    setSelectedUrl(playbackUrl);
  };

  return (
    <>
      <UploadFile
        isPlayBtnLoading={isPlayBtnLoading}
        onAfterFileUploaded={onAfterFileUploaded}
        onFileSelectedForUpload={onFileSelectedForUpload}
      />
      <UploadedFileList
        newlyUploadedFile={newlyUploadedFile}
        selectedFile={selectedFile}
        onFileSelect={onFileSelectFromList}
      />
    </>
  );
};

export default Upload;
