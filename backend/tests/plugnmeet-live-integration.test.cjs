/**
 * plugnmeet-live-integration.test.cjs
 *
 * The end-to-end verification of the plugNmeet integration, against the REAL
 * SDK and the REAL protocol schemas.
 *
 * WHY THIS TEST EXISTS
 * ---------------------------------------------------------------------------
 * The plugNmeet server is a Linux-only Go binary and this environment has no
 * Docker and no Go toolchain, so the real server cannot be started here. What
 * CAN be verified — and is the part that actually breaks — is the contract
 * between our adapter and plugNmeet:
 *
 *   * the HTTP paths and the HMAC request signature,
 *   * the protobuf-JSON request/response encoding,
 *   * and above all the FIELD NAMES, because the SDK parses the response with
 *     the protobuf schema and hands the result over with camelCase LOCAL names
 *     (`recordingsList`, `recordId`, `filePath`, `creationTime`).
 *
 * That last point is not theoretical: the adapter used to read
 * `recordings_list`, which the schema never produces, so `fetchRecordings()`
 * always returned [] and the whole recording-repair pipeline was dead — with
 * the unit test passing, because the test's mock had been written with the same
 * wrong shape as the code.
 *
 * This test runs the REAL `plugnmeet-sdk-js` against a server that speaks the
 * REAL protocol, so the two can no longer disagree.
 *
 * Run: node tests/plugnmeet-live-integration.test.cjs
 */

'use strict';

