'use strict';

/**
 * waBridge.js — in-process WhatsApp sender (Baileys) for the owner's own number.
 *
 * Why: the institute sends fee reminders / absence alerts from its own WhatsApp
 * number with no Meta token. Pairing is by phone-number code (no QR scan):
 *   1. PUT /api/wa-sender/number { phone }  (normalised, stored, bridge reset)
 *   2. POST /api/wa-sender/pair             (returns an 8-char code, ~60s TTL)
 *   3. Owner enters the code on the phone (WhatsApp → Linked devices →
 *      Link a device → Link with phone number instead)
 *   4. Bridge flips whatsapp_configs.is_active on first 'open'.
 *
 * Auth state persists in chat_data/waba (volume-mounted), so a deploy or
 * restart does NOT unpair the number. whatsappService.sendViaQrGateway
 * delegates here when qr_gateway_url starts with 'internal'.
 */

const fs = require('fs');
const path = require('path');

const pool = require('../config/database');

const {
  default: makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
} = require('@whiskeysockets/baileys');

const AUTH_DIR = path.join(__dirname, '../../chat_data/waba');

/** E.164 digits without '+'. 10-digit input defaults to India (91). */
function normalizeSender(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  const full = digits.length === 10 ? `91${digits}` : digits;
  if (!/^[1-9]\d{10,14}$/.test(full)) {
    return { ok: false, error: 'Enter a valid mobile number with country code' };
  }
  return { ok: true, digits: full };
}

function stubLogger() {
  const noop = () => {};
  const self = { level: 'silent', trace: noop, debug: noop, info: noop, warn: noop, error: noop, fatal: noop };
  self.child = () => self;
  return self;
}

let sock = null;
let connection = 'close';
let starting = null;
let stopped = false;
let reconnects = 0;
let reconnectTimer = null;
let lastQr = null;
const MAX_RECONNECTS = 20;

async function senderPhone() {
  try {
    const r = await pool.query(
      'SELECT sender_phone FROM whatsapp_configs WHERE tenant_id = 1 LIMIT 1'
    );
    return (r.rows[0] && r.rows[0].sender_phone) || null;
  } catch {
    return null;
  }
}

async function markActive(active) {
  try {
    await pool.query(
      `UPDATE whatsapp_configs SET is_active = $1, updated_at = NOW()
        WHERE tenant_id = 1 AND provider = 'qr_gateway'`,
      [active]
    );
  } catch (err) {
    console.warn('⚠️ [WABA] active-flag update skipped:', err.message);
  }
}

function clearAuth() {
  try {
    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  } catch { /* fresh start anyway */ }
}

async function startSocket() {
  if (sock) return sock;
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  let version;
  try {
    version = (await fetchLatestBaileysVersion()).version;
  } catch {
    version = undefined; // offline: Baileys falls back to its bundled version
  }
  sock = makeWASocket({
    version,
    auth: state,
    printQRInTerminal: false,
    logger: stubLogger(),
    browser: ['Acadynex', 'Chrome', '1.0.0'],
  });
  sock.ev.on('creds.update', saveCreds);
  sock.ev.on('connection.update', (u) => {
    if (u.qr) lastQr = u.qr;
    if (u.connection) {
      connection = u.connection;
      console.log(`📲 [WABA] connection: ${connection}`);
    }
    if (u.connection === 'open') {
      stopped = false;
      reconnects = 0;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      lastQr = null;
      markActive(true);
    }
    if (u.connection === 'close') {
      const code = u.lastDisconnect && u.lastDisconnect.error && u.lastDisconnect.error.output
        ? u.lastDisconnect.error.output.statusCode
        : null;
      sock = null;
      if (code === DisconnectReason.loggedOut || code === 401) {
        console.warn('📲 [WABA] logged out — clearing session, needs re-pair');
        stopped = true;
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
        clearAuth();
        connection = 'close';
        markActive(false);
        return;
      }
      reconnects += 1;
      if (!stopped && reconnects <= MAX_RECONNECTS) {
        connection = 'connecting';
        if (reconnectTimer) clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(() => {
          reconnectTimer = null;
          if (!stopped) startSocket().catch(() => {});
        }, 10000);
        reconnectTimer.unref?.();
      } else if (!stopped) {
        console.warn('📲 [WABA] reconnect budget spent — pair again from the sender page');
        connection = 'close';
      }
    }
  });
  return sock;
}

