/**
 * e2e-plugnmeet-live.cjs — LIVE end-to-end test against the deployed plugNmeet
 * server on the VPS. Exercises the exact same adapter the LMS backend uses.
 *
 * Run on the VPS:  cd /home/ubuntu/acadynex/backend && node tests/e2e-plugnmeet-live.cjs
 *
 * It needs the backend .env (PLUGNMEET_* vars) loaded first, e.g.:
 *   set -a; source ../.env 2>/dev/null; set +a   (or export the vars manually)
 */
'use strict';

const path = require('path');
const fs = require('fs');

// Load backend .env so PLUGNMEET_* / API vars are set
const envFile = path.join(__dirname, '..', '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !m[1].startsWith('#')) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}

const adapter = require('../src/services/plugnmeetAdapter');

const CLASS_ID = 999999; // throwaway test class
const BATCH_ID = 1;

let failures = 0;
function check(name, cond, extra) {
  const ok = !!cond;
  console.log(`${ok ? '✅' : '❌'} ${name}${extra ? ' — ' + extra : ''}`);
  if (!ok) failures++;
}

(async () => {
  console.log('=== plugNmeet LIVE E2E (server ' + process.env.PLUGNMEET_SERVER_URL + ') ===\n');

  // 1. Create room
  const created = await adapter.createRoom(CLASS_ID, BATCH_ID, {
    title: 'E2E Test Class',
    maxParticipants: 5,
  });
  check('createRoom returns roomId', created && created.externalRoomId === `acadynex-class-${CLASS_ID}`, JSON.stringify(created));

  // 2. Room is active
  const active = await adapter.isRoomActive(CLASS_ID);
  check('isRoomActive -> true after create', active === true);

  // 3. Join credentials (teacher = moderator)
  const creds = await adapter.getJoinCredentials(CLASS_ID, {
    id: 1,
    name: 'E2E Teacher',
    email: 'e2e@example.com',
    role: 'teacher',
  }, true);
  check('getJoinCredentials returns token', creds && creds.token && creds.token.length > 20);
  check('getJoinCredentials isModerator=true', creds && creds.isModerator === true);
  check('joinUrl points at client', creds && creds.joinUrl && creds.joinUrl.startsWith(process.env.PLUGNMEET_CLIENT_URL), creds && creds.joinUrl);

  // 4. Join credentials (student = NOT moderator)
  const studentCreds = await adapter.getJoinCredentials(CLASS_ID, {
    id: 2,
    name: 'E2E Student',
    email: 's2@example.com',
    role: 'student',
  }, false);
  check('student isModerator=false', studentCreds && studentCreds.isModerator === false);

  // 5. fetchRecordings (should be empty — room just created, no recording yet)
  const recs = await adapter.fetchRecordings(CLASS_ID);
  check('fetchRecordings returns array', Array.isArray(recs));

  // 5b. Phase 8 #5 — push a poll into the live room (docs/api/room/create-poll.md).
  const poll = await adapter.createPoll(CLASS_ID, {
    question: 'E2E: did this poll arrive?',
    options: ['Yes', 'Not yet'],
    userId: 1,
    duration: 60,
    isAnonymous: true,
  });
  check('createPoll succeeds while the room is live', poll && poll.ok === true && !!poll.pollId, JSON.stringify(poll));

  const badPoll = await adapter.createPoll(CLASS_ID, { question: 'one option only', options: ['yep'] });
  check('createPoll refuses a one-option poll locally', badPoll && badPoll.ok === false, JSON.stringify(badPoll));

  // 6. endRoom
  const ended = await adapter.endRoom(CLASS_ID);
  check('endRoom -> ok', ended && ended.ok === true);

  // 7. Room no longer active — plugNmeet teardown is async (~4s), so poll.
  let activeAfter = true;
  for (let i = 0; i < 10; i++) {
    activeAfter = await adapter.isRoomActive(CLASS_ID);
    if (!activeAfter) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  check('isRoomActive -> false after end (within ~20s)', activeAfter === false, activeAfter ? 'still active after polling' : undefined);

  // 8. Phase 8 #3 — the room-end export writes a MEETING_ANALYTICS artifact.
  // It runs AFTER teardown (PrepareToExportAnalytics), so poll for it.
  let artifacts = [];
  for (let i = 0; i < 20; i++) {
    artifacts = await adapter.fetchArtifacts(CLASS_ID);
    if (artifacts.length) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  check('room-end export produced an analytics artifact', artifacts.length > 0, `got ${artifacts.length}`);
  check(
    'the artifact carries its report file name',
    artifacts.length > 0 && /\.json$/.test(artifacts[0].fileName || ''),
    artifacts.length ? artifacts[0].fileName : 'no artifact'
  );
  check(
    'the artifact belongs to this class room',
    artifacts.length > 0 && artifacts[0].roomId === `acadynex-class-${CLASS_ID}`,
    artifacts.length ? artifacts[0].roomId : 'no artifact'
  );

  console.log('\n=== RESULT: ' + (failures === 0 ? 'ALL PASSED' : failures + ' FAILURE(S)') + ' ===');
  process.exit(failures === 0 ? 0 : 1);
})().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
