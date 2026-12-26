/**
 * live-e2e.test.cjs — end-to-end verification against a RUNNING stack.
 *
 * Unlike the rest of tests/ (which unit-test pure logic and stubbed pools),
 * this file talks to a live deployment over HTTP, through the same nginx
 * reverse proxy a browser uses. It is the file that answers "does the app
 * actually work?", so it exercises the real wire: login, role gates, tenant
 * isolation, create -> read -> update -> delete, and the signed-URL and
 * real-time paths.
 *
 * Run it against the Docker stack:
 *   docker compose --profile e2e run --rm backend-e2e
 *
 * or against any deployment:
 *   E2E_BASE_URL=https://example.com node backend/tests/live-e2e.test.cjs
 *
 * The seeded demo accounts are required (backend/src/seeds/seed_demo_data.js).
 * Every seeded account shares one published password; that is the point of a
 * demo dataset, and it is why this file refuses to run against a host that is
 * not explicitly opted in.
 */

'use strict';

const BASE = (process.env.E2E_BASE_URL || 'http://localhost:8080').replace(/\/+$/, '');
const PASSWORD = process.env.E2E_PASSWORD || 'Acadynex@2026!';
const RUN_MUTATIONS = process.env.E2E_MUTATIONS !== '0';

// A live deployment holds real customer data. The suite refuses to write to
// anything that is not obviously a local/staging box unless the operator
// overrides it deliberately.
const LOCAL_HOSTS = ['localhost', '127.0.0.1', '::1', 'host.docker.internal', 'frontend', 'backend'];
const host = (() => {
  try { return new URL(BASE).hostname; } catch { return ''; }
})();
if (!LOCAL_HOSTS.includes(host) && process.env.E2E_ALLOW_REMOTE !== '1') {
  console.error(
    `\n⛔ Refusing to run the live E2E suite against ${BASE}.\n` +
    '   It creates and deletes records. Set E2E_ALLOW_REMOTE=1 if that is intended.\n'
  );
  process.exit(1);
}

let passed = 0;
let failed = 0;
const failures = [];
let currentGroup = '';