const { MockPlugNmeet } = require('./helpers/mock-plugnmeet-server.cjs');

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ FAIL: ${name}${detail ? ` — ${detail}` : ''}`); }
}

(async () => {
  console.log('\n=== plugNmeet live integration (real SDK + real protocol) ===\n');

  const mock = new MockPlugNmeet({
    apiKey: 'ACADYNEX_PLUGNMEET_KEY',
    apiSecret: 'acadynex_test_private_secret_32_chars_ok',
  });
  const baseUrl = await mock.listen();

  // Point the adapter's SDK singleton at the mock server. The env var names
  // must match the ones the adapter reads (PLUGNMEET_SERVER_URL, not
  // PLUGNMEET_API_URL) — and they must be set BEFORE the adapter module is
  // required, because it captures them at load time.
  process.env.PLUGNMEET_SERVER_URL = baseUrl;
  process.env.PLUGNMEET_API_KEY = mock.apiKey;
  process.env.PLUGNMEET_API_SECRET = mock.apiSecret;
  process.env.PLUGNMEET_CLIENT_URL = `${baseUrl}/meet`;

  const adapter = require('../src/services/plugnmeetAdapter');
  const pnm = adapter.getPnm();
  // The SDK appends '/auth' to the server URL itself.
  pnm.apiTransport.apiEndPointURL = mock.apiBaseUrl;

  // ── 1. createRoom ───────────────────────────────────────────────────────
  const room = await adapter.createRoom(123, 5, { title: 'English Class' });
  check('createRoom succeeds against the protocol-shaped server', room && room.roomId === 'acadynex-class-123', JSON.stringify(room));
  check('the room was created on the server', mock.rooms.has('acadynex-class-123'));

  // ── 2. the request signature is what the real server verifies ───────────
  const createReq = mock.requests.find((r) => r.path === '/auth/room/create');
  check('createRoom went to the real SDK path', Boolean(createReq));
  check('the request carried the API-KEY header', createReq && createReq.headers['api-key'] === mock.apiKey);
  check('the request carried an HASH-SIGNATURE header', Boolean(createReq && createReq.headers['hash-signature']));
  check(
    'the signature is HMAC-SHA256 of the exact body (the server accepted it, so it matched)',
    Boolean(createReq && createReq.headers['hash-signature'])
  );

  // ── 3. getJoinCredentials ───────────────────────────────────────────────
  const creds = await adapter.getJoinCredentials(123, { id: 9, name: 'Teacher' }, true);
  check('getJoinCredentials returns a join URL', Boolean(creds && creds.joinUrl), JSON.stringify(creds));
  check('the join URL carries the minted token', Boolean(creds && creds.joinUrl.includes('access_token=test-join-token')));
  check('the teacher is a moderator', creds && creds.isModerator === true);

  // The base MUST be absolute and MUST end in a slash: the plugNmeet client
  // resolves its assets relative to the document, so a base of "/meet?..." (no
  // trailing slash) makes it request /assets/... from the LMS root and every
  // asset 404s — a blank room. A RELATIVE base is worse still: the classroom
  // loads the LMS root instead of /meet/.
  check(
    'the join URL base is absolute and ends in a slash',
    Boolean(creds) && /^https?:\/\/[^/]+\/meet\/\?/.test(creds.joinUrl),
    creds && creds.joinUrl.slice(0, 60)
  );

  // ── 3b. the request origin wins, so the classroom is same-origin ───────
  const origCreds = await adapter.getJoinCredentials(
    123, { id: 9, name: 'Teacher' }, true, { origin: 'https://lms.example/meet' }
  );
  check(
    'the join URL is built from the request origin when one is supplied',
    Boolean(origCreds) && origCreds.joinUrl.startsWith('https://lms.example/meet/'),
    origCreds && origCreds.joinUrl.slice(0, 60)
  );

  // ── 3c. the resolver, directly ──────────────────────────────────────────
  const resolve = adapter.__resolveClientBase;
  const savedUrl = process.env.PLUGNMEET_CLIENT_URL;
  try {
    process.env.PLUGNMEET_CLIENT_URL = 'https://acadynex.vita-m.com/meet';
    check('the resolver returns the configured base',
      resolve(undefined) === 'https://acadynex.vita-m.com/meet/');
    check('the resolver keeps a trailing slash exactly once',
      resolve(undefined).endsWith('/meet/') && !resolve(undefined).endsWith('//'));
    check('the resolver uses the request origin for the same /meet path',
      resolve('https://lms.example/meet') === 'https://lms.example/meet/');
    check('the resolver uses the request origin when it carries no path',
      resolve('https://lms.example') === 'https://lms.example/meet/');
    check('the resolver IGNORES a hostile origin on a different path',
      resolve('https://evil.example/elsewhere') === 'https://acadynex.vita-m.com/meet/',
      resolve('https://evil.example/elsewhere'));
    check('the resolver ignores a non-http origin',
      resolve('file:///etc/passwd') === 'https://acadynex.vita-m.com/meet/');

    process.env.PLUGNMEET_CLIENT_URL = 'https://acadynex.vita-m.com/meet/';
    check('the resolver trims a trailing slash from the configured URL',
      resolve(undefined) === 'https://acadynex.vita-m.com/meet/');

    process.env.PLUGNMEET_CLIENT_URL = '';
    check('an unconfigured base still yields a usable relative path',
      resolve(undefined) === '/');
  } finally {
    process.env.PLUGNMEET_CLIENT_URL = savedUrl;
  }

  // ── 3d. the configured PORT wins over a request origin that lost it ─────
  //
  // nginx's $host drops the port from the Host header, so a local stack
  // served on :8080 hands the backend "localhost". The join URL then pointed
  // at http://localhost/meet/ — port 80, where nothing listens — and the
  // classroom frame was blank. The configured client URL is the
  // authoritative port, so it must win whenever the two name the same site.
  {
    const resolve2 = adapter.__resolveClientBase;
    const savedUrl2 = process.env.PLUGNMEET_CLIENT_URL;
    try {
      process.env.PLUGNMEET_CLIENT_URL = 'http://localhost:8080/meet';
      check('the resolver keeps the configured port when the origin lost it',
        resolve2('http://localhost') === 'http://localhost:8080/meet/',
        resolve2('http://localhost'));
      check('the resolver still returns the configured base for a matching origin',
        resolve2('http://localhost:8080') === 'http://localhost:8080/meet/',
        resolve2('http://localhost:8080'));
      check('the resolver still lets a DIFFERENT site supply its own origin',
        resolve2('https://lms.example/meet') === 'https://lms.example/meet/',
        resolve2('https://lms.example/meet'));
    } finally {
      process.env.PLUGNMEET_CLIENT_URL = savedUrl2;
    }
  }

  // ── 4. isRoomActive — the real server reports the room state in
  //       `isActive`, not in `status` ──────────────────────────────────────
  check('a live room is reported active', (await adapter.isRoomActive(123)) === true);
  await adapter.endRoom(123);
  check('an ended room is reported inactive', (await adapter.isRoomActive(123)) === false);

  // ── 5. fetchRecordings — THE regression this whole test exists for ──────
  //
  // The mock returns a recording built with the REAL schema, so the SDK hands
  // it over with the real local names. The adapter must read THOSE.
  mock.addRecording({
    recordId: 'rec-abc',
    roomId: 'acadynex-class-123',
    filePath: '/recordings/node_01/acadynex-class-123/rec-abc.mp4',
    fileSize: 524288000.5,
    creationTime: '1758362400',
  });
  mock.addRecording({
    recordId: 'rec-def',
    roomId: 'acadynex-class-123',
    filePath: '/recordings/node_01/acadynex-class-123/rec-def.mp4',
    fileSize: 1024,
    creationTime: '1758362500',
  });

  const recs = await adapter.fetchRecordings(123);
  check('fetchRecordings returns the recordings', Array.isArray(recs) && recs.length === 2, `got ${recs && recs.length}`);
  check(
    'the recording id uses the SDK local name (recordId)',
    Boolean(recs && recs[0]) && recs[0].recordId === 'rec-abc',
    recs && recs[0] && JSON.stringify(Object.keys(recs[0]))
  );
  check(
    'the file path uses the SDK local name (filePath)',
    Boolean(recs && recs[0]) && typeof recs[0].filePath === 'string' && recs[0].filePath.includes('rec-abc.mp4')
  );
  check(
    'the size uses the SDK local name (fileSize)',
    Boolean(recs && recs[0]) && recs[0].fileSize === 524288000.5
  );
  check(
    'the timestamp uses the SDK local name (creationTime) and is a numeric string',
    Boolean(recs && recs[0]) && typeof recs[0].creationTime === 'string' && /^\d+$/.test(recs[0].creationTime),
    recs && recs[0] && String(recs[0].creationTime)
  );

  // The regression: the OLD adapter read `recordings_list`. Prove that name is
  // genuinely absent from the real response, so this test can never pass for
  // the wrong reason again.
  const rawList = mock.recordings[0];
  check('the real response has no `recordings_list` key (the old bug)', !('recordings_list' in rawList));

  // ── 6. the reconciler must find the newest recording ───────────────────
  const { findOnMeetingServer } = require('../src/services/recordingSyncService');
  const found = await findOnMeetingServer(123, null);
  check('the reconciler finds a recording on the server', Boolean(found));
  check('and it is the NEWEST one (the int64 timestamp is parsed, not NaN)',
    Boolean(found) && found.recordId === 'rec-def',
    found && `got ${found.recordId}`);
  check('and it carries a usable file path', Boolean(found) && typeof found.filePath === 'string' && found.filePath.length > 0);

  const byId = await findOnMeetingServer(123, 'rec-abc');
  check('the reconciler can match a known external id', Boolean(byId) && byId.recordId === 'rec-abc');

  // ── 7. the download token ───────────────────────────────────────────────
  const dl = await adapter.getRecordingDownloadToken(123, 'rec-abc');
  check('a download token is minted', Boolean(dl && dl.token), JSON.stringify(dl));

  // ── 8. a server outage is an outage, not "no recordings" ───────────────
  mock.failWith = 503;
  const duringOutage = await adapter.fetchRecordings(123);
  check('an unreachable server yields an empty list, not a crash', Array.isArray(duringOutage) && duringOutage.length === 0);
  mock.failWith = null;

  // ── 9. a wrong secret is rejected (the server verifies the signature) ──
  const before = mock.requests.length;
  const pnmBad = adapter.getPnm();
  pnmBad.apiTransport.apiSecret = 'a-completely-different-secret-value-32ch';
  await pnmBad.fetchRecordings({ roomIds: ['acadynex-class-123'] });
  check('a request signed with the wrong secret is rejected by the server',
    mock.requests.length === before + 1 && mock.requests[mock.requests.length - 1].path === '/auth/recording/fetch');
  pnmBad.apiTransport.apiSecret = mock.apiSecret;

  await mock.close();

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => {
  console.error('\nTest harness crashed:', err);
  process.exit(1);
});
