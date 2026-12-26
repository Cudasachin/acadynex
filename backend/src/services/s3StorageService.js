/**
 * s3StorageService.js — Direct Cloudflare R2 / Wasabi S3 Replay Streaming Service
 *
 * Implements S3 Signature Version 4 for zero external dependencies. Works out-of-the-box
 * with:
 *   - Cloudflare R2 ($0.015/GB storage, ZERO egress fees)
 *   - Wasabi Hot Cloud Storage ($0.0059/GB storage, ZERO egress fees)
 *   - AWS S3 & MinIO
 *
 * Allows redirecting student video replay requests directly to pre-signed S3 CDN URLs,
 * slashing server network bandwidth and CPU egress load to 0.0%!
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const pool = require('../config/database');

// S3 Configuration from environment
const S3_ENABLED          = process.env.S3_STORAGE_ENABLED === 'true';
const S3_ENDPOINT         = process.env.S3_ENDPOINT || ''; // e.g. "https://s3.wasabisys.com" or "https://<accountid>.r2.cloudflarestorage.com"
const S3_REGION           = process.env.S3_REGION || 'us-east-1';
const S3_BUCKET           = process.env.S3_BUCKET_NAME || process.env.S3_BUCKET || 'edusuite-recordings';
const S3_ACCESS_KEY_ID    = process.env.S3_ACCESS_KEY_ID || '';
const S3_SECRET_ACCESS_KEY= process.env.S3_SECRET_ACCESS_KEY || '';
const S3_PUBLIC_CDN_URL   = process.env.S3_PUBLIC_CDN_URL || ''; // Optional custom domain / Cloudflare CDN

function isConfigured() {
  return S3_ENABLED && !!S3_ENDPOINT && !!S3_ACCESS_KEY_ID && !!S3_SECRET_ACCESS_KEY;
}

// ── S3 Signature Version 4 Helpers ──────────────────────────────────────────

function hmac(key, string) {
  return crypto.createHmac('sha256', key).update(string).digest();
}

function hexHmac(key, string) {
  return crypto.createHmac('sha256', key).update(string).digest('hex');
}

function sha256(string) {
  return crypto.createHash('sha256').update(string).digest('hex');
}

function getSigningKey(secretKey, date, region, service) {
  const kDate = hmac('AWS4' + secretKey, date);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  return hmac(kService, 'aws4_request');
}

/**
 * Generate a pre-signed GET URL for direct client-side playback.
 * The student's browser streams directly from Cloudflare R2 / Wasabi CDN.
 * The primary LMS server consumes 0 MB of bandwidth and 0% CPU!
 */
function generatePresignedGetUrl(s3Key, expiresInSeconds = 7200) {
  if (!isConfigured()) return null;

  // If a public CDN (e.g. Cloudflare Worker / CDN) is configured without signing
  if (S3_PUBLIC_CDN_URL) {
    return `${S3_PUBLIC_CDN_URL.replace(/\/+$/, '')}/${encodeURIComponent(s3Key).replace(/%2F/g, '/')}`;
  }

  const cleanEndpoint = S3_ENDPOINT.replace(/\/+$/, '');
  const urlObj = new URL(cleanEndpoint);
  const host = `${S3_BUCKET}.${urlObj.host}`;
  const now = new Date();
  
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // YYYYMMDDTHHMMSSZ
  const dateStamp = amzDate.slice(0, 8); // YYYYMMDD
  const credentialScope = `${dateStamp}/${S3_REGION}/s3/aws4_request`;

  const canonicalUri = '/' + s3Key.split('/').map(encodeURIComponent).join('/');
  
  const queryParams = [
    ['X-Amz-Algorithm', 'AWS4-HMAC-SHA256'],
    ['X-Amz-Credential', `${S3_ACCESS_KEY_ID}/${credentialScope}`],
    ['X-Amz-Date', amzDate],
    ['X-Amz-Expires', String(expiresInSeconds)],
    ['X-Amz-SignedHeaders', 'host']
  ];

  queryParams.sort((a, b) => a[0].localeCompare(b[0]));
  const canonicalQuery = queryParams
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join('&');

  const canonicalHeaders = `host:${host}\n`;
  const signedHeaders = 'host';
  const payloadHash = 'UNSIGNED-PAYLOAD';

  const canonicalRequest = [
    'GET',
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256(canonicalRequest)
  ].join('\n');

  const signingKey = getSigningKey(S3_SECRET_ACCESS_KEY, dateStamp, S3_REGION, 's3');
  const signature = hexHmac(signingKey, stringToSign);

  return `${urlObj.protocol}//${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/**
 * Upload a local recorded MP4 to S3/R2 storage.
 */
async function uploadFileToS3(localPath, s3Key, contentType = 'video/mp4') {
  if (!isConfigured()) {
    throw new Error('S3 Storage is not configured in environment variables');
  }

  if (!fs.existsSync(localPath)) {
    throw new Error(`Local file not found: ${localPath}`);
  }

  const { size } = fs.statSync(localPath);
  const fileHash = await sha256OfFile(localPath);
  
  const cleanEndpoint = S3_ENDPOINT.replace(/\/+$/, '');
  const urlObj = new URL(cleanEndpoint);
  const host = `${S3_BUCKET}.${urlObj.host}`;
  const canonicalUri = '/' + s3Key.split('/').map(encodeURIComponent).join('/');

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const credentialScope = `${dateStamp}/${S3_REGION}/s3/aws4_request`;

  // content-length is signed because the body is streamed: without it S3 sees a
  // chunked PUT, which SigV4 does not accept for a plain object upload.
  const canonicalHeaders =
    `content-length:${size}\n` +
    `content-type:${contentType}\n` +
    `host:${host}\n` +
    `x-amz-content-sha256:${fileHash}\n` +
    `x-amz-date:${amzDate}\n`;

  const signedHeaders = 'content-length;content-type;host;x-amz-content-sha256;x-amz-date';

  const canonicalRequest = [
    'PUT',
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    fileHash
  ].join('\n');

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256(canonicalRequest)
  ].join('\n');

  const signingKey = getSigningKey(S3_SECRET_ACCESS_KEY, dateStamp, S3_REGION, 's3');
  const signature = hexHmac(signingKey, stringToSign);
  const authorization = `AWS4-HMAC-SHA256 Credential=${S3_ACCESS_KEY_ID}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const uploadUrl = `${urlObj.protocol}//${host}${canonicalUri}`;

  const status = await putStream(uploadUrl, host, urlObj.protocol, {
    'Content-Length': String(size),
    'Content-Type': contentType,
    'X-Amz-Content-Sha256': fileHash,
    'X-Amz-Date': amzDate,
    'Authorization': authorization,
  }, localPath);

  if (status < 200 || status > 299) {
    throw new Error(`S3 upload failed HTTP ${status}`);
  }

  return { bucket: S3_BUCKET, key: s3Key, size };
}

