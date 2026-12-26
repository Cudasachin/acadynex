/**
 * webhook-http.test.cjs — the real HTTP path for signed webhooks.
 *
 * The previous implementation stored `req.rawBody` as a STRING and never parsed
 * `req.body`. The Razorpay handler only used the raw body when it was a Buffer,
 * so every real delivery fell back to JSON.stringify({}) and failed signature
 * verification; plugNmeet worked, but no test had ever exercised the middleware
 * end to end. This suite boots the same middleware over a real socket.
 */

'use strict';

const crypto = require('crypto');
const http = require('http');
const express = require('express');
const { rawBodyCapture } = require('../src/middleware/rawBody');
const { verifyRazorpaySignature } = require('../src/utils/webhookSignature');

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function request(port, path, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1',
      port,
      path,
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': payload.length,
        ...headers,
      },
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(data); } catch { /* non-JSON response */ }
        resolve({ status: res.statusCode, body: data, json });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function buildApp({ limit } = {}) {
  const app = express();
  app.use(
    ['/api/webhooks', '/api/payment/webhook', '/api/payments/webhook'],
    rawBodyCapture(limit ? { limit } : undefined)
  );
  app.use(express.json({ limit: '5mb' }));

  const handler = (req, res) => {
    res.json({
      rawIsBuffer: Buffer.isBuffer(req.rawBody),
      rawLength: req.rawBody ? req.rawBody.length : 0,
      bodyEvent: req.body?.event || null,
      bodyId: req.body?.payload?.payment?.entity?.id || null,
      signatureOk: verifyRazorpaySignature(
        req.rawBody,
        req.headers['x-razorpay-signature'],
        process.env.RAZORPAY_WEBHOOK_SECRET
      ),
    });
  };
  app.post('/api/payment/webhook', handler);
  app.post('/api/payments/webhook', handler);
  app.post('/api/webhooks/plugnmeet', handler);
  app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
  return app;
}

async function run() {
  process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_test_123';
  const app = buildApp({ limit: 64 * 1024 });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const port = server.address().port;

  const payload = {
    event: 'payment.captured',
    payload: { payment: { entity: { id: 'pay_http_1' } } },
  };
  const raw = JSON.stringify(payload);
  const signature = crypto.createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(raw).digest('hex');

  console.log('\n=== signed-webhook HTTP tests ===\n');

  const signed = await request(port, '/api/payment/webhook', raw, {
    'x-razorpay-signature': signature,
  });
  check('canonical Razorpay path accepts a valid signature', signed.status === 200, `${signed.status} ${signed.body}`);
  check('rawBody is a Buffer', signed.json?.rawIsBuffer === true);
  check('req.body is parsed before the handler', signed.json?.bodyEvent === 'payment.captured');
  check('payment payload is available to the handler', signed.json?.bodyId === 'pay_http_1');
  check('signature validation succeeds on the real bytes', signed.json?.signatureOk === true);

  const alternate = await request(port, '/api/payments/webhook', raw, {
    'x-razorpay-signature': signature,
  });
  check('the second mounted payment path behaves identically', alternate.status === 200 && alternate.json?.signatureOk === true);

  const plugnmeet = await request(port, '/api/webhooks/plugnmeet', raw, {
    'x-razorpay-signature': signature,
  });
  check('plugnmeet webhook path shares the same raw-body contract', plugnmeet.json?.rawIsBuffer === true && plugnmeet.json?.bodyEvent === 'payment.captured');

  const tampered = await request(port, '/api/payment/webhook', raw.replace('pay_http_1', 'pay_http_2'), {
    'x-razorpay-signature': signature,
  });
  check('a tampered body is rejected', tampered.json?.signatureOk === false);

  const missing = await request(port, '/api/payment/webhook', raw);
  check('a missing signature is rejected', missing.json?.signatureOk === false);

  // The middleware clamps its limit to 64 KB so a configuration typo cannot
  // throttle real webhooks; send above that floor.
  const oversized = await request(port, '/api/payment/webhook', JSON.stringify({ x: 'a'.repeat(70 * 1024) }), {
    'x-razorpay-signature': signature,
  });
  check('oversized webhook bodies are refused with 413', oversized.status === 413, `${oversized.status} ${oversized.body}`);

  await new Promise((resolve) => server.close(resolve));
  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
}

run().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
