/**
 * Raw-body capture for signed webhooks.
 *
 * Razorpay and plugNmeet sign the exact bytes they sent, so the body must be
 * read before express.json() consumes it. The captured buffer is also handed
 * to body-parser as already-read, and JSON webhook bodies are parsed here —
 * without that, a route reading `req.body` saw `undefined`, which is why the
 * Razorpay handler never dispatched an event even when the signature passed.
 *
 * The size cap is part of the contract: this middleware runs before the
 * global rate limiter and before express.json's limit, so an uncapped version
 * was a public memory-exhaustion path.
 */

'use strict';

const DEFAULT_LIMIT_BYTES = 2 * 1024 * 1024;

function isJsonContentType(value) {
  const type = String(value || '').toLowerCase();
  return type.includes('application/json') || type.includes('+json');
}

function rawBodyCapture({ limit = DEFAULT_LIMIT_BYTES } = {}) {
  const maxBytes = Math.max(64 * 1024, Number(limit) || DEFAULT_LIMIT_BYTES);

  return function captureRawBody(req, res, next) {
    if (req.method !== 'POST' && req.method !== 'PUT') return next();

    const chunks = [];
    let received = 0;
    let finished = false;

    function stop(status, error) {
      if (finished) return;
      finished = true;
      res.status(status).json({ error });
      // Drain the rest without buffering it so the socket does not stall.
      req.resume();
    }

    req.on('data', (chunk) => {
      if (finished) return;
      received += chunk.length;
      if (received > maxBytes) {
        stop(413, 'Webhook payload too large');
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (finished) return;
      finished = true;
      req.rawBody = Buffer.concat(chunks);

      if (isJsonContentType(req.headers['content-type'])) {
        if (req.rawBody.length === 0) {
          req.body = {};
        } else {
          try {
            req.body = JSON.parse(req.rawBody.toString('utf8'));
          } catch {
            return res.status(400).json({ error: 'Invalid JSON body' });
          }
        }
      }

      // body-parser skips a request marked as already read.
      req._body = true;
      next();
    });

    req.on('error', (err) => {
      if (finished) return;
      finished = true;
      next(err);
    });
  };
}

module.exports = { rawBodyCapture, DEFAULT_LIMIT_BYTES };
