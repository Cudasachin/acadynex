/**
 * upload-scan.test.cjs — R-25 / F-43.
 *
 * Every other upload path in the LMS runs `upload.scan` (magic-byte validation)
 * after multer: assignments, study materials, languages, branding, H5P packages,
 * bulk import. The doubts attachment route used `upload.chat.single()` alone,
 * so a file whose bytes did not match its extension could be stored and later
 * served from the public /uploads namespace. Serving-side MIME forcing and
 * nosniff mitigate it, but the scan is the defence in depth the rest of the
 * app already has.
 *
 * This is a ROUTE-WIRING test. The doubts route calls multer INSIDE an inline
 * handler (`upload.chat.single('file')(req, res, cb)`), so stack inspection is
 * not enough: the chain is driven with a fake request/response and the upload
 * module is replaced from the module cache with call-recording middleware.
 * Nothing touches the filesystem or the database.
 *
 * Run: node tests/upload-scan.test.cjs
 */

'use strict';

const path = require('path');

const backendRoot = path.resolve(__dirname, '..');
const srcRoot = path.join(backendRoot, 'src');
const uploadPath = path.join(srcRoot, 'middleware', 'upload.js');
const doubtControllerPath = path.join(srcRoot, 'controllers', 'doubtController.js');
const authPath = path.join(srcRoot, 'middleware', 'auth.js');
const securityPath = path.join(srcRoot, 'middleware', 'security.js');

let events = [];

function fakeMulter(field) {
  return (req, res, next) => {
    events.push(`multer:${field}`);
    req.file = { filename: 'stored.png', originalname: 'photo.png', path: '/tmp/photo.png' };
    next();
  };
}
function fakeScan(req, res, next) {
  events.push('scan');
  next();
}
function noopAuth(req, res, next) { events.push('auth'); next(); }
function gate(req, res, next) { events.push('gate'); next(); }

require.cache[uploadPath] = {
  id: uploadPath,
  filename: uploadPath,
  loaded: true,
  exports: {
    chat: { single: fakeMulter },
    scan: fakeScan,
    single: fakeMulter,
    h5p: { single: fakeMulter },
    spreadsheet: { single: fakeMulter },
  },
};
const noop = (req, res) => res.json({ ok: true });
require.cache[doubtControllerPath] = {
  id: doubtControllerPath,
  filename: doubtControllerPath,
  loaded: true,
  exports: new Proxy({}, { get: () => noop }),
};
require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: { auth: noopAuth, authorize: () => gate, requireManagerPermission: () => gate },
};
require.cache[securityPath] = {
  id: securityPath,
  filename: securityPath,
  loaded: true,
  exports: { chatLimiter: gate, pollReactionLimiter: gate },
};

const router = require('../src/routes/doubts');

let passed = 0;
let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

const layer = router.stack.find(
  (l) => l.route && l.route.path === '/upload' && l.route.methods.post
);
const handlers = layer ? layer.route.stack.map((l) => l.handle) : [];

check('the doubts attachment route still exists', handlers.length > 0, `handlers=${handlers.length}`);
check('it still requires authentication', handlers.includes(noopAuth));

// Drive the registered chain exactly as Express would: each handler is called
// with (req, res, next) and the last one answers the response.
const req = { body: {}, params: {}, file: null };
const res = {
  statusCode: 200,
  payload: null,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.payload = body; events.push('response'); return this; },
};
function runChain(index) {
  if (index >= handlers.length) return;
  if (index === handlers.length - 1) return handlers[index](req, res);
  handlers[index](req, res, () => runChain(index + 1));
}
events = [];
runChain(0);

check('upload runs multer on the `file` field', events.includes('multer:file'), events.join(' -> '));
check('upload runs the magic-byte scan middleware', events.includes('scan'), events.join(' -> '));
check('the scan runs after multer and before the response',
  events.indexOf('scan') > events.indexOf('multer:file') && events.indexOf('scan') < events.indexOf('response'),
  events.join(' -> '));
check('the response still returns the stored file url',
  res.statusCode === 200 && res.payload && res.payload.file_url === '/uploads/stored.png',
  `${res.statusCode} ${JSON.stringify(res.payload)}`);

console.log(`\n${failed ? 'FAILED' : 'PASSED'}: ${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