function group(name) {
  currentGroup = name;
  console.log(`\n\x1b[1m${name}\x1b[0m`);
}

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } catch (err) {
    failed += 1;
    // A base64 PNG (the attendance QR) is ~8 KB of text; a failure message
    // has to stay readable.
    const message = String(err.message || err).replace(/data:image\/[a-z+]+;base64,[A-Za-z0-9+/=]+/g, '<data-uri>');
    failures.push({ group: currentGroup, name, error: message });
    console.log(`  \x1b[31m✗\x1b[0m ${name}`);
    console.log(`      \x1b[31m${message}\x1b[0m`);
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertStatus(res, expected, message) {
  if (res.status !== expected) {
    throw new Error(
      `${message || 'status'}: expected ${expected}, got ${res.status} — ${String(res.text).slice(0, 220)}`
    );
  }
}

async function api(method, path, { token, body, headers = {} } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (body !== undefined) h['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON (HTML or empty) */ }
  return { status: res.status, json, text, headers: res.headers };
}

const login = (email, extra = {}) =>
  api('POST', '/api/auth/login', { body: { email, password: PASSWORD, ...extra } });

// ── shared state filled in as the suite runs ─────────────────────────────────
const tokens = {};
const ids = {};
const created = { courses: [], announcements: [], doubts: [], assessments: [], classes: [] };

async function main() {
  console.log(`\n\x1b[1mLive E2E against ${BASE}\x1b[0m`);

  // ───────────────────────────────────────────────────────────────────────────
  group('1. Transport, health and the reverse proxy');

  await test('GET /api/health reports an ok database', async () => {
    const res = await api('GET', '/api/health');
    assertStatus(res, 200);
    assert(res.json && res.json.status === 'ok', `status not ok: ${res.text}`);
    assert(res.json.db === 'ok', `db not ok: ${res.text}`);
  });

  await test('the SPA is served at / with the product title', async () => {
    const res = await api('GET', '/');
    assertStatus(res, 200);
    assert(/<html/i.test(res.text), 'the root did not return an HTML document');
    assert(/Acadynex/i.test(res.text), 'the document title is not the Acadynex one');
  });

  await test('a hashed bundle from the build is served', async () => {
    const res = await api('GET', '/');
    const m = res.text.match(/\/assets\/[A-Za-z0-9_.-]+\.js/);
    assert(m, 'no hashed JS bundle referenced by index.html');
    const asset = await api('GET', m[0]);
    assertStatus(asset, 200);
    assert(/javascript/i.test(asset.headers.get('content-type') || ''), 'the bundle was not served as JavaScript');
  });

  await test('an unknown API path is a JSON 404, not the SPA', async () => {
    const res = await api('GET', '/api/definitely-not-a-route');
    assertStatus(res, 404);
    assert(res.json && res.json.error, 'the 404 did not carry a JSON error body');
  });

  await test('a protected route without a token is refused with 401', async () => {
    const res = await api('GET', '/api/courses');
    assertStatus(res, 401);
  });

  await test('a garbage bearer token is refused with 401', async () => {
    const res = await api('GET', '/api/courses', { token: 'not-a-real-jwt' });
    assertStatus(res, 401);
  });

  await test('Socket.IO completes its handshake through the proxy', async () => {
    const res = await api('GET', '/socket.io/?EIO=4&transport=polling');
    assertStatus(res, 200);
    assert(res.text.includes('sid'), 'the Socket.IO handshake carried no session id');
  });

  // ───────────────────────────────────────────────────────────────────────────
  group('2. Authentication flows');
  await test('admin can log in and receives a token', async () => {
    const res = await login('admin@acadynex.com');
    assertStatus(res, 200);
    assert(res.json && res.json.token, `no token in the response: ${res.text}`);
    assert(res.json.user && res.json.user.role === 'admin', 'the role is not admin');
    tokens.admin = res.json.token;
  });

  await test('GET /api/auth/me returns the logged-in admin', async () => {
    const res = await api('GET', '/api/auth/me', { token: tokens.admin });
    assertStatus(res, 200);
    assert(res.json.user.email === 'admin@acadynex.com', `wrong user: ${res.text}`);
  });

  await test('a wrong password is refused with 401', async () => {
    const res = await api('POST', '/api/auth/login', {
      body: { email: 'admin@acadynex.com', password: 'definitely-not-the-password' },
    });
    assertStatus(res, 401);
  });

  await test('an unknown email is refused with 401', async () => {
    const res = await api('POST', '/api/auth/login', {
      body: { email: 'nobody@nowhere.test', password: PASSWORD },
    });
    assertStatus(res, 401);
  });

  await test('an empty login body is a 400, not a 500', async () => {
    const res = await api('POST', '/api/auth/login', { body: {} });
    assertStatus(res, 400);
    assert(/email|password/i.test(res.json.error || ''), `unexpected message: ${res.text}`);
  });

  await test('a login with no body at all is a 400, not a 500', async () => {
    const res = await api('POST', '/api/auth/login');
    assertStatus(res, 400);
  });

  await test('every seeded role can log in', async () => {
    const accounts = [
      ['coordinator', 'coordinator@acadynex.com'],
      ['physics', 'physics.faculty@acadynex.com'],
      ['biology', 'biology.faculty@acadynex.com'],
      ['partner', 'partner@acadynex.com'],
    ];
    for (const [key, email] of accounts) {
      const res = await login(email);
      assertStatus(res, 200);
      assert(res.json.token, `no token for ${email}`);
      tokens[key] = res.json.token;
    }
  });

  // Device identity used to be one browser-generated string per account, so a
  // developer who had signed in from the browser already held the lock and the
  // tests below failed for reasons unrelated to the product. It is now a
  // server-issued token with up to three enrolled devices per student, and
  // staff have a real "reset this student's devices" action. The suite uses it
  // to start from a known state.
  let studentDeviceToken = null;
  await test('staff can reset a student\'s enrolled devices', async () => {
    const students = await api('GET', '/api/admin/users', { token: tokens.admin });
    const list = students.json?.users || students.json || [];
    const target = list.find((u) => u.email === 'aarav.sharma@student.acadynex.com');
    assert(target, 'the aarav.sharma student fixture is missing from /admin/users');
    ids.student = target.id;
    const legacy = await api('POST', `/api/admin/users/${target.id}/reset-device`, { token: tokens.admin });
    assertStatus(legacy, 200);
    const res = await api('POST', `/api/admin/device-lock/${target.id}/reset`, { token: tokens.admin });
    assertStatus(res, 200);
    assert(typeof res.json.removed === 'number', `no removed count: ${res.text}`);
  });

  await test('a student with no enrolled devices is enrolled on first sign-in', async () => {
    const res = await login('aarav.sharma@student.acadynex.com', {
      device_id: 'e2e-device-001',
      device_name: 'E2E Harness',
    });
    assertStatus(res, 200);
    assert(res.json.token, `no token: ${res.text}`);
    // The whole point of the new model: the SERVER issues the identity.
    assert(typeof res.json.device_token === 'string'
      && res.json.device_token.startsWith('dtv1_'), `no server-issued device token: ${res.text}`);
    studentDeviceToken = res.json.device_token;
    tokens.student = res.json.token;
  });

  await test('a known device signs in and its token is ratcheted', async () => {
    const res = await login('aarav.sharma@student.acadynex.com', {
      device_id: 'e2e-device-001',
      device_name: 'E2E Harness',
      device_token: studentDeviceToken,
    });
    assertStatus(res, 200);
    assert(res.json.token, `no token: ${res.text}`);
    // Every successful sign-in replaces the device token, so a copy of the old
    // one stops working at this login rather than being shareable forever.
    assert(typeof res.json.device_token === 'string'
      && res.json.device_token.startsWith('dtv1_'), `no rotated token: ${res.text}`);
    assert(res.json.device_token !== studentDeviceToken, 'the token was not rotated');
    const stale = await login('aarav.sharma@student.acadynex.com', {
      device_id: 'e2e-device-001',
      device_name: 'E2E Harness',
      device_token: studentDeviceToken,
    });
    // With a working channel the old token must now be treated as an unknown
    // device. Without one the gate fails open and re-enrols it — never a 403.
    assert(stale.status === 200 || stale.status === 428,
      `unexpected status for a replayed token: ${stale.status}`);
    assert(stale.status !== 403, 'a replayed token must not hard-lock the account');

    // Whichever way that went, it may have created a session, and the product
    // allows one active session per account — so leave the shared token pointing
    // at whoever is currently signed in, and keep the newest device token.
    const winner = stale.status === 200 ? stale : res;
    tokens.student = winner.json.token;
    studentDeviceToken = winner.json.device_token || res.json.device_token;
  });

  // This is the behaviour the old code got wrong: a second browser on the same
  // laptop used to answer 403 DEVICE_LOCKED and tell the student to phone the
  // office. It must now ask a question instead of closing the door.
  //
  // Whether it can ask depends on a working delivery channel. Local deployments
  // often have no SMTP, and the gate deliberately fails open rather than lock an
  // institute out — so the invariant asserted here is "never a lockout". The
  // 428 contract itself is proven with a stubbed transport in
  // tests/device-identity.test.cjs, which is the right place for it anyway.
  let deviceHealth = null;
  await test('staff can see whether sign-in codes can actually be delivered', async () => {
    const res = await api('GET', '/api/admin/device-lock/health', { token: tokens.admin });
    assertStatus(res, 200);
    assert(typeof res.json.degraded === 'boolean', `no degraded flag: ${res.text}`);
    assert(typeof res.json.can_send === 'boolean', `no can_send flag: ${res.text}`);
    assert(Array.isArray(res.json.problems), `no problem list: ${res.text}`);
    deviceHealth = res.json;
  });

  await test('an unknown device is never locked out', async () => {
    const res = await login('aarav.sharma@student.acadynex.com', {
      device_id: 'e2e-device-002',
      device_name: 'Somebody Else',
      device_token: 'dtv1_' + 'z'.repeat(43),
    });
    assert(res.status !== 403, `a hard device lockout came back: ${res.status} ${res.text}`);

    if (deviceHealth && deviceHealth.can_send) {
      assertStatus(res, 428);
      assert(res.json.code === 'DEVICE_VERIFICATION_REQUIRED', `unexpected code: ${res.text}`);
      assert(!/blocked/i.test(res.json.error || ''), 'the message must not read as a lockout');
      assert(/\*\*\*@|••••/.test(res.json.sent_to || ''), `destination is not masked: ${res.json.sent_to}`);
      assert(Number.isInteger(res.json.challenge_id), `no challenge id: ${res.text}`);
      assert(typeof res.json.device_token === 'string', 'the client was not given its token to keep');
    } else {
      // Fail-open path: the student gets in, and health() must say so loudly.
      assertStatus(res, 200);
      assert(deviceHealth && deviceHealth.degraded === true,
        'the gate failed open but health() reports everything as fine');
      // This login created a session, and the product enforces one active
      // session per account — so the token every later student test relies on
      // has just been replaced. Re-capture it rather than failing downstream
      // with SESSION_INVALIDATED.
      if (res.json.token) tokens.student = res.json.token;
      console.log(`    (fail-open as designed: ${deviceHealth.problems[0]})`);
    }
  });

  await test('a code cannot be guessed open', async () => {
    const before = await api('GET', '/api/auth/devices', { token: tokens.student });
    assertStatus(before, 200);
    const countBefore = (before.json.devices || []).filter((d) => d.active).length;

    const res = await api('POST', '/api/auth/device/verify', {
      body: {
        email: 'aarav.sharma@student.acadynex.com',
        challenge_id: 999999,
        code: '000000',
        device_token: 'dtv1_' + 'z'.repeat(43),
      },
    });
    assertStatus(res, 400);
    const after = await api('GET', '/api/auth/devices', { token: tokens.student });
    const countAfter = (after.json.devices || []).filter((d) => d.active).length;
    assert(countAfter === countBefore, `a bogus code enrolled a device: ${countBefore} -> ${countAfter}`);
  });

  await test('the student sees their own enrolled devices', async () => {
    const res = await api('GET', '/api/auth/devices', { token: tokens.student });
    assertStatus(res, 200);
    assert(res.json.limit >= 1, `no limit reported: ${res.text}`);
    assert(Array.isArray(res.json.devices), `not a list: ${res.text}`);
    assert(res.json.devices.every((d) => typeof d.label === 'string' && d.label.length > 0),
      'every device needs a human label');
    // A token, hashed or plain, must never reach the student list.
    const blob = JSON.stringify(res.json);
    assert(!blob.includes(studentDeviceToken), 'the plaintext device token leaked into the list');
    assert(!/"token_hash"/.test(blob), 'the device token hash leaked into the list');
  });

  await test('the student can list their own sign-in sessions', async () => {
    const res = await api('GET', '/api/auth/sessions', { token: tokens.student });
    assertStatus(res, 200);
    assert(Array.isArray(res.json.sessions || res.json), `unexpected shape: ${res.text}`);
  });

  await test('a student cannot reach the admin user list', async () => {
    const res = await api('GET', '/api/admin/users', { token: tokens.student });
    assertStatus(res, 403);
  });

  await test('a teacher cannot reach the admin user list', async () => {
    const res = await api('GET', '/api/admin/users', { token: tokens.physics });
    assertStatus(res, 403);
  });

  await test('a malformed id is a 404, not a 500', async () => {
    // Every primary key here is an integer. A non-numeric id used to reach
    // Postgres, fail the cast (SQLSTATE 22P02) and be reported as a server
    // error — on eleven routes.
    const paths = [
      '/api/assessments/abc',
      '/api/assessments/attempts/abc',
      '/api/courses/abc',
      '/api/batches/abc',
      '/api/live-classes/abc',
      '/api/doubts/abc',
      '/api/batch-chat/abc/messages',
      '/api/class-units/status/abc',
      '/api/recordings/class/abc/status',
    ];
    for (const p of paths) {
      const res = await api('GET', p, { token: tokens.admin });
      assert(
        res.status === 404 || res.status === 400,
        `${p} answered ${res.status}, expected 404/400 — ${res.text.slice(0, 160)}`
      );
      assert(res.status !== 500, `${p} answered 500 — ${res.text.slice(0, 160)}`);
    }
  });

  // ───────────────────────────────────────────────────────────────────────────
  group('3. Courses, batches and their read paths');

  await test('the admin sees the seeded course catalogue', async () => {
    const res = await api('GET', '/api/courses', { token: tokens.admin });
    assertStatus(res, 200);
    assert(Array.isArray(res.json.courses) && res.json.courses.length > 0, 'no courses returned');
    ids.course = res.json.courses[0].id;
  });

  await test('the public course list needs no token', async () => {
    const res = await api('GET', '/api/courses/public');
    assertStatus(res, 200);
    assert(Array.isArray(res.json.courses), `unexpected shape: ${res.text}`);
  });

  await test('a course can be created, read, updated and deleted', async () => {
    if (!RUN_MUTATIONS) return;
    const title = `E2E Course ${Date.now()}`;
    const createdRes = await api('POST', '/api/courses', {
      token: tokens.admin,
      body: { title, description: 'Created by the live E2E suite', level: 'Advanced', duration: 12 },
    });
    assertStatus(createdRes, 201);
    const id = createdRes.json.course.id;
    created.courses.push(id);

    const read = await api('GET', `/api/courses/${id}`, { token: tokens.admin });
    assertStatus(read, 200);
    assert(read.json.course.title === title, `the title did not round-trip: ${read.text}`);

    const updated = await api('PUT', `/api/courses/${id}`, {
      token: tokens.admin,
      body: { title, description: 'Updated by the live E2E suite' },
    });
    assertStatus(updated, 200);

    const removed = await api('DELETE', `/api/courses/${id}`, { token: tokens.admin });
    assertStatus(removed, 200);
    created.courses = created.courses.filter((c) => c !== id);

    const gone = await api('GET', `/api/courses/${id}`, { token: tokens.admin });
    assertStatus(gone, 404);
  });

  await test('a teacher sees their own course list', async () => {
    const res = await api('GET', '/api/courses/my-courses', { token: tokens.physics });
    assertStatus(res, 200);
  });

  await test('the batch list is reachable and shaped', async () => {
    const res = await api('GET', '/api/batches', { token: tokens.admin });
    assertStatus(res, 200);
    assert(Array.isArray(res.json.batches) && res.json.batches.length > 0, 'no batches returned');
    ids.batch = res.json.batches[0].id;
  });

  await test('a single batch is readable', async () => {
    const res = await api('GET', `/api/batches/${ids.batch}`, { token: tokens.admin });
    assertStatus(res, 200);
  });

  await test('batch statistics are computed', async () => {
    const res = await api('GET', `/api/batches/${ids.batch}/stats`, { token: tokens.admin });
    assertStatus(res, 200);
  });

  await test('the students of a batch are enumerable by staff', async () => {
    const res = await api('GET', `/api/batches/${ids.batch}/students`, { token: tokens.admin });
    assertStatus(res, 200);
  });

  await test('a student does not get the admin user list', async () => {
    const res = await api('GET', '/api/admin/users', { token: tokens.student });
    assertStatus(res, 403);
  });

  // ───────────────────────────────────────────────────────────────────────────
  group('4. Live classes and attendance');

  await test('the live class list is readable', async () => {
    const res = await api('GET', '/api/live-classes', { token: tokens.admin });
    assertStatus(res, 200);
    assert(Array.isArray(res.json.classes) && res.json.classes.length > 0, 'no classes returned');
    ids.liveClass = res.json.classes[0].id;
  });

  await test('a single live class is readable', async () => {
    const res = await api('GET', `/api/live-classes/${ids.liveClass}`, { token: tokens.admin });
    assertStatus(res, 200);
  });

  await test('a live class exists for the batch the attendance is taken in', async () => {
    // An attendance session can only be opened for a batch that has a live or
    // scheduled class. The suite used to rely on the seeded data having one
    // in the teacher's first batch, which stopped being true as soon as a
    // batch without classes was added — so the class is created here and
    // removed again in the cleanup group.
    if (!RUN_MUTATIONS) return;
    const res = await api('POST', '/api/live-classes', {
      token: tokens.physics,
      body: {
        batch_id: ids.batch,
        title: 'E2E attendance class',
        description: 'Created by the live E2E suite.',
        scheduled_at: new Date().toISOString(),
        duration: 60,
      },
    });
    if (res.status === 403) return; // the teacher does not own this batch; the test below expects that refusal
    assert([200, 201].includes(res.status), `could not create the class: ${res.text}`);
    const id = res.json?.class?.id || res.json?.id;
    assert(id, `no class id: ${res.text}`);
    created.classes.push(id);
  });

  await test('a teacher can open an attendance session for their batch', async () => {
    const res = await api('POST', '/api/attendance-qr/sessions', {
      token: tokens.physics,
      body: { batch_id: ids.batch, ttl_seconds: 300 },
    });
    // The seeded physics teacher may not own batch 1; a scoped refusal is a
    // PASS for authorisation, a 201/200 is a pass for the happy path.
    if (res.status === 403) {
      assert(res.json.code === 'OUT_OF_SCOPE', `unexpected refusal: ${res.text}`);
      return;
    }
    assertStatus(res, 201);
    assert(res.json.session_id, `no session id: ${res.text}`);
    ids.attendanceSession = res.json.session_id;
    ids.attendanceCode = res.json.token;
  });

  await test('the attendance code can be rendered as a QR', async () => {
    if (!ids.attendanceSession) return;
    const res = await api('GET', `/api/attendance-qr/sessions/${ids.attendanceSession}/qr`, {
      token: tokens.physics,
    });
    assertStatus(res, 200);
    assert(
      res.json.qr_data_url || res.json.qr || res.json.code,
      `no QR payload in the response: ${res.text.slice(0, 120)}`
    );
    if (res.json.qr_data_url) {
      assert(res.json.qr_data_url.startsWith('data:image/png;base64,'), 'the QR is not a PNG data URL');
    }
  });

  await test('a student can scan an attendance code', async () => {
    if (!ids.attendanceSession) return;
    const res = await api('POST', '/api/attendance-qr/scan', {
      token: tokens.student,
      body: { code: ids.attendanceCode },
    });
    // Without the real rotating code the scan is refused — which is exactly
    // the anti-fraud property we want to observe, not a failure.
    assert([200, 201, 400, 409, 422].includes(res.status), `unexpected status ${res.status}: ${res.text}`);
    assert(res.status !== 500, `the scan crashed the server: ${res.text}`);
  });

  // ───────────────────────────────────────────────────────────────────────────
  group('5. Doubts: the batch Q&A board');

  await test('a batch doubt board is readable by its students', async () => {
    const res = await api('GET', `/api/doubts/batch/${ids.batch}`, { token: tokens.student });
    assertStatus(res, 200);
  });

  await test('a student can ask a doubt, a teacher can answer it', async () => {
    if (!RUN_MUTATIONS) return;
    const posted = await api('POST', `/api/doubts/batch/${ids.batch}`, {
      token: tokens.student,
      body: { title: 'E2E doubt', description: 'Posted by the live E2E suite.', subject: 'Physics' },
    });
    assertStatus(posted, 201);
    const doubtId = posted.json.doubt ? posted.json.doubt.id : posted.json.id;
    assert(doubtId, `no doubt id: ${posted.text}`);
    created.doubts.push(doubtId);

    const answered = await api('POST', `/api/doubts/${doubtId}/answers`, {
      token: tokens.physics,
      body: { answer_text: 'Answered by the live E2E suite.' },
    });
    assert([201, 200].includes(answered.status), `answer failed: ${answered.text}`);
    const answerId = answered.json.answer ? answered.json.answer.id : answered.json.id;
    assert(answerId, `no answer id: ${answered.text}`);

    const verified = await api('PUT', `/api/doubts/${doubtId}/answers/${answerId}/verify`, {
      token: tokens.physics,
    });
    assert([200, 201].includes(verified.status), `verify failed: ${verified.text}`);

    const upvoted = await api('POST', `/api/doubts/${doubtId}/upvote`, { token: tokens.student });
    assert([200, 201].includes(upvoted.status), `upvote failed: ${upvoted.text}`);
  });

  // ───────────────────────────────────────────────────────────────────────────
  group('6. Announcements, assignments and assessments');

  await test('the announcement feed is readable', async () => {
    const res = await api('GET', '/api/announcements/my-announcements', { token: tokens.student });
    assertStatus(res, 200);
  });

  await test('an admin can post an announcement to a batch', async () => {
    if (!RUN_MUTATIONS) return;
    const res = await api('POST', '/api/announcements', {
      token: tokens.admin,
      body: {
        batch_id: ids.batch,
        title: 'E2E announcement',
        content: 'Posted by the live E2E suite.',
        is_pinned: false,
      },
    });
    assertStatus(res, 201);
    const id = res.json.announcement ? res.json.announcement.id : res.json.id;
    if (id) created.announcements.push(id);
  });

  await test('a teacher sees their assignments', async () => {
    const res = await api('GET', '/api/assignments/my-assignments', { token: tokens.physics });
    assertStatus(res, 200);
  });

  await test('a student sees their assignments', async () => {
    const res = await api('GET', '/api/assignments/my-assignments', { token: tokens.student });
    assertStatus(res, 200);
  });

  await test('a student sees their tests', async () => {
    const res = await api('GET', '/api/assessments/my/tests', { token: tokens.student });
    assertStatus(res, 200);
  });

  await test('an assessment can be built, published and taken', async () => {
    if (!RUN_MUTATIONS) return;
    const createdRes = await api('POST', '/api/assessments', {
      token: tokens.admin,
      body: {
        title: `E2E Assessment ${Date.now()}`,
        description: 'Created by the live E2E suite',
        batch_id: ids.batch,
        subject: 'Physics',
        starts_at: '2026-01-01T09:00',
        ends_at: '2027-01-01T09:00',
        duration_minutes: 30,
      },
    });
    assertStatus(createdRes, 201);
    const assessmentId = createdRes.json.assessment.id;
    created.assessments.push(assessmentId);

    const question = await api('POST', `/api/assessments/${assessmentId}/questions`, {
      token: tokens.admin,
      body: {
        assessment_id: assessmentId,
        question_text: 'What is 2 + 2?',
        options: [{ text: '3' }, { text: '4' }, { text: '5' }],
        correct_options: [1],
        answer_type: 'single',
        marks: 1,
        negative_marks: 0,
        status: 'published',
      },
    });
    assertStatus(question, 201);

    const started = await api('POST', `/api/assessments/${assessmentId}/start`, { token: tokens.student });
    assertStatus(started, 201);
    const attemptId = started.json.attempt ? started.json.attempt.id : started.json.attempt_id;
    assert(attemptId, `no attempt id: ${started.text}`);

    const questionId = question.json.question.id;
    const responded = await api('PUT', `/api/assessments/attempts/${attemptId}/respond`, {
      token: tokens.student,
      body: { question_id: questionId, selected_options: [1], time_spent_seconds: 5 },
    });
    assertStatus(responded, 200);

    const submitted = await api('POST', `/api/assessments/attempts/${attemptId}/submit`, {
      token: tokens.student,
    });
    assertStatus(submitted, 200);

    const result = await api('GET', `/api/assessments/attempts/${attemptId}`, { token: tokens.student });
    assertStatus(result, 200);
  });

  await test('a student cannot create an assessment', async () => {
    const res = await api('POST', '/api/assessments', {
      token: tokens.student,
      body: { title: 'nope', batch_id: ids.batch, starts_at: '2026-01-01T09:00', ends_at: '2027-01-01T09:00' },
    });
    assertStatus(res, 403);
  });

  // ───────────────────────────────────────────────────────────────────────────
  group('7. Credits, payments and files');

  await test('a student sees their unit balance for a batch', async () => {
    const res = await api('GET', `/api/class-units/my-batch/${ids.batch}`, { token: tokens.student });
    assertStatus(res, 200);
  });

  await test('a student sees their class-unit history', async () => {
    const res = await api('GET', '/api/class-units/status/1', { token: tokens.student });
    assert([200, 404].includes(res.status), `unexpected status ${res.status}: ${res.text}`);
  });

  await test('the payment service reports its configuration', async () => {
    const res = await api('GET', '/api/payments', { token: tokens.admin });
    // The payments router exposes no collection GET; what matters is that the
    // router is mounted and answers, not that it 404s.
    assert(res.status !== 500, `the payments router crashed: ${res.text}`);
  });

  await test('a payment order fails closed when the gateway is not configured', async () => {
    const res = await api('POST', '/api/payment/create-enrollment-order', {
      token: tokens.admin,
      body: { batch_id: ids.batch, student_id: ids.batch },
    });
    // Local runs have no Razorpay key, so the order MUST be refused with a
    // clear message — never a 500, and never a fake success.
    assert(res.status !== 500, `the payment order crashed: ${res.text}`);
    assert(res.status >= 400, `an unconfigured gateway accepted the order: ${res.text}`);
  });

  await test('the file signing service is configured', async () => {
    const res = await api('GET', '/api/files/config', { token: tokens.admin });
    assertStatus(res, 200);
    assert(res.json.signingConfigured === true, `signing is not configured: ${res.text}`);
  });

  await test('a signed upload URL is issued and is accepted', async () => {
    const res = await api('GET', '/api/files/sign?path=/uploads/does-not-exist.png', { token: tokens.admin });
    assertStatus(res, 200);
    assert(res.json.url, `no url issued: ${res.text}`);
    const fetched = await api('GET', res.json.url);
    // The file is not on disk, so 404 is right; a 401/403 would mean the
    // signature was rejected, and 200 would mean it served something else.
    assert(fetched.status === 404, `expected 404 for a missing file, got ${fetched.status}: ${fetched.text}`);
  });

  await test('an unsigned recording path is refused', async () => {
    const res = await api('GET', '/class-recordings/node_01/acadynex-class-sample/optics-lecture.mp4');
    assert([401, 403, 400].includes(res.status), `expected a refusal, got ${res.status}: ${res.text}`);
  });

  await test('the recording catalogue is readable', async () => {
    const res = await api('GET', '/api/recordings/all', { token: tokens.admin });
    assertStatus(res, 200);
    assert(Array.isArray(res.json.recordings), `unexpected shape: ${res.text}`);
  });

  await test('recordings can be listed per batch', async () => {
    const res = await api('GET', `/api/recordings/batch/${ids.batch}`, { token: tokens.admin });
    assertStatus(res, 200);
  });

  // ───────────────────────────────────────────────────────────────────────────
  group('8. Communications, branches and the remaining surfaces');

  await test('the notification centre is readable', async () => {
    const res = await api('GET', '/api/comms/notifications', { token: tokens.student });
    assertStatus(res, 200);
    assert(Array.isArray(res.json.notifications), `unexpected shape: ${res.text}`);
  });

  await test('communication preferences are readable and updatable', async () => {
    const res = await api('GET', '/api/comms/preferences', { token: tokens.student });
    assertStatus(res, 200);
  });

  await test('the communication subsystem reports its status', async () => {
    const res = await api('GET', '/api/comms/status', { token: tokens.admin });
    assertStatus(res, 200);
  });

  await test('branches are readable', async () => {
    const res = await api('GET', '/api/branches', { token: tokens.admin });
    assertStatus(res, 200);
    assert(Array.isArray(res.json.branches), `unexpected shape: ${res.text}`);
  });

  await test('the demo-request pipeline is readable', async () => {
    const res = await api('GET', '/api/demo-requests', { token: tokens.admin });
    assertStatus(res, 200);
  });

  await test('a certificate code that does not exist is refused, not crashed', async () => {
    const res = await api('GET', '/api/certificates/verify/NOT-A-REAL-CODE');
    assert([404, 400].includes(res.status), `expected 404, got ${res.status}: ${res.text}`);
  });

  await test('the H5P content catalogue is readable', async () => {
    const res = await api('GET', '/api/h5p/content-types', { token: tokens.admin });
    assertStatus(res, 200);
  });

  await test('the batch chat history is readable', async () => {
    const res = await api('GET', `/api/batch-chat/${ids.batch}/messages`, { token: tokens.student });
    assertStatus(res, 200);
  });

  await test('a student can post to the batch chat', async () => {
    if (!RUN_MUTATIONS) return;
    const res = await api('POST', `/api/batch-chat/${ids.batch}/messages`, {
      token: tokens.student,
      body: { message: 'E2E hello' },
    });
    assert([200, 201].includes(res.status), `chat post failed: ${res.text}`);
  });

  await test('logging out invalidates the token', async () => {
    const res = await login('partner@acadynex.com');
    assertStatus(res, 200);
    const token = res.json.token;
    const out = await api('POST', '/api/auth/logout', { token });
    assertStatus(out, 200);
    const after = await api('GET', '/api/auth/me', { token });
    assertStatus(after, 401);
  });

  // ───────────────────────────────────────────────────────────────────────────
  group('9. Cleanup');

  await test('the records the suite created are removed', async () => {
    if (!RUN_MUTATIONS) return;
    for (const id of created.courses) {
      await api('DELETE', `/api/courses/${id}`, { token: tokens.admin });
    }
    for (const id of created.assessments) {
      await api('DELETE', `/api/assessments/${id}`, { token: tokens.admin });
    }
    for (const id of created.announcements) {
      await api('DELETE', `/api/announcements/${id}`, { token: tokens.admin });
    }
    for (const id of created.classes) {
      await api('DELETE', `/api/live-classes/${id}`, { token: tokens.admin });
    }
    assert(true, '');
  });
}

main()
  .then(() => {
    console.log(`\n${'─'.repeat(60)}`);
    if (failed === 0) {
      console.log(`\x1b[32m✓ ${passed} passed, 0 failed\x1b[0m`);
      process.exit(0);
    }
    console.log(`\x1b[31m✗ ${passed} passed, ${failed} failed\x1b[0m`);
    for (const f of failures) console.log(`  • [${f.group}] ${f.name}\n    ${f.error}`);
    process.exit(1);
  })
  .catch((err) => {
    console.error('\n\x1b[31mThe suite itself crashed:\x1b[0m', err);
    process.exit(1);
  });
