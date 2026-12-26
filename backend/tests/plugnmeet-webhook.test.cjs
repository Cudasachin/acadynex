/**
 * plugnmeet-webhook.test.cjs — End-to-end test of the plugNmeet webhook route
 * with a mocked database.
 *
 * Verifies:
 *   - raw body is captured before express.json() (exact bytes signed)
 *   - LiveKit-style JWT signature verification (issuer + sha256 claim)
 *   - event routing for room_finished / participant_joined / recording events
 *   - tampered bodies are rejected with 401
 *
 * Run: node tests/plugnmeet-webhook.test.cjs
 */

'use strict';

const path = require('path');
const Module = require('module');

// ── Mock the database pool + classUnitController BEFORE requiring the controller ──
const dbCalls = [];
const fakePool = {
  query: async (sql, params) => {
    dbCalls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
    const fixedRow = classContextRow(sql, params);
    if (fixedRow) return fixedRow;
    // Default: no rows
    return { rows: [] };
  },
  connect: async () => ({ query: fakePool.query, release: () => {} }),
};

const fakeClassUnit = {
  processClassCompletion: async () => ({ ok: true }),
};

const req = require;
const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');
const cucPath = path.join(backendRoot, 'src', 'controllers', 'classUnitController.js');

// Pre-seed module cache with mocks so `require` in the controller resolves them
const cachePath = req.resolve(dbPath);
require.cache[cachePath] = { id: cachePath, filename: cachePath, loaded: true, exports: fakePool };
const cucCachePath = req.resolve(cucPath);
require.cache[cucCachePath] = { id: cucCachePath, filename: cucCachePath, loaded: true, exports: fakeClassUnit };

const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

// Use the same secret defaults as the controller
process.env.PLUGNMEET_API_KEY = 'ACADYNEX_PLUGNMEET_KEY';
process.env.PLUGNMEET_API_SECRET = 'acadynex_test_private_secret_32_chars_ok'; // non-placeholder: controller fails closed on CHANGE_ME

const webhookRoutes = require('../src/routes/webhooks');

function signBody(bodyStr) {
  const sha = crypto.createHash('sha256').update(bodyStr).digest('base64');
  return jwt.sign({ sha256: sha }, process.env.PLUGNMEET_API_SECRET, {
    algorithm: 'HS256',
    issuer: process.env.PLUGNMEET_API_KEY,
    expiresIn: '5m',
    jwtid: crypto.randomUUID(),
    notBefore: 0,
  });
}

function buildApp() {
  const app = express();
  // Replicate server.js middleware ordering:
  // 1. raw body capture for /api/webhooks BEFORE express.json()
  app.use('/api/webhooks', (req, res, next) => {
    if (req.method !== 'POST') return next();
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { req.rawBody = Buffer.concat(chunks).toString('utf8'); next(); });
    req.on('error', next);
  });
  app.use(express.json());
  app.use('/api/webhooks', webhookRoutes);
  return app;
}

let passed = 0;
let failed = 0;
let lastRes = null;
// The class-context lookup (F6): every event resolves its owning class row.
// Handlers answer it with an existing, resolvable class so the event proceeds
// past the resolvable guard; the unknown-class case has its own test below.
function classContextRow(sql, params) {
  if (String(sql).includes('LEFT JOIN batches')) {
    return { rows: [{ id: params[0], tenant_id: 1, batch_id: 1, status: 'live', batch_tenant_id: 1 }] };
  }
  return null;
}

function check(name, cond) {
  if (cond) { passed++; console.log(`  ✓ ${name}`); }
  else {
    failed++;
    console.log(`  ✗ FAIL: ${name}${lastRes && lastRes.status === 0 ? ` (transport: ${lastRes.error})` : ''}`);
  }
}