async function ensureStarted() {
  if (sock) return sock;
  stopped = false;
  reconnects = 0;
  if (!starting) starting = startSocket().finally(() => { starting = null; });
  return starting;
}

/** requestPairingCode needs a live WS — it throws "Connection Closed" otherwise. */
async function waitForOpen(s, timeoutMs = 20000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (connection === 'open') return true;
    if (s.ws && s.ws.readyState === 1) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

function status() {
  return {
    connected: connection === 'open',
    state: connection,
    hasQr: Boolean(lastQr),
    registered: Boolean(sock && sock.authState && sock.authState.creds.registered),
  };
}

function lastQrCode() {
  return lastQr;
}

async function pair() {
  const phone = await senderPhone();
  if (!phone) throw Object.assign(new Error('Sender number not set'), { status: 400 });
  const s = await ensureStarted();
  const { ok, digits, error } = normalizeSender(phone);
  if (!ok) throw Object.assign(new Error(error), { status: 400 });
  if (s.authState.creds.registered) {
    return { alreadyPaired: true, state: connection };
  }
  const live = await waitForOpen(s);
  if (!live) {
    throw Object.assign(new Error('WhatsApp did not answer — retry in a minute'), { status: 502 });
  }
  try {
    const code = await s.requestPairingCode(digits);
    console.log(`📲 [WABA] pairing code issued for ${digits}`);
    return { code, phone: digits, state: connection };
  } catch (err) {
    console.error('❌ [WABA] pairing failed:', err.message);
    throw Object.assign(new Error('Pairing failed — retry in a minute'), { status: 502 });
  }
}

async function sendText(toPhone, text) {
  const to = normalizeSender(toPhone);
  if (!to.ok) throw Object.assign(new Error(to.error), { status: 400 });
  if (!text || !String(text).trim()) throw Object.assign(new Error('message is required'), { status: 400 });
  if (!sock || connection !== 'open') {
    throw Object.assign(new Error('WhatsApp sender not connected — pair it first'), { status: 503, code: 'WABA_NOT_CONNECTED' });
  }
  return sock.sendMessage(`${to.digits}@s.whatsapp.net`, { text: String(text) });
}

async function setNumber(phone) {
  const v = normalizeSender(phone);
  if (!v.ok) throw Object.assign(new Error(v.error), { status: 400 });
  await disconnect(true);
  await pool.query(
    `INSERT INTO whatsapp_configs (tenant_id, provider, qr_gateway_url, sender_phone, is_active, updated_at)
     VALUES (1, 'qr_gateway', 'internal://waba', $1, false, NOW())
     ON CONFLICT (tenant_id) DO UPDATE
       SET sender_phone = EXCLUDED.sender_phone, provider = 'qr_gateway',
           qr_gateway_url = 'internal://waba', is_active = false, updated_at = NOW()`,
    [v.digits]
  );
  return { phone: v.digits, needsPairing: true };
}

async function disconnect(silent = false) {
  stopped = true;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  try {
    if (sock) await sock.logout().catch(() => {});
  } catch { /* already gone */ }
  try {
    if (sock && sock.ws) sock.ws.close();
  } catch { /* already gone */ }
  sock = null;
  connection = 'close';
  clearAuth();
  if (!silent) await markActive(false);
}

function stopBridge() {
  stopped = true;
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  try { if (sock && sock.ws) sock.ws.close(); } catch { /* ignore */ }
  sock = null;
  connection = 'close';
}

module.exports = {
  normalizeSender,
  ensureStarted,
  status,
  lastQrCode,
  pair,
  sendText,
  setNumber,
  disconnect,
  stopBridge,
  senderPhone,
};
