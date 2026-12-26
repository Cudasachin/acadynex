/**
 * e2e-recording-live.cjs — LIVE recording end-to-end test against a deployed
 * plugNmeet stack (the Phase 6/9 "recording actually works" gate).
 *
 * Flow:
 *   1. create a throwaway room with auto cloud recording enabled
 *   2. wait (up to 90s) for the recorder to appear as a participant
 *   3. keep the room alive ~75s so bytes are actually captured
 *   4. end the room
 *   5. poll plugNmeet's recording list until a file_path shows up
 *      (recording_proceeded → transcoding_finished)
 *
 * Run ON the deployment host, from the repo root:
 *   docker exec acadynex-backend node tests/e2e-recording-live.cjs
 *
 * Exit 0 = recording produced a playable file reference; 1 = failed.
 * Room IDs are throwaway (999998) and the room is always ended.
 */
'use strict';

const path = require('path');
const fs = require('fs');

const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !m[1].startsWith('#')) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const adapter = require('../src/services/plugnmeetAdapter');

const CLASS_ID = 999998;
const RECORDER_WAIT_MS = 90_000;   // how long we give the recorder to join
const CAPTURE_MS = 75_000;         // how long the recording runs
const FILE_WAIT_MS = 300_000;      // transcription/copy wait after room end

let failures = 0;
function check(name, cond, extra) {
  console.log(`${cond ? '✅' : '❌'} ${name}${extra ? ` — ${extra}` : ''}`);
  if (!cond) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  console.log(`=== plugNmeet RECORDING E2E against ${process.env.PLUGNMEET_SERVER_URL} ===\n`);

  // 1. create the room (auto cloud recording rides in room metadata)
  const created = await adapter.createRoom(CLASS_ID, 1, {
    title: 'Recording E2E',
    maxParticipants: 10,
    autoRecord: true,
  });
  check('room created with autoRecord', !!created.externalRoomId, JSON.stringify(created));
  const autoFlag = adapter.shouldAutoRecord({ autoRecord: true });
  check('shouldAutoRecord honours explicit true', autoFlag === true);

  // 2. ask for the recording the way a CLIENT does.
  //
  // v2.5.7 has no server-side auto-start: the only START path is
  // POST /api/recording (controllers/recording.go -> HandleRecorderTasks),
  // which the plugNmeet client calls once a moderator is in a room created
  // with enableAutoCloudRecording. This test has no browser, so without this
  // call nobody ever asks and the recorder never receives a task — the room
  // then ends with no recording, which is what "recorder not seen within 90s"
  // was actually reporting. Production was never affected: a teacher in the
  // room makes exactly this call, and pnm_recordings has rows for today's
  // real classes.
  //
  // The body is BINARY protobuf (the handler calls proto.Unmarshal) and the
  // sid has to match the one in the moderator's token, so it is read back
  // from the active room rather than assumed.
  const { toBinary, fromBinary, create } = require('@bufbuild/protobuf');
  const { RecordingReqSchema, CommonResponseSchema, RecordingTasks } = require('plugnmeet-protocol-js');
  const pnm = adapter.getPnm();
  const roomId = adapter.toRoomId(CLASS_ID);

  const modCreds = await adapter.getJoinCredentials(CLASS_ID, {
    id: 1,
    name: 'E2E Teacher',
    email: 'e2e@example.com',
    role: 'teacher',
  }, true);
  const activeInfo = await pnm.getActiveRoomInfo({ roomId });
  const sid = activeInfo?.room?.roomInfo?.sid || activeInfo?.room?.room_info?.sid || '';
  check('room sid read back for the recording request', !!sid, sid || JSON.stringify(activeInfo || {}).slice(0, 160));

  let startStatus = 'not attempted';
  if (sid && modCreds?.token) {
    const startRes = await fetch(`${process.env.PLUGNMEET_SERVER_URL}/api/recording`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/protobuf', Authorization: modCreds.token },
      body: toBinary(RecordingReqSchema, create(RecordingReqSchema, {
        task: RecordingTasks.START_RECORDING,
        roomId,
        sid,
      })),
    });
    let msg = '';
    if (startRes.ok) {
      try {
        const parsed = fromBinary(CommonResponseSchema, Buffer.from(await startRes.arrayBuffer()));
        msg = parsed.msg || '';
        startStatus = parsed.status ? 'accepted' : `refused: ${msg}`;
      } catch {
        startStatus = `HTTP ${startRes.status} (unparsable body)`;
      }
    } else {
      startStatus = `HTTP ${startRes.status}`;
    }
  }
  check('recording start accepted by the meeting server', startStatus === 'accepted', startStatus);

  // 3. wait for the recorder participant
  let recorderSeen = false;
  const deadline = Date.now() + RECORDER_WAIT_MS;
  while (Date.now() < deadline) {
    try {
      const info = await pnm.getActiveRoomInfo({ roomId });
      const blob = JSON.stringify(info || {});
      if (/recorder/i.test(blob)) { recorderSeen = true; break; }
    } catch { /* room may need a moment */ }
    await sleep(5000);
  }
  check('recorder joined the room as a participant', recorderSeen,
    recorderSeen ? '' : `not seen within ${RECORDER_WAIT_MS / 1000}s — check docker logs plugnmeet-recorder`);

  if (recorderSeen) {
    console.log(`   capturing for ${CAPTURE_MS / 1000}s…`);
    await sleep(CAPTURE_MS);
  }

  // 4. end the room (triggers recorder stop → copy → transcode → webhooks)
  const ended = await adapter.endRoom(CLASS_ID);
  check('room ended cleanly', ended.ok === true, JSON.stringify(ended));

  // 5. wait for the file path to appear on plugNmeet's side
  let filePath = null;
  let total = 0;
  const fileDeadline = Date.now() + FILE_WAIT_MS;
  while (Date.now() < fileDeadline) {
    await sleep(10_000);
    try {
      const list = await adapter.fetchRecordings(CLASS_ID);
      if (Array.isArray(list) && list.length > 0) {
        const rec = list[0];
        total = Number(rec.file_size || rec.fileSize || 0);
        filePath = rec.file_path || rec.filePath || null;
        if (filePath) break;
      }
    } catch { /* keep polling */ }
    process.stdout.write('.');
  }
  console.log('');
  check('recording file path reported by plugNmeet', !!filePath, filePath || `waited ${FILE_WAIT_MS / 1000}s`);
  if (filePath) check('file has non-zero size', total > 0, `${total} bytes`);

  // 6. cleanup regardless of outcome
  try { await adapter.endRoom(CLASS_ID); } catch { /* already ended */ }

  console.log(`\n${failures === 0 ? '✅ PASS' : '❌ FAIL'} — ${failures} failure(s)`);
  console.log(filePath
    ? `file: ${filePath}\nverify on the host: ls -la <recording_files_path>/<path>  and check backend [WEBHOOK] logs`
    : 'next diagnostics: docker logs plugnmeet-recorder | docker logs plugnmeet-server | docker logs acadynex-backend | grep WEBHOOK');
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error('recording e2e crashed:', err);
  process.exit(1);
});
