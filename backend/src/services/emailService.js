/**
 * emailService.js — the only place that talks to an SMTP/SES endpoint.
 *
 * Design rules, in order of importance:
 *   1. Never throw at a caller. Mail is a side effect of a business action; a
 *      dead relay must not 500 an admin's "approve demo" click. Every path
 *      returns a structured result.
 *   2. Lazy. No transporter is created at require time, so the API boots — and
 *      the test suite runs — with zero mail configuration.
 *   3. Honest when unconfigured. One clear log line + { skipped: true,
 *      reason: 'not_configured' }. Never a silent swallow.
 *   4. One message per recipient. Never BCC a batch: a leak of the recipient
 *      list is the kind of incident that ends a school's trust (and DPDP
 *      exposes it), and it also trips bulk-mail heuristics at the receiving MTA.
 *   5. Deliverability that is actually in our control: a real plain-text
 *      alternative part, a List-Unsubscribe header on anything a user can opt out
 *      of, and an envelope From that matches the authenticated domain. SPF,
 *      DKIM and DMARC are configured at the provider (SES identity / the VPS
 *      OpenDKIM + the DNS records) — nodemailer does not sign anything, and no
 *      code here changes that.
 */

'use strict';

const nodemailer = require('nodemailer');
const { renderEmail } = require('../email/templates');
const { createContext } = require('../email/instituteContext');

// Values that ship in .env.example. Sending with one of these in place produces
// a confident-looking failure, so we treat it as "not configured" instead.
const PLACEHOLDER_RE = /(change_me|changeme|replace_me|your_[a-z0-9_]+_here|xxxxx)/i;

function env(name, fallback = '') {
  const raw = process.env[name];
  return raw === undefined || raw === null || String(raw).trim() === '' ? fallback : String(raw).trim();
}

function boolEnv(name, fallback = false) {
  const raw = env(name);
  if (raw === '') return fallback;
  return /^(1|true|yes|on)$/i.test(raw);
}

function looksLikePlaceholder(value) {
  return typeof value === 'string' && value !== '' && PLACEHOLDER_RE.test(value);
}

/**
 * Provider resolution. Plain SMTP first; SES is reached through the SES *SMTP*
 * interface (region-derived host + the SES SMTP credentials), which keeps the
 * AWS SDK out of the dependency tree. DKIM for SES must be enabled on the SES
 * identity itself — that is a console/DNS action, not a code action.
 */
function resolveConfig() {
  const sesRegion = env('SES_REGION');
  let host = env('SMTP_HOST');
  let provider = 'smtp';
  if (!host && sesRegion) {
    provider = 'ses';
    host = `email-smtp.${sesRegion}.amazonaws.com`;
  }
  const portRaw = env('SMTP_PORT') || (provider === 'ses' ? '465' : '');
  const secureRaw = env('SMTP_SECURE');
  const port = portRaw ? Number(portRaw) : 587;
  const secure = secureRaw === '' ? port === 465 : boolEnv('SMTP_SECURE');

  return {
    provider,
    host,
    port,
    secure,
    user: env('SMTP_USER') || env('SES_SMTP_USER'),
    pass: env('SMTP_PASS') || env('SES_SMTP_PASS'),
    from: env('MAIL_FROM'),
    replyTo: env('MAIL_REPLY_TO'),
    timeoutMs: Math.max(2000, Number(env('MAIL_SEND_TIMEOUT_MS')) || 15000),
    maxConnections: Math.max(1, Number(env('SMTP_MAX_CONNECTIONS')) || 1),
  };
}

function configProblem(cfg = resolveConfig()) {
  if (!cfg.host) return 'SMTP_HOST (or SES_REGION) is not set';
  if (!cfg.from) return 'MAIL_FROM is not set';
  const placeholder = [cfg.host, cfg.from, cfg.user, cfg.pass].find(looksLikePlaceholder);
  if (placeholder) return 'mail settings still hold a CHANGE_ME-style placeholder';
  if (cfg.user && !cfg.pass) return 'SMTP_USER is set but SMTP_PASS is empty';
  return null;
}

