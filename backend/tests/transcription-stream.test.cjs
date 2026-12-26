/**
 * transcription-stream.test.cjs — the file-backed upload used by transcription.
 *
 * Transcription used to fs.readFileSync the whole lecture audio into a Buffer
 * before putting it in the multipart form. It now uses fs.openAsBlob (file-backed,
 * lazy) so undici streams it. This pins that the mechanism still delivers the
 * complete file to the server — a truncated or empty upload would silently
 * produce an empty transcript.
 *
 * Run: node backend/tests/transcription-stream.test.cjs
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

let passed = 0; let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

(async () => {
  console.log('\n=== Transcription streaming upload ===\n');

  // A ~2 MB file with unique markers at both ends so a truncated upload is caught.
  const tmp = path.join(os.tmpdir(), `tx-stream-${Date.now()}.bin`);
  const head = Buffer.from('HEAD-MARKER-7f3a');
  const tail = Buffer.from('TAIL-MARKER-9c1e');
  const body = Buffer.alloc(2 * 1024 * 1024, 0x61);
  const fileBuf = Buffer.concat([head, body, tail]);
  fs.writeFileSync(tmp, fileBuf);

  // A local server that captures the raw multipart body.
  let received = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      received = Buffer.concat(chunks);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ text: 'ok', duration: 1 }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    // The exact upload shape used by aiProvider.transcribe.
    const fileBlob = await fs.openAsBlob(tmp);
    check('openAsBlob reports the real file size', fileBlob.size === fileBuf.length, `${fileBlob.size} vs ${fileBuf.length}`);
    const form = new FormData();
    form.append('model', 'whisper-1');
    form.append('file', fileBlob, path.basename(tmp));
    form.append('response_format', 'verbose_json');

    const res = await fetch(`http://127.0.0.1:${port}/v1/audio/transcriptions`, {
      method: 'POST', headers: { authorization: 'Bearer test' }, body: form,
    });
    const data = await res.json();
    check('the upload completes and the server responds', res.ok && data.text === 'ok');
    check('the server received the full file (head marker present)', received && received.includes(head));
    check('the server received the full file (tail marker present)', received && received.includes(tail));
    check('the multipart body is at least the file size', received && received.length >= fileBuf.length, `received=${received && received.length}`);
  } finally {
    server.close();
    try { fs.unlinkSync(tmp); } catch (e) { /* ignore */ }
  }

  console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => { console.error('transcription-stream test crashed:', err); process.exit(1); });