/**
 * PUT a file without ever holding it in memory.
 *
 * This runs in the same single Node process that is hosting live classes, so a
 * `readFileSync` of a 900 MB MP4 was a heap spike on the box that can least
 * afford one — and the nightly archival queue made that every night.
 * http/https rather than fetch because a piped stream needs an explicit
 * Content-Length, which fetch would send chunked and SigV4 would reject.
 */
function putStream(url, host, protocol, headers, filePath) {
  const lib = protocol === 'http:' ? require('http') : require('https');
  const target = new URL(url);

  return new Promise((resolve, reject) => {
    const req = lib.request({
      method: 'PUT',
      hostname: target.hostname,
      port: target.port || (protocol === 'http:' ? 80 : 443),
      path: `${target.pathname}${target.search}`,
      headers: { Host: host, ...headers },
      timeout: 900000, // recording uploads are large; a stall guard, not a request timeout
    }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode <= 299) return resolve(res.statusCode);
        reject(new Error(`S3 upload failed HTTP ${res.statusCode}: ${body.slice(0, 300)}`));
      });
    });

    req.on('timeout', () => req.destroy(new Error('S3 upload timed out')));
    req.on('error', reject);

    const source = fs.createReadStream(filePath);
    source.on('error', reject);
    source.pipe(req);
  });
}

/** SHA-256 of a file, computed as it streams. */
function sha256OfFile(path) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const source = fs.createReadStream(path);
    source.on('error', reject);
    source.on('data', (chunk) => hash.update(chunk));
    source.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Background synchronizer: Pushes an existing class recording to S3 and updates DB row.
 */
async function syncRecordingToS3(recordingId, localPath) {
  if (!isConfigured()) return { skipped: true, reason: 'S3_STORAGE_ENABLED is false' };

  try {
    const s3Key = `recordings/${path.basename(localPath)}`;
    console.log(`[S3 SYNC] Uploading recording #${recordingId} (${path.basename(localPath)}) to S3...`);
    
    await uploadFileToS3(localPath, s3Key, 'video/mp4');

    await pool.query(
      `UPDATE class_recordings
          SET s3_key = $1,
              s3_bucket = $2,
              s3_synced = true,
              s3_synced_at = NOW()
        WHERE id = $3`,
      [s3Key, S3_BUCKET, recordingId]
    );

    console.log(`✅ [S3 SYNC] Recording #${recordingId} successfully synced to S3 (${s3Key})`);
    return { success: true, s3Key };
  } catch (err) {
    console.error(`❌ [S3 SYNC] Failed to sync recording #${recordingId} to S3:`, err.message);
    return { success: false, error: err.message };
  }
}

module.exports = {
  isConfigured,
  generatePresignedGetUrl,
  uploadFileToS3,
  syncRecordingToS3
};