function isEmailConfigured() {
  return configProblem() === null;
}

// ── transport (lazy, memoised by config fingerprint) ─────────────────────────

let cached = { fingerprint: null, transport: null };

function getTransport() {
  const cfg = resolveConfig();
  const fingerprint = [cfg.provider, cfg.host, cfg.port, cfg.secure, cfg.user, cfg.from].join('|');
  if (cached.transport && cached.fingerprint === fingerprint) return cached.transport;

  if (cached.transport) {
    try { cached.transport.close(); } catch (_) { /* closing a stale pool is best effort */ }
    cached = { fingerprint: null, transport: null };
  }

  cached.transport = nodemailer.createTransport({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined,
    pool: true,
    maxConnections: cfg.maxConnections,
    // These three are the difference between "the request hung" and a logged,
    // bounded failure when the relay is down.
    connectionTimeout: cfg.timeoutMs,
    greetingTimeout: cfg.timeoutMs,
    socketTimeout: cfg.timeoutMs * 2,
    tls: cfg.provider === 'ses' ? { minVersion: 'TLSv1.2' } : undefined,
  });
  cached.fingerprint = fingerprint;
  return cached.transport;
}

/** Drop the memoised transporter (env changed at runtime, or a test seam). */
function resetEmailTransport() {
  if (cached.transport) {
    try { cached.transport.close(); } catch (_) { /* ignore */ }
  }
  cached = { fingerprint: null, transport: null };
  loggedSkip = false;
}

// ── recipients ───────────────────────────────────────────────────────────────

const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[A-Za-z]{2,}$/;

function toList(to) {
  const raw = Array.isArray(to) ? to : [to];
  const valid = [];
  const invalid = [];
  for (const entry of raw) {
    const address = String(entry === null || entry === undefined ? '' : entry).trim();
    if (!address) continue;
    if (EMAIL_RE.test(address)) {
      if (!valid.includes(address)) valid.push(address);
    } else {
      invalid.push(address);
    }
  }
  return { valid, invalid };
}

// ── message composition ──────────────────────────────────────────────────────

function stripTags(html) {
  return String(html).replace(/<[^>]*>/g, ' ');
}

function decodeEntities(text) {
  return String(text)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#8377;|&#x20B9;/gi, '₹');
}