async function send(app, bodyObj, token) {
  const bodyStr = JSON.stringify(bodyObj);
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1');
    // Node 24: server.address() is null inside the listen() callback but is
    // populated in the 'listening' event, so read the port there.
    server.on('listening', () => {
      const addr = server.address();
      if (!addr) { resolve({ status: 0, error: 'listen failed (no address)' }); return; }
      const port = addr.port;
      const http = require('http');
      const payload = Buffer.from(bodyStr);
      const headers = {
        'Content-Type': 'application/json',
        'Content-Length': payload.length,
      };
      if (token) headers['Authorization'] = token;
      const r = http.request({
        host: '127.0.0.1', port, path: '/api/webhooks/plugnmeet', method: 'POST',
        headers,
      }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => { server.close(); resolve({ status: res.statusCode, body: data }); });
      });
      r.on('error', (e) => { server.close(); resolve({ status: 0, error: e.message }); });
      r.setTimeout(5000, () => { server.close(); resolve({ status: 0, error: 'request timeout' }); });
      r.write(payload);
      r.end();
    });
    server.on('error', (e) => { resolve({ status: 0, error: 'server error: ' + e.message }); });
  });
}

(async () => {
  console.log('\n=== plugNmeet webhook route tests ===\n');

  // 1. Valid room_finished event with a signed token
  {
    const app = buildApp();
    dbCalls.length = 0;
    const body = {
      event: 'room_finished',
      room: { room_id: 'acadynex-class-42', metadata: JSON.stringify({ extraData: { acadynex_class_id: '42' } }) },
    };
    const token = signBody(JSON.stringify(body));
    // Pre-seed the class lookup so status is 'live'
    dbCalls.push(() => {});
    fakePool.query = async (sql, params) => {
      dbCalls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
    const fixedRow = classContextRow(sql, params);
    if (fixedRow) return fixedRow;
      if (String(sql).includes('SELECT status FROM live_classes')) return { rows: [{ status: 'live' }] };
      return { rows: [] };
    };
    const res = await send(app, body, token);
    check('valid signed room_finished → 200', res.status === 200);
  }

  // 2. Tampered body with a valid-looking token → 401
  {
    const app = buildApp();
    dbCalls.length = 0;
    const body = { event: 'room_started', room: { room_id: 'acadynex-class-42' } };
    const tampered = { ...body, event: 'room_finished' }; // signature no longer matches
    const token = signBody(JSON.stringify(body));
    const res = await send(app, tampered, token);
    check('tampered body → 401', res.status === 401);
  }

  // 3. Missing token → 401
  {
    const app = buildApp();
    const body = { event: 'room_started', room: { room_id: 'acadynex-class-42' } };
    const res = await send(app, body, undefined);
    check('missing token → 401', res.status === 401);
  }

  // 4. Garbage token → 401
  {
    const app = buildApp();
    const body = { event: 'room_started', room: { room_id: 'acadynex-class-42' } };
    const res = await send(app, body, 'not.a.jwt');
    check('garbage token → 401', res.status === 401);
  }

  // 4b. room_created (plugNmeet v2.4.0 native event) → 200
  {
    const app = buildApp();
    dbCalls.length = 0;
    fakePool.query = async (sql, params) => {
      dbCalls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
    const fixedRow = classContextRow(sql, params);
    if (fixedRow) return fixedRow;
      return { rows: [] };
    };
    const body = {
      event: 'room_created',
      room: { room_id: 'acadynex-class-42', metadata: JSON.stringify({ extraData: { acadynex_class_id: '42' } }) },
    };
    const res = await send(app, body, signBody(JSON.stringify(body)));
    check('room_created → 200', res.status === 200);
  }

  // 4c. session_ended (plugNmeet v2.4.0 native teardown event) → 200 + completion
  {
    const app = buildApp();
    dbCalls.length = 0;
    fakePool.query = async (sql, params) => {
      dbCalls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
    const fixedRow = classContextRow(sql, params);
    if (fixedRow) return fixedRow;
      if (String(sql).includes('SELECT status FROM live_classes')) return { rows: [{ status: 'live' }] };
      return { rows: [] };
    };
    const body = {
      event: 'session_ended',
      room: { room_id: 'acadynex-class-42', metadata: JSON.stringify({ extraData: { acadynex_class_id: '42' } }) },
    };
    const res = await send(app, body, signBody(JSON.stringify(body)));
    check('session_ended → 200', res.status === 200);
  }

  // 5. Valid participant_joined event records attendance + teacher presence
  {
    const app = buildApp();
    dbCalls.length = 0;
    fakePool.query = async (sql, params) => {
      dbCalls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
    const fixedRow = classContextRow(sql, params);
    if (fixedRow) return fixedRow;
      return { rows: [] };
    };
    const body = {
      event: 'participant_joined',
      room: { room_id: 'acadynex-class-42', metadata: JSON.stringify({ extraData: { acadynex_class_id: '42' } }) },
      participant: { user_id: 'acadynex-user-7', is_admin: true },
    };
    const token = signBody(JSON.stringify(body));
    const res = await send(app, body, token);
    const joined = dbCalls.find((c) => c.sql.includes('INSERT INTO class_participants'));
    const teacher = dbCalls.find((c) => c.sql.includes('teacher_last_seen_at'));
    check('participant_joined → 200', res.status === 200);
    check('attendance recorded for user 7', !!(joined && joined.params && String(joined.params[1]) === '7'));
    check('teacher presence updated', !!teacher);
  }

  // 5b. Legacy pre-rename spellings resolve identically (room id, extraData, user id)
  {
    const app = buildApp();
    dbCalls.length = 0;
    fakePool.query = async (sql, params) => {
      dbCalls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
    const fixedRow = classContextRow(sql, params);
    if (fixedRow) return fixedRow;
      return { rows: [] };
    };
    const body = {
      event: 'participant_joined',
      room: { room_id: 'edusuite-class-42', metadata: JSON.stringify({ extraData: { edusuite_class_id: '42' } }) },
      participant: { user_id: 'edusuite-user-7', is_admin: false },
    };
    const token = signBody(JSON.stringify(body));
    const res = await send(app, body, token);
    const joined = dbCalls.find((c) => c.sql.includes('INSERT INTO class_participants'));
    check('legacy prefixes → 200', res.status === 200);
    check('legacy prefixes → attendance for user 7', !!(joined && joined.params && String(joined.params[1]) === '7'));
  }

  // 6. recording event with room_id only (no metadata) resolves class via external_room_id
  {
    const app = buildApp();
    dbCalls.length = 0;
    fakePool.query = async (sql, params) => {
      dbCalls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
    const fixedRow = classContextRow(sql, params);
    if (fixedRow) return fixedRow;
      if (String(sql).includes('external_room_id')) return { rows: [{ id: 42 }] };
      if (String(sql).includes('external_recording_id')) return { rows: [] };
      return { rows: [] };
    };
    const body = {
      event: 'recording_transcoding_finished',
      room: { room_id: 'acadynex-class-42' }, // no metadata — deterministic room id resolves
      recording_info: { record_id: 'rec_abc', file_path: '/recordings/node_01/rec_abc.mp4', file_size: 0.5 },
    };
    const token = signBody(JSON.stringify(body));
    const res = await send(app, body, token);
    const insert = dbCalls.find((c) => c.sql.includes('INSERT INTO class_recordings'));
    check('recording event → 200', res.status === 200);
    check(
      'recording row inserted with external id + completed',
      !!(insert && insert.params && insert.params[1] === 'rec_abc' && insert.sql.includes("'completed'"))
    );
    // plugNmeet reports MB (recorder: stat.Size()/1e6); the column is bytes.
    check('wire MB is stored as bytes (0.5 MB -> 500000)',
      !!(insert && insert.params && insert.params[4] === 500000),
      insert && JSON.stringify(insert.params));
  }

  // 7. an event for a class row that does not exist is acknowledged, not
  // written (F6): stamping it with the fallback tenant produced FK failures
  // and a plugNmeet retry storm.
  {
    const app = buildApp();
    dbCalls.length = 0;
    fakePool.query = async (sql, params) => {
      dbCalls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
      return { rows: [] }; // no class row at all
    };
    const body = {
      event: 'participant_joined',
      room: { room_id: 'acadynex-class-424242', metadata: JSON.stringify({ extraData: { acadynex_class_id: '424242' } }) }, // canonical metadata + room id resolve
      participant: { user_id: '7', name: 'Ghost' },
    };
    const token = signBody(JSON.stringify(body));
    const res = await send(app, body, token);
    const bodyJson = JSON.parse(res.body || '{}');
    check('unknown class → 200 acknowledged', res.status === 200);
    check('unknown class → ignored, not applied', String(bodyJson.msg || '').includes('Ignored'));
    const wrote = dbCalls.find((c) => /INSERT INTO (class_participants|attendance|class_recordings)/i.test(c.sql));
    check('unknown class → no writes issued', !wrote);
  }

  // 8. clock tolerance, Bearer prefix, missing raw body (F7)
  {
    const signAt = (bodyStr, expSec) => {
      const sha = crypto.createHash('sha256').update(bodyStr).digest('base64');
      return jwt.sign(
        { sha256: sha, exp: Math.floor(Date.now() / 1000) + expSec },
        process.env.PLUGNMEET_API_SECRET,
        { algorithm: 'HS256', issuer: process.env.PLUGNMEET_API_KEY, jwtid: crypto.randomUUID(), notBefore: 0 }
      );
    };
    const mkHandler = () => {
      fakePool.query = async (sql, params) => {
        dbCalls.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params });
        const fixed = classContextRow(sql, params);
        if (fixed) return fixed;
        if (String(sql).includes('SELECT status FROM live_classes')) return { rows: [{ status: 'live' }] };
        return { rows: [] };
      };
    };
    const body = {
      event: 'room_finished',
      room: { room_id: 'acadynex-class-42', metadata: JSON.stringify({ extraData: { acadynex_class_id: '42' } }) },
    };
    const bodyStr = JSON.stringify(body);

    dbCalls.length = 0; mkHandler();
    let res = await send(buildApp(), body, signAt(bodyStr, -120));
    check('a token expired 2 min ago is accepted (clockTolerance 300)',
      res.status === 200 && !String(res.body).includes('Invalid signature'));

    res = await send(buildApp(), body, signAt(bodyStr, -600));
    check('a token expired 10 min ago is rejected', res.status === 401);

    dbCalls.length = 0; mkHandler();
    res = await send(buildApp(), body, `Bearer ${signAt(bodyStr, 300)}`);
    check('a Bearer-prefixed token is accepted',
      res.status === 200 && !String(res.body).includes('Invalid signature'));

    const bareApp = express();
    bareApp.use(express.json()); // no raw-body capture on purpose
    bareApp.use('/api/webhooks', webhookRoutes);
    res = await send(bareApp, body, signAt(bodyStr, 300));
    check('a missing raw body fails closed with 400', res.status === 400);
  }

  // 9. ordering guards on late/duplicate events (F11)
  {
    const handler = async (sql, params) => {
      dbCalls.push({ sql: String(sql).replace(/\ns+/g, ' ').trim(), params });
      const fixed = classContextRow(sql, params);
      if (fixed) return fixed;
      return { rows: [] };
    };
    const meta = JSON.stringify({ extraData: { acadynex_class_id: '42' } });

    // participant_left stamped with created_at
    dbCalls.length = 0; fakePool.query = handler;
    let body = {
      event: 'participant_left',
      created_at: 1780000000,
      room: { room_id: 'acadynex-class-42', metadata: meta },
      participant: { user_id: 'acadynex-user-7' },
    };
    let res = await send(buildApp(), body, signBody(JSON.stringify(body)));
    check('participant_left is accepted', res.status === 200);
    const leftUpd = dbCalls.find((c) => c.sql.includes('UPDATE class_participants'));
    check('left_at update is guarded by joined_at <= event time',
      !!leftUpd && leftUpd.sql.includes('joined_at <= to_timestamp($4)'));
    check('the created_at stamp is passed through',
      !!leftUpd && leftUpd.params[3] === 1780000000,
      leftUpd && JSON.stringify(leftUpd.params));
    const teachUpd = dbCalls.find((c) => c.sql.includes('UPDATE live_classes'));
    check('teacher presence nulling is guarded the same way',
      !!teachUpd && teachUpd.sql.includes('teacher_last_seen_at <= to_timestamp($3)'));

    // recording_failed must not downgrade a completed row
    dbCalls.length = 0; fakePool.query = handler;
    body = {
      event: 'recording_failed',
      room: { room_id: 'acadynex-class-42', metadata: meta },
      recording_info: { record_id: 'rec_x' },
    };
    res = await send(buildApp(), body, signBody(JSON.stringify(body)));
    check('recording_failed is accepted', res.status === 200);
    const failUpd = dbCalls.find((c) => c.sql.includes("SET status = 'failed'"));
    check('the failed update never downgrades a completed recording',
      !!failUpd && failUpd.sql.includes("status <> 'completed'"));
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})();
