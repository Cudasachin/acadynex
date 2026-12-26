/**
 * plugnmeet-adapter.test.cjs — Verifies the plugNmeet adapter produces valid
 * SDK requests (no server required — the SDK transport is monkey-patched).
 *
 * Verifies:
 *   - createRoom serializes a valid CreateRoomReq (camelCase fields, RoomMetadata)
 *   - room capacity is configurable: per-batch > per-tenant env > 150 default,
 *     clamped to the ceiling plugNmeet enforces in config.yaml
 *   - auto-recording can be turned off per class and per tenant (recording slots
 *     are the scarce resource on the box)
 *   - extraData carries the Acadynex class/batch mapping
 *   - recordingFeatures.enableAutoCloudRecording is set (automatic recording)
 *   - getJoinCredentials serializes a valid GenerateTokenReq and builds joinUrl
 *   - startRecording/stopRecording are safe no-ops
 *
 * Run: node tests/plugnmeet-adapter.test.cjs
 */

'use strict';

const { PlugNmeet } = require('plugnmeet-sdk-js');
const adapter = require('../src/services/plugnmeetAdapter');

let passed = 0;
let failed = 0;
function check(name, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ FAIL: ${name}${detail ? ` — ${detail}` : ''}`); }
}

(async () => {
  console.log('\n=== plugNmeet adapter SDK serialization tests ===\n');

  // ── createRoom ─────────────────────────────────────────────────────────────
  let createJson = null;
  const { create, toJsonString } = require('@bufbuild/protobuf');
  const { CreateRoomReqSchema, GenerateTokenReqSchema } = require('plugnmeet-protocol-js');
  const proto = Object.getPrototypeOf(new PlugNmeet('http://x', 'k', 's'));
  proto.createRoom = async function (params) {
    createJson = toJsonString(CreateRoomReqSchema, create(CreateRoomReqSchema, params));
    return { status: true, msg: 'ok' };
  };
  const pnm = adapter.getPnm();
  pnm.createRoom = proto.createRoom;

  await adapter.createRoom(123, 5, { title: 'English Class' });

  check('createRoom succeeds (no schema error)', createJson !== null);
  const createData = createJson ? JSON.parse(createJson) : {};
  check('roomId is deterministic', createData.roomId === 'acadynex-class-123');
  check('emptyTimeout is set', createData.emptyTimeout === 300);
  // Capacity is configurable, not a hard 25. Precedence: caller (per-batch) >
  // PLUGNMEET_MAX_PARTICIPANTS (per-tenant) > 150, clamped to the ceiling that
  // must match config.yaml room_default_settings.max_participants.
  check('maxParticipants defaults to 150 when the caller omits it', createData.maxParticipants === 150);
  check('DEFAULT_MAX_PARTICIPANTS is 150', adapter.DEFAULT_MAX_PARTICIPANTS === 150);
  check('ceiling exported for admission control', adapter.MAX_PARTICIPANTS_CEILING === 150);

  // per-batch override wins over the tenant default
  await adapter.createRoom(124, 6, { title: 'Capsule Batch', maxParticipants: 40 });
  const overrideData = JSON.parse(createJson);
  check('per-batch maxParticipants override is honoured', overrideData.maxParticipants === 40);

  // above the ceiling it is clamped (plugNmeet would clamp silently server-side)
  check('request above the ceiling is clamped to it', adapter.resolveMaxParticipants({ maxParticipants: 5000 }) === 150);
  check('garbage/negative/zero caps fall through to the tenant default', adapter.resolveMaxParticipants({ maxParticipants: -3 }) === 150);

  // per-tenant default via env, read at call time so ops can change it without a code edit
  process.env.PLUGNMEET_MAX_PARTICIPANTS = '60';
  check('PLUGNMEET_MAX_PARTICIPANTS sets the tenant default', adapter.resolveMaxParticipants({}) === 60);
  process.env.PLUGNMEET_MAX_PARTICIPANTS_CEILING = '50';
  check('tenant default is clamped by PLUGNMEET_MAX_PARTICIPANTS_CEILING', adapter.resolveMaxParticipants({}) === 50);
  delete process.env.PLUGNMEET_MAX_PARTICIPANTS;
  delete process.env.PLUGNMEET_MAX_PARTICIPANTS_CEILING;

  // Recording is the scarce resource; both opt-outs must work.
  check('auto recording on by default', adapter.buildRoomMetadata(1, 1, {}).roomFeatures.recordingFeatures.enableAutoCloudRecording === true);
  check('autoRecord:false opts one class out', adapter.buildRoomMetadata(1, 1, { autoRecord: false }).roomFeatures.recordingFeatures.enableAutoCloudRecording === false);
  process.env.PLUGNMEET_AUTO_RECORD = 'false';
  check('PLUGNMEET_AUTO_RECORD=false opts the whole tenant out', adapter.shouldAutoRecord({}) === false);
  delete process.env.PLUGNMEET_AUTO_RECORD;

  check('metadata is an object (RoomMetadata)', typeof createData.metadata === 'object');
  check('metadata.roomTitle set', createData.metadata.roomTitle === 'English Class');
  check('extraData carries acadynex_class_id', createData.metadata.extraData && createData.metadata.extraData.acadynex_class_id === '123');
  check('extraData carries acadynex_batch_id', createData.metadata.extraData && createData.metadata.extraData.acadynex_batch_id === '5');
  check('extraData keeps legacy edusuite keys during rollout', createData.metadata.extraData && createData.metadata.extraData.edusuite_class_id === '123' && createData.metadata.extraData.edusuite_batch_id === '5');
  check('extraData does not duplicate the canonical keys', createData.metadata.extraData
    && Object.keys(createData.metadata.extraData).sort().join(',') === 'acadynex_batch_id,acadynex_class_id,edusuite_batch_id,edusuite_class_id');
  check('toRoomId mints the acadynex prefix', adapter.toRoomId(9) === 'acadynex-class-9');
  check('toUserId mints the acadynex prefix', adapter.toUserId(7) === 'acadynex-user-7');
  check('parseRoomId reads the new prefix', adapter.parseRoomId('acadynex-class-9') === '9');
  check('parseRoomId still reads the legacy prefix', adapter.parseRoomId('edusuite-class-9') === '9');
  check('parseRoomId rejects foreign rooms', adapter.parseRoomId('other-room-9') === null);
  check('parseUserId reads the new prefix', adapter.parseUserId('acadynex-user-7') === '7');
  check('parseUserId still reads the legacy prefix', adapter.parseUserId('edusuite-user-7') === '7');
  check('parseUserId rejects foreign ids', adapter.parseUserId('other-user-7') === null);
  check('auto cloud recording enabled', createData.metadata.roomFeatures && createData.metadata.roomFeatures.recordingFeatures && createData.metadata.roomFeatures.recordingFeatures.enableAutoCloudRecording === true);
  check('whiteboard enabled without invalid empty preloadFile', createData.metadata.roomFeatures && createData.metadata.roomFeatures.whiteboardFeatures && createData.metadata.roomFeatures.whiteboardFeatures.isAllow === true && !createData.metadata.roomFeatures.whiteboardFeatures.preloadFile);
  check('logoutUrl is a valid URI', createData.metadata && typeof createData.metadata.logoutUrl === 'string' && /^https?:\/\//.test(createData.metadata.logoutUrl));
  check('waiting room disabled', !(createData.metadata.roomFeatures && createData.metadata.roomFeatures.waitingRoomFeatures && createData.metadata.roomFeatures.waitingRoomFeatures.isActive === true));
  check('defaultLockSettings explicitly unlocks whiteboard', createData.metadata && createData.metadata.defaultLockSettings && createData.metadata.defaultLockSettings.lockWhiteboard === false);

  // ── Broadcast (webinar) mode ───────────────────────────────────────────────
  // plugNmeet applies a room's default locks to every NON-admin participant and
  // gives an admin a fresh lock set, so these three flags are the whole
  // "students watch, the teacher presents" rule at the room level.
  const bcast = adapter.buildRoomMetadata(1, 1, { broadcastMode: true });
  check('broadcast room locks the participant microphone', bcast.defaultLockSettings.lockMicrophone === true);
  check('broadcast room locks the participant camera', bcast.defaultLockSettings.lockWebcam === true);
  check('broadcast room locks participant screen sharing', bcast.defaultLockSettings.lockScreenSharing === true);
  check('broadcast room leaves cohort chat open for questions', bcast.defaultLockSettings.lockChat !== true);
  const interactive = adapter.buildRoomMetadata(1, 1, {});
  check('an interactive room leaves participants unlocked', interactive.defaultLockSettings.lockMicrophone === false && interactive.defaultLockSettings.lockWebcam === false);

  // ── getJoinCredentials ─────────────────────────────────────────────────────
  let tokenJson = null;
  proto.getJoinToken = async function (params) {
    tokenJson = toJsonString(GenerateTokenReqSchema, create(GenerateTokenReqSchema, params));
    return { status: true, token: 'TEST_TOKEN_XYZ', msg: 'ok' };
  };
  pnm.getJoinToken = proto.getJoinToken;

  const creds = await adapter.getJoinCredentials(123, { id: 42, name: 'Sidhant' }, false);
  const tokenReq = tokenJson ? JSON.parse(tokenJson) : {};
  check('getJoinCredentials returns joinUrl + token', !!(creds.joinUrl && creds.token === 'TEST_TOKEN_XYZ'));
  // The plugNmeet client resolves ./assets relatively, so the join URL's path
  // must end in '/'. Previously the base was '<host>/client' and the code
  // appended '/', producing '<host>/client/?access_token=…'; the default is now
  // the server root, which is what production serves behind nginx `/meet/`.
  check('joinUrl carries access_token', creds.joinUrl.includes('access_token=TEST_TOKEN_XYZ'));
  check('joinUrl path ends with / before the query (relative asset resolution)',
    creds.joinUrl.split('?')[0].endsWith('/'), true);
  check('joinUrl does not double a slash', !/\/\?/.test(creds.joinUrl.split('?access')[0] + '/'));
  check('joinUrl carries the branded custom_design', creds.joinUrl.includes('custom_design='));
  const design = JSON.parse(decodeURIComponent(creds.joinUrl.split('custom_design=')[1]));
  // Meeting UI overhaul contract: the server sends ONLY accents. Surfaces
  // (buttons, panels, header, footer) are owned by the client's --pnm-* palette
  // in src/styles/variables.css, which ships BOTH a light and a dark variant —
  // a server-sent surface colour can only describe one theme, and the old
  // dark-navy surfaces were what painted a black canvas onto the white theme.
  // Each accent therefore also has a dark_* twin for body.dark. The accents
  // are the Acadynex navy ramp: Navy on light, the lightened navy on dark.
  // Change these together with customDesign in src/services/plugnmeetAdapter.js.
  check('custom_design sends the light-theme primary accent (Acadynex Navy)', design.primary_color === '#2B4162');
  check('custom_design sends the dark-theme primary accent (lightened navy)', design.dark_primary_color === '#A9BFE2');
  check('custom_design sends both secondary accents',
    design.secondary_color === '#3F4B60' && design.dark_secondary_color === '#C9D3E4');
  check('custom_design does NOT send surface colours (client palette owns them)',
    design.primary_btn_bg_color === undefined &&
    design.secondary_btn_bg_color === undefined &&
    design.footer_icon_bg_color === undefined &&
    design.side_panel_bg_color === undefined);
  // The adapter intentionally appends ?v=<stamp> so the CDN cannot pin an old
  // classroom theme. Compare the pathname and assert the cache-bust parameter
  // separately instead of comparing the whole URL.
  const asset = (value) => {
    const parsed = new URL(String(value || ''), 'https://test.invalid');
    return { pathname: parsed.pathname, version: parsed.searchParams.get('v') };
  };
  const lightMark = asset(design.custom_logo);
  check('custom_design carries the Acadynex mark for the dark classroom header',
    lightMark.pathname.endsWith('/brand/acadynex-mark-light.svg') && lightMark.version === '20261221',
    JSON.stringify(lightMark));
  const navyMark = asset(design.custom_logo_dark);
  check('custom_design carries the navy mark for the light classroom header',
    navyMark.pathname.endsWith('/brand/acadynex-mark-navy.svg') && navyMark.version === '20261221',
    JSON.stringify(navyMark));
  const themeCss = asset(design.custom_css_url);
  check('custom_design points at the theme stylesheet',
    themeCss.pathname.endsWith('/plugnmeet-theme.css') && themeCss.version === '20261221',
    JSON.stringify(themeCss));
  check('userInfo.userId namespaced', tokenReq.userInfo && tokenReq.userInfo.userId === 'acadynex-user-42');
  check('student is not admin', tokenReq.userInfo && tokenReq.userInfo.isAdmin !== true);

  const modCreds = await adapter.getJoinCredentials(123, { id: 9, name: 'Teacher' }, true);
  const modTokenJson = JSON.parse(tokenJson);
  check('teacher is admin', modTokenJson.userInfo.isAdmin === true);
  check('teacher token returned', modCreds.isModerator === true);

  // The room default can predate a mid-schedule switch to broadcast mode, so the
  // participant's own token states the lock too. plugNmeet only fills UNSET
  // fields of a participant's lock set from the room default
  // (AssignLockSettingsToUser in the vendored server), so an explicit true here
  // cannot be widened back to false by a stale room.
  const bcastStudent = await adapter.getJoinCredentials(123, { id: 42, name: 'Sidhant' }, false, { broadcastMode: true });
  const bcastTokenReq = JSON.parse(tokenJson);
  check('broadcast student token carries the mic lock', !!(bcastTokenReq.userInfo.userMetadata && bcastTokenReq.userInfo.userMetadata.lockSettings && bcastTokenReq.userInfo.userMetadata.lockSettings.lockMicrophone === true));
  check('broadcast student token carries the camera lock', !!(bcastTokenReq.userInfo.userMetadata.lockSettings.lockWebcam === true));
  check('broadcast student token carries the screen-share lock', !!(bcastTokenReq.userInfo.userMetadata.lockSettings.lockScreenSharing === true));
  check('broadcast student is told they cannot publish', bcastStudent.canPublish === false && bcastStudent.broadcastMode === true);

  // The instructor must never be locked out of their own broadcast.
  await adapter.getJoinCredentials(123, { id: 9, name: 'Teacher' }, true, { broadcastMode: true });
  const bcastModReq = JSON.parse(tokenJson);
  check('broadcast instructor token carries no participant locks', !bcastModReq.userInfo.userMetadata || !bcastModReq.userInfo.userMetadata.lockSettings);
  check('broadcast instructor can still publish', bcastModReq.userInfo.isAdmin === true);

  // ── Recording no-ops ───────────────────────────────────────────────────────
  const startRes = await adapter.startRecording(123);
  check('startRecording is a safe no-op', startRes.recordingId === null);
  const stopRes = await adapter.stopRecording(123);
  check('stopRecording is a safe no-op', stopRes.ok === true);

  // ── Outbound call timeout (docs/upgrade/04 F1) ─────────────────────────────
  // The SDK's axios client sets no timeout: a plugNmeet-server that accepts
  // TCP but stalls would hang joinClass/endRoom forever and a hung recording
  // reconcile would hold its mutex, silently disabling the 15-min self-heal.
  // Every SDK call is raced against PLUGNMEET_CALL_TIMEOUT_MS instead.
  const prevTimeoutEnv = process.env.PLUGNMEET_CALL_TIMEOUT_MS;
  process.env.PLUGNMEET_CALL_TIMEOUT_MS = '50';
  pnm.createRoom = () => new Promise(() => {}); // never settles
  let timeoutErr = null;
  try {
    await adapter.createRoom(125, 5, { title: 'Hang test' });
  } catch (err) {
    timeoutErr = err;
  }
  check(
    'a hung createRoom rejects with PLUGNMEET_TIMEOUT instead of hanging',
    timeoutErr && timeoutErr.code === 'PLUGNMEET_TIMEOUT',
    timeoutErr && timeoutErr.message
  );
  if (prevTimeoutEnv === undefined) delete process.env.PLUGNMEET_CALL_TIMEOUT_MS;
  else process.env.PLUGNMEET_CALL_TIMEOUT_MS = prevTimeoutEnv;
  pnm.createRoom = async () => ({ status: true, msg: 'ok' }); // restore

  // ── probeReachable: outage vs "room not active" (docs/upgrade/04 F3) ──────
  // The SDK swallows transport errors into {status:false, msg}, so the probe
  // must classify the message: during an outage the reconciler has to leave
  // healthy rows alone instead of marking them failed.
  pnm.isRoomActive = async () => ({
    status: false,
    msg: 'connect ECONNREFUSED 127.0.0.1:7880',
  });
  let probe = await adapter.probeReachable();
  check('probe: ECONNREFUSED msg means unreachable', probe.reachable === false);

  pnm.isRoomActive = async () => ({ status: false, msg: 'timeout of 10000ms exceeded' });
  probe = await adapter.probeReachable();
  check('probe: axios timeout msg means unreachable', probe.reachable === false);

  pnm.isRoomActive = async () => ({ status: false, msg: '{"msg":"room not active"}' });
  probe = await adapter.probeReachable();
  check('probe: HTTP error body still means the server answered', probe.reachable === true);

  pnm.isRoomActive = async () => ({ status: false, msg: 'room not active' });
  probe = await adapter.probeReachable();
  check('probe: server-answered "not active" stays reachable', probe.reachable === true && probe.status === false);

  pnm.isRoomActive = async () => ({ status: true, msg: 'ok' });
  probe = await adapter.probeReachable();
  check('probe: healthy server is reachable and active', probe.reachable === true && probe.status === true);

  pnm.isRoomActive = async () => { throw new Error('connect ECONNRESET'); };
  probe = await adapter.probeReachable();
  check('probe: thrown transport error means unreachable', probe.reachable === false);
  delete pnm.isRoomActive; // back to the prototype implementation

  // ── resolveClientBase: unset env must not collapse to '/' (F5) ────────────
  // With no PLUGNMEET_CLIENT_URL at all the module default is the right
  // answer; returning '/' made every join URL the LMS root with an
  // access_token query — a blank classroom frame. An explicitly EMPTY string
  // keeps the legacy '/' behaviour pinned by plugnmeet-live-integration.
  {
    const resolve = adapter.__resolveClientBase;
    const savedClientUrl = process.env.PLUGNMEET_CLIENT_URL;
    try {
      delete process.env.PLUGNMEET_CLIENT_URL;
      const base = resolve(undefined);
      check(
        'resolver: unset env falls back to the module default, not "/"',
        base === 'http://localhost:7880/',
        base
      );
      process.env.PLUGNMEET_CLIENT_URL = 'https://x.example/meet';
      check(
        'resolver: env set later still wins (read per call)',
        resolve(undefined) === 'https://x.example/meet/'
      );
      process.env.PLUGNMEET_CLIENT_URL = '';
      check(
        'resolver: explicitly empty env keeps the legacy relative path',
        resolve(undefined) === '/'
      );
    } finally {
      if (savedClientUrl === undefined) delete process.env.PLUGNMEET_CLIENT_URL;
      else process.env.PLUGNMEET_CLIENT_URL = savedClientUrl;
    }
  }

  // ── fetchRecordings uses roomIds ───────────────────────────────────────────
  //
  // The mock must use the REAL protobuf-es shape. The SDK's
  // FetchRecordingsResult has `recordingsList` (camelCase — the proto local
  // name), and each RecordingInfo has `recordId`, `filePath`, `fileSize` and
  // `creationTime`. An earlier version of this mock used the snake_case
  // spelling, which is what the adapter was also checking — so the mismatch
  // with the live server was invisible to the tests and `fetchRecordings()`
  // silently returned [] in production, disabling the whole recording-repair
  // pipeline.
  let fetchParams = null;
  proto.fetchRecordings = async function (params) {
    fetchParams = params;
    return {
      status: true,
      result: {
        totalRecordings: '1',
        recordingsList: [
          {
            recordId: 'rec-abc',
            roomId: 'acadynex-class-123',
            filePath: '/recordings/node_01/acadynex-class-123/rec-abc.mp4',
            fileSize: 524288000.5,
            creationTime: '2026-09-26T10:00:00Z',
          },
        ],
      },
    };
  };
  pnm.fetchRecordings = proto.fetchRecordings;
  const recs = await adapter.fetchRecordings(123);
  check('fetchRecordings called with roomIds', fetchParams && Array.isArray(fetchParams.roomIds) && fetchParams.roomIds[0] === 'acadynex-class-123');
  check('fetchRecordings returns list', Array.isArray(recs));
  check('fetchRecordings returns the SDK camelCase list', recs.length === 1, `got ${recs.length}`);
  check('the recording id is the SDK camelCase field', recs[0] && recs[0].recordId === 'rec-abc');
  check('the file path is the SDK camelCase field', recs[0] && recs[0].filePath.includes('rec-abc.mp4'));

  // ── analytics artifacts (Phase 8 #3) ───────────────────────────────────────
  //
  // The room has to be created WITH the analytics feature or plugNmeet throws
  // the export away at room end ("analytics feature was not enabled for this
  // room") and every one of these calls below would return an empty list for a
  // reason no error would show.
  check(
    'room features enable analytics',
    adapter.buildRoomMetadata(1, 1, {}).roomFeatures.enableAnalytics === true
  );

  let artifactParams = null;
  proto.fetchArtifacts = async function (params) {
    artifactParams = params;
    return {
      status: true,
      result: {
        totalArtifacts: '1',
        artifactsList: [
          {
            artifactId: 'uuid-1',
            roomId: 'acadynex-class-123',
            type: 1,
            created: '2026-11-06T10:00:00Z',
            metadata: {
              fileInfo: {
                filePath: 'meeting_analytics/acadynex-class-123/analytics-sid-1-1730000000000.json',
                fileSize: 2048,
                mimeType: 'application/json',
              },
            },
          },
        ],
      },
    };
  };
  pnm.fetchArtifacts = proto.fetchArtifacts;
  const artifacts = await adapter.fetchArtifacts(123);
  check(
    'fetchArtifacts queries the class room and the analytics type',
    artifactParams
      && artifactParams.roomIds[0] === 'acadynex-class-123'
      && artifactParams.type === 1
      && artifactParams.orderBy === 'DESC'
  );
  check('fetchArtifacts returns the SDK camelCase list', artifacts.length === 1, `got ${artifacts.length}`);
  check('artifact id is normalized', artifacts[0] && artifacts[0].artifactId === 'uuid-1');
  check(
    'report file name comes from the stored path',
    artifacts[0] && artifacts[0].fileName === 'analytics-sid-1-1730000000000.json',
    artifacts[0] && artifacts[0].fileName
  );
  check('artifact file size is normalized', artifacts[0] && artifacts[0].fileSize === 2048);

  // snake_case must keep working: a rename upstream must not empty the list.
  proto.fetchArtifacts = async () => ({
    status: true,
    result: { artifacts_list: [{ artifact_id: 'uuid-2', room_id: 'acadynex-class-123' }] },
  });
  pnm.fetchArtifacts = proto.fetchArtifacts;
  const snake = await adapter.fetchArtifacts(123);
  check('fetchArtifacts accepts the snake_case spelling', snake.length === 1 && snake[0].artifactId === 'uuid-2');

  // No artifacts yet (server answers NotFoundErr) is a normal empty list.
  proto.fetchArtifacts = async () => ({ status: false, msg: 'not found' });
  pnm.fetchArtifacts = proto.fetchArtifacts;
  const none = await adapter.fetchArtifacts(123);
  check('fetchArtifacts returns [] when the class has no reports', Array.isArray(none) && none.length === 0);
  proto.fetchArtifacts = async () => { throw new Error('boom'); };
  pnm.fetchArtifacts = proto.fetchArtifacts;
  const threw = await adapter.fetchArtifacts(123);
  check('fetchArtifacts returns [] when the meeting server errors', Array.isArray(threw) && threw.length === 0);

  // getArtifactInfo is what the download route authorizes on, so the room →
  // class parse is the security-relevant half of this feature.
  proto.getArtifactInfo = async (params) => ({
    status: true,
    artifactInfo: {
      artifactId: params.artifactId,
      roomId: 'acadynex-class-42',
      created: '2026-11-06T10:00:00Z',
      metadata: { fileInfo: { filePath: 'meeting_analytics/acadynex-class-42/analytics-x.json' } },
    },
  });
  pnm.getArtifactInfo = proto.getArtifactInfo;
  const own = await adapter.getArtifactInfo('uuid-1');
  check('getArtifactInfo maps the room back to the LMS class', own && own.classId === 42);
  check('getArtifactInfo exposes the report file name', own && own.fileName === 'analytics-x.json');

  proto.getArtifactInfo = async () => ({
    status: true,
    artifactInfo: { artifactId: 'uuid-9', roomId: 'someone-elses-room' },
  });
  pnm.getArtifactInfo = proto.getArtifactInfo;
  const foreign = await adapter.getArtifactInfo('uuid-9');
  check('getArtifactInfo refuses a room this LMS did not create', foreign !== null && foreign.classId === null);

  proto.getArtifactInfo = async () => ({ status: false, msg: 'not found' });
  pnm.getArtifactInfo = proto.getArtifactInfo;
  check('getArtifactInfo returns null when the artifact is missing', (await adapter.getArtifactInfo('nope')) === null);

  // downloadArtifact fetches the bytes server-side: the browser never has to
  // resolve the meeting server's origin, and the token never reaches the page.
  const realFetch = global.fetch;
  let fetchedUrl = null;
  global.fetch = async (url) => {
    fetchedUrl = url;
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      arrayBuffer: async () => new TextEncoder().encode('{"ok":true}').buffer,
    };
  };
  proto.getArtifactDownloadToken = async () => ({ status: true, token: 'tok-1' });
  pnm.getArtifactDownloadToken = proto.getArtifactDownloadToken;
  try {
    const file = await adapter.downloadArtifact('uuid-1');
    check('downloadArtifact returns the bytes', file !== null && Buffer.isBuffer(file.buffer) && file.buffer.length > 0);
    check('downloadArtifact forwards the content type', file && file.contentType === 'application/json');
    check(
      'downloadArtifact hits the INTERNAL server url with the token',
      fetchedUrl && fetchedUrl.includes('/download/artifact/tok-1') && fetchedUrl.startsWith('http'),
      fetchedUrl
    );
  } finally {
    global.fetch = realFetch;
  }
  proto.getArtifactDownloadToken = async () => ({ status: false, msg: 'no' });
  pnm.getArtifactDownloadToken = proto.getArtifactDownloadToken;
  global.fetch = async () => { throw new Error('must not be called without a token'); };
  try {
    check('downloadArtifact returns null when no token is issued', (await adapter.downloadArtifact('uuid-1')) === null);
  } finally {
    global.fetch = realFetch;
  }

  // ── LMS-driven polls + pre-assigned breakout groups (Phase 8 #5) ──────────
  //
  // The field names are the whole test: protobuf-es drops keys it does not
  // recognise, so a snake_case `is_anonymous` would silently ship a poll with
  // the wrong semantics instead of failing anywhere.
  const { CreatePollReqSchema } = require('plugnmeet-protocol-js');

  let pollJson = null;
  proto.createPoll = async function (params) {
    pollJson = toJsonString(CreatePollReqSchema, create(CreatePollReqSchema, params));
    return { status: true, msg: 'success', pollId: 'poll-1' };
  };
  pnm.createPoll = proto.createPoll;

  const pollRes = await adapter.createPoll(123, {
    question: 'Did that land?',
    options: ['Yes', 'Not yet'],
    userId: 42,
    duration: 60,
    isAnonymous: true,
    isMultiple: true,
  });
  const pollData = pollJson ? JSON.parse(pollJson) : {};
  check('createPoll succeeds', pollRes.ok === true && pollRes.pollId === 'poll-1');
  check('createPoll targets the class room', pollData.roomId === 'acadynex-class-123', pollData.roomId);
  check('createPoll attributes the poll to the LMS user', pollData.userId === 'acadynex-user-42', pollData.userId);
  check('createPoll sends the question', pollData.question === 'Did that land?');
  check(
    'createPoll options are 1-based with our text',
    Array.isArray(pollData.options)
      && pollData.options.length === 2
      && pollData.options[0].id === 1
      && pollData.options[1].text === 'Not yet',
    JSON.stringify(pollData.options)
  );
  check('createPoll carries the flags (camelCase)', pollData.isAnonymous === true && pollData.isMultiple === true);
  check('createPoll carries the auto-close duration', pollData.duration === 60);

  pollJson = null;
  const badPoll = await adapter.createPoll(123, { question: 'Only one?', options: ['yep'] });
  check('a one-option poll is refused locally', badPoll.ok === false && /at least two/.test(badPoll.msg), badPoll.msg);
  const emptyPoll = await adapter.createPoll(123, { question: '   ', options: ['a', 'b'] });
  check('a blank question is refused locally', emptyPoll.ok === false && /question/.test(emptyPoll.msg), emptyPoll.msg);
  check('a refused poll never reaches the meeting server', pollJson === null);

  proto.createPoll = async () => ({ status: false, msg: 'room-not-active' });
  pnm.createPoll = proto.createPoll;
  const inactive = await adapter.createPoll(123, { question: 'Q?', options: ['a', 'b'] });
  check('a meeting-server refusal is returned, not thrown', inactive.ok === false && inactive.msg === 'room-not-active');

  // Breakout pre-assignment rides on the room metadata.
  const withGroups = adapter.buildRoomMetadata(1, 1, {
    breakoutRooms: [
      { title: 'Group 1', userIds: ['acadynex-user-7'] },
      { title: 'Group 2', userIds: ['acadynex-user-8', 'acadynex-user-9'] },
    ],
  });
  const bk = withGroups.roomFeatures.breakoutRoomFeatures;
  check('breakout rooms stay allowed when groups are pre-assigned', bk.isAllow === true);
  check('pre-assigned groups are passed through', Array.isArray(bk.preassignedRooms) && bk.preassignedRooms.length === 2);
  check('a group keeps its title and users', bk.preassignedRooms[1].title === 'Group 2' && bk.preassignedRooms[1].userIds.length === 2);
  check('allowed_number_rooms still covers the groups', bk.allowedNumberRooms >= bk.preassignedRooms.length);

  // The server REJECTS a room whose pre-assigned list is longer than
  // allowed_number_rooms (room_create.go), so an over-long list has to be
  // clamped here rather than sent.
  const tooMany = adapter.buildRoomMetadata(1, 1, {
    breakoutRooms: Array.from({ length: 12 }, (_, i) => ({ title: `G${i}`, userIds: [`acadynex-user-${i}`] })),
  });
  check(
    'an over-long group list is clamped to the room limit',
    tooMany.roomFeatures.breakoutRoomFeatures.preassignedRooms.length === adapter.MAX_BREAKOUT_ROOMS,
    tooMany.roomFeatures.breakoutRoomFeatures.preassignedRooms.length
  );
  const noGroups = adapter.buildRoomMetadata(1, 1, {});
  check(
    'no pre-assigned list means no preassignedRooms key at all',
    noGroups.roomFeatures.breakoutRoomFeatures.preassignedRooms === undefined
  );

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})();