/** Last-resort text part so multipart/alternative always has one. */
function htmlToText(html) {
  if (!html) return '';
  const withLinks = String(html)
    .replace(/<a\b[^>]*href=["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href, label) => ` ${stripTags(label).trim()} (${decodeEntities(href)}) `)
    .replace(/<\/(p|div|tr|h[1-6]|li|table)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n');
  return decodeEntities(stripTags(withLinks))
    .replace(/[ \t]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function composeHeaders({ listUnsubscribe, listUnsubscribeMailto, extraHeaders }) {
  const headers = { ...(extraHeaders || {}) };
  const urls = [].concat(listUnsubscribe || []).filter(Boolean);
  const mailtos = [].concat(listUnsubscribeMailto || []).filter(Boolean);
  if (urls.length || mailtos.length) {
    const entries = [
      ...urls.map((u) => `<${u}>`),
      ...mailtos.map((m) => `<mailto:${m}>`),
    ];
    headers['List-Unsubscribe'] = entries.join(', ');
    // RFC 8058 one-click: the mail client POSTs enabled=0 for us. Only advertised
    // when a real HTTPS preferences endpoint exists, or clients send a POST we
    // never answer.
    if (urls.some((u) => /^https:\/\//i.test(u))) {
      headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
    }
  }
  return headers;
}

/**
 * Pure-ish builder for the nodemailer payload. Split out so the deliverability
 * rules are assertable without a socket.
 */
function buildMessage({ to, cc, subject, html, text, attachments, replyTo, from, headers }) {
  const cfg = resolveConfig();
  const plain = text && String(text).trim() ? String(text) : htmlToText(html);
  return {
    from: from || cfg.from,
    to,
    ...(cc ? { cc } : {}),
    ...(replyTo || cfg.replyTo ? { replyTo: replyTo || cfg.replyTo } : {}),
    subject: String(subject || '').replace(/\s+/g, ' ').trim(),
    html: html || undefined,
    text: plain || ' ',
    headers,
    ...(attachments && attachments.length ? { attachments } : {}),
  };
}

function withTimeout(promise, ms, label) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`SMTP ${label} timed out after ${ms}ms`)), ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

let loggedSkip = false;

/**
 * sendMail — one SMTP transaction per recipient, always.
 * opts.transport: an already-built transport (tests, or a caller with its own
 * pool). Everything else is read from env at call time.
 */
async function sendMail(
  { to, cc, subject, html, text, attachments, replyTo, from, listUnsubscribe, listUnsubscribeMailto, headers },
  opts = {}
) {
  const recipients = toList(to);
  if (recipients.valid.length === 0) {
    const error = `No valid recipient address (${recipients.invalid.join(', ') || 'none given'})`;
    console.warn(`[EMAIL] ${error}: ${subject || '(no subject)'}`);
    return { ok: false, reason: 'no_recipients', error, results: [] };
  }

  const problem = configProblem();
  if (problem && !opts.transport) {
    if (!loggedSkip) {
      loggedSkip = true;
      console.log(`[EMAIL] Delivery disabled — ${problem}. Mail is QUEUED, not sent; set SMTP_HOST/MAIL_FROM in backend/.env to enable it. (subject: "${subject || ''}" -> ${recipients.valid.join(', ')})`);
    }
    return { ok: false, skipped: true, reason: 'not_configured', recipients: recipients.valid, invalid: recipients.invalid };
  }

  const cfg = resolveConfig();
  const transport = opts.transport || getTransport();
  const timeoutMs = opts.timeoutMs || cfg.timeoutMs;
  const results = [];

  for (const address of recipients.valid) {
    const message = buildMessage({
      to: address,
      cc,
      subject,
      html,
      text,
      attachments,
      replyTo,
      from,
      headers: composeHeaders({ listUnsubscribe, listUnsubscribeMailto, extraHeaders: headers }),
    });
    try {
      const info = await withTimeout(transport.sendMail(message), timeoutMs, 'send');
      results.push({ to: address, ok: true, messageId: info.messageId, accepted: info.accepted || [address] });
    } catch (err) {
      results.push({ to: address, ok: false, error: err.message });
      console.error(`[EMAIL] Send failed for ${address} ("${subject || ''}"): ${err.message}`);
    }
  }

  const sent = results.filter((r) => r.ok).length;
  const failed = results.length - sent;
  return {
    ok: failed === 0,
    skipped: false,
    sent,
    failed,
    reason: failed === 0 ? undefined : (sent > 0 ? 'partially_failed' : 'send_failed'),
    error: results.find((r) => !r.ok)?.error,
    messageId: results.find((r) => r.ok)?.messageId,
    recipients: recipients.valid,
    invalid: recipients.invalid,
    results,
  };
}

/**
 * sendTemplated — render then send. ctx may be supplied by notificationService so
 * a batch shares one institute-settings read and one unsubscribe token.
 */
async function sendTemplated({ template, to, data = {}, ctx, cc, attachments, listUnsubscribe, listUnsubscribeMailto }, opts = {}) {
  let rendered;
  try {
    rendered = await renderEmail(template, data, ctx);
  } catch (err) {
    console.error(`[EMAIL] Template render failed for '${template}': ${err.message}`);
    return { ok: false, reason: 'render_failed', error: err.message, template };
  }
  const result = await sendMail({
    to,
    cc,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    attachments,
    listUnsubscribe: listUnsubscribe !== undefined ? listUnsubscribe : (ctx && ctx.hasUnsubscribe ? ctx.unsubscribeUrl : undefined),
    listUnsubscribeMailto,
  }, opts);
  return { ...result, template, subject: rendered.subject, category: rendered.category };
}

module.exports = {
  isEmailConfigured,
  configProblem,
  resolveConfig,
  getTransport,
  resetEmailTransport,
  buildMessage,
  composeHeaders,
  htmlToText,
  toList,
  sendMail,
  sendTemplated,
};
