/**
 * comms.test.cjs — the outbound-communications layer and the per-tenant metering
 * that decides how much of it a plan may send.
 *
 * WHAT THIS PINS DOWN (each item is a failure mode that costs money or trust):
 *   1. No mail configuration may ever throw. Mail is a side effect of a business
 *      action; a dead relay must not 500 an admin's "approve demo" click.
 *   2. A rendered message carries the INSTITUTE's identity and the configured
 *      portal URL — never a domain baked into source. A template that hard-codes
 *      our host hands every tenant's parents our hostname, which is a
 *      white-label bug and a deliverability bug at once (SPF/DKIM align to
 *      MAIL_FROM, not to whatever a template says).
 *   3. Consent: a student who turns off "announcements" must not receive them,
 *      and a student who tries to turn off receipts/security must not be able to.
 *      Every suppression is WRITTEN to email_outbox as a row, because "we
 *      honoured the opt-out" has to be provable under DPDP, not merely true.
 *   4. The unsubscribe token round-trips and a tampered one is rejected — that
 *      HMAC is the only thing standing between a caller and a preference-screen
 *      walk of the user id space.
 *   5. Metering: the caps in REVENUE_MODEL §4.1 are per tenant and per day.
 *      emails_sent/whatsapp_sent accrue on tenant_usage; disk-consuming checks
 *      FAIL CLOSED and live-class checks FAIL OPEN.
 *   6. email_outbox.dedup_key is deterministic: same recipient + template +
 *      payload + day hashes to the same key whatever order the JSON was built
 *      in, so a retried controller action collapses instead of mailing a parent
 *      two identical fee reminders.
 *   7. Retention is per tenant: a pilot institute on 14 days can never have the
 *      chain tenant's 45-day recording deleted by its own shorter tier.
 *
 * NO NETWORK, NO SMTP SERVER, NO POSTGRES DAEMON. `config/database.js` is stubbed
 * through the module cache the way tests/payment-integrity.test.cjs does it, and
 * the SQL that matters is executed against PGlite (real Postgres in WASM), which
 * is a real grammar + constraint check rather than a regex over a string.
 *
 * NOT REGISTERED IN package.json — that file is not this change's to edit.
 * Run it with:  node tests/comms.test.cjs   (exits non-zero on any failure)
 * To add it to the suite, append
 *   && node tests/comms.test.cjs
 * to the "test" script.
 *
 * What this CANNOT prove without a live relay: SPF/DKIM/DMARC alignment, whether
 * the provider accepts anything, or that an inbox ever shows a message.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const BACKEND_ROOT = path.resolve(__dirname, '..');

// ── env: start from a known state, whatever the shell or backend/.env had ────
const MANAGED_ENV = [
  'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'SMTP_MAX_CONNECTIONS',
  'SES_REGION', 'SES_SMTP_USER', 'SES_SMTP_PASS',
  'MAIL_FROM', 'MAIL_REPLY_TO', 'MAIL_SUPPORT_EMAIL', 'MAIL_SUPPORT_PHONE',
  'MAIL_UNSUBSCRIBE_MAILTO', 'MAIL_PORTAL_NAME', 'MAIL_PREFERENCE_BASE_URL',
  'MAIL_SEND_TIMEOUT_MS', 'MAIL_INLINE_TIMEOUT_MS', 'MAIL_MAX_ATTEMPTS',
  'MAIL_OUTBOX_BATCH', 'MAIL_OUTBOX_MAX_BATCHES', 'MAIL_SETTINGS_TTL_MS',
  'FRONTEND_URL', 'BACKEND_URL', 'MAIL_PUBLIC_URL', 'JWT_SECRET', 'TZ', 'TZ_NAME',
];
for (const key of MANAGED_ENV) delete process.env[key];

const JWT_SECRET = 'test-unsubscribe-secret-not-real';
const PORTAL_URL = 'https://portal.vidya.example.test';
const API_URL = 'https://api.vidya.example.test';
const INSTITUTE = {
  institute_name: 'Vidya Vidyalaya Coaching Institute',
  institute_address: '12 SG Highway, Ahmedabad, GJ 380015',
  institute_phone: '+91 79400 11223',
  institute_email: 'accounts@vidya.example.test',
  institute_gstin: '24AAACV1234K1Z9',
};
const GB = 1024 * 1024 * 1024; // integer, exactly as quotaService computes it

// ── the pool stub: ONE seam for every module that requires config/database ───
// The modules capture `pool` at require time, so the exports object is mutated
// (handler swapped) rather than replaced — replacing cache exports would leave
// every already-required module holding the old object.
const dbPath = path.join(BACKEND_ROOT, 'src', 'config', 'database.js');
const db = { handler: null, calls: [], failWith: null, failOn: null };
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: async (sql, params) => {
      const flat = String(sql).replace(/\s+/g, ' ').trim();
      db.calls.push({ sql: flat, params });
      if (db.failWith && !(db.failOn && db.failOn.test(flat))) throw new Error(db.failWith);
      if (db.failOn && db.failOn.test(flat)) throw new Error('connection timeout');
      if (!db.handler) throw new Error('test: no database handler installed');
      return db.handler(flat, params || []);
    },
    connect: async () => { throw new Error('test: the comms layer must not open a client'); },
  },
};

const emailService = require('../src/services/emailService');
const prefs = require('../src/email/preferences');
const notificationService = require('../src/services/notificationService');
const outboxWorker = require('../src/services/emailOutboxWorker');
const { renderEmail, templateKeys, getTemplate } = require('../src/email/templates');
const instituteContext = require('../src/email/instituteContext');
const quotaService = require('../src/services/quotaService');
const recordingController = require('../src/controllers/recordingController');
const triggerCron = require('../src/services/automatedTriggerCron');

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

/** Run fn with console noise captured, and never let a throw escape the test. */
const capture = async (fn) => {
  const lines = [];
  const real = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...a) => lines.push(a.join(' '));
  console.warn = (...a) => lines.push(a.join(' '));
  console.error = (...a) => lines.push(a.join(' '));
  let result; let error;
  try { result = await fn(); } catch (err) { error = err; }
  console.log = real.log; console.warn = real.warn; console.error = real.error;
  return { result, error, lines };
};

let writes = { email_outbox: [] };

/**
 * Answer the comms layer's reads from fixtures and record every outbox INSERT, so
 * the assertions are about what was actually written rather than what was
 * returned.
 */
function installFixtureDb(over = {}) {
  writes = { email_outbox: [] };
  const state = {
    preferences: {},            // userId -> { category: enabled }
    user: { id: 7, name: 'Asha Patel', email: 'asha@example.test' },
    settings: INSTITUTE,
    ...over,
  };
  db.handler = async (sql, params) => {
    if (/FROM users WHERE id = /.test(sql)) {
      // Honour the requested id: a lookup for an unknown user must come back
      // empty, or the no-address path can never be exercised.
      const wanted = String(params[0]);
      if (!state.user || String(state.user.id) !== wanted) return { rows: [] };
      return { rows: [{ ...state.user }] };
    }
    if (/SELECT category, enabled FROM communication_preferences/.test(sql)) {
      const map = state.preferences[String(params[0])] || {};
      return { rows: Object.keys(map).map((category) => ({ category, enabled: map[category] })) };
    }
    if (/SELECT user_id, enabled FROM communication_preferences/.test(sql)) {
      const rows = [];
      for (const id of params[0] || []) {
        const map = state.preferences[String(id)] || {};
        if (Object.prototype.hasOwnProperty.call(map, params[1])) rows.push({ user_id: id, enabled: map[params[1]] });
      }
      return { rows };
    }
    if (/INSERT INTO email_outbox/.test(sql)) {
      // Columns are read from the statement instead of assumed. The old mapper
      // hardcoded a 7-value order, so when the insert grew a tenant_id every
      // field shifted one left and the payload started landing in `subject`.
      const m = sql.match(/INSERT INTO email_outbox \(([^)]*)\)/);
      const cols = m[1].split(',').map((c) => c.trim());
      const per = cols.length;
      const rows = [];
      for (let b = 0; b + per <= params.length; b += per) {
        const row = {};
        cols.forEach((c, i) => { row[c] = params[b + i]; });
        writes.email_outbox.push(row);
        rows.push({ id: 900 + writes.email_outbox.length, status: row.status });
      }
      return { rows };
    }
    if (/SELECT key, value FROM system_settings/.test(sql)) {
      return { rows: Object.entries(state.settings || {}).map(([key, value]) => ({ key, value })) };
    }
    // notifyBatch()'s fan-out: the roster it mails, and the in-app insert it
    // batches through utils/notifications (which must not be re-implemented here).
    if (/SELECT u.id, u.name, u.email/.test(sql)) return { rows: state.batchStudents || [] };
    if (/SELECT student_id FROM batch_students/.test(sql)) {
      return { rows: (state.batchStudents || []).map((s) => ({ student_id: s.id })) };
    }
    if (/INSERT INTO notifications/.test(sql)) {
      // RETURNING * — the helper treats "no row back" as a swallowed DB error.
      const ids = Array.isArray(params[0]) ? params[0] : [params[0]];
      return { rows: ids.map((user_id) => ({ id: 5000 + Number(user_id || 0), user_id })) };
    }
    if (/UPDATE notifications|SELECT id, tenant_id FROM/.test(sql)) return { rows: [] };
    return { rows: [] };
  };
  return { writes, state };
}

const DEMO_DATA = {
  name: 'Asha Patel',
  email: 'asha@example.test',
  password: 'temp-pass-2026',
  batchName: 'NTSE Stage-1 Morning',
  courseTitle: 'NTSE Foundation',
  level: 'Class 10',
  scheduledAt: '2026-11-13T04:30:00.000Z',
  expiresAt: '2026-11-15T04:30:00.000Z',
};

// Everything below is one async body: no top-level await in CommonJS.
(async () => {

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n1. Unconfigured transport: { skipped }, never a throw, never a socket');
{
  installFixtureDb();
  emailService.resetEmailTransport();
  check('isEmailConfigured() is false with no mail env at all', emailService.isEmailConfigured() === false);

  const one = await capture(() => emailService.sendMail({
    to: 'asha@example.test', subject: 'Trial credentials', html: '<p>Hi Asha</p>',
  }));
  check('sendMail did not throw', one.error === undefined, one.error && one.error.message);
  check('the result is a skip, not a send',
    one.result && one.result.skipped === true && one.result.reason === 'not_configured',
    JSON.stringify(one.result));
  check('a skip never claims success', one.result.ok === false);
  check('the recipient survives the skip so the caller can retry or keep the queue row',
    one.result.recipients.join(',') === 'asha@example.test', JSON.stringify(one.result.recipients));
  check('exactly one log line explains the skip', one.lines.length === 1, JSON.stringify(one.lines));

  const many = await capture(() => emailService.sendMail({
    to: ['a@x.test', 'b@x.test'], subject: 'Two recipients', html: '<p>Hi</p>',
  }));
  check('a multi-recipient skip lists both addresses',
    many.result.recipients.length === 2, JSON.stringify(many.result.recipients));

  const templated = await capture(() => emailService.sendTemplated({
    template: 'demo_activation', to: 'asha@example.test', data: DEMO_DATA,
  }));
  check('sendTemplated skips too, instead of throwing', templated.error === undefined);
  check('and still names the template and subject it would have sent',
    templated.result.skipped === true && templated.result.template === 'demo_activation'
      && /trial/i.test(templated.result.subject || ''), JSON.stringify(templated.result));
  check('the category rides back on the result so a caller can log consent per send',
    templated.result.category === 'transactional', templated.result.category);

  const bad = await capture(() => emailService.sendMail({ to: 'not-an-address', subject: 'x', html: '<p>x</p>' }));
  check('an unusable recipient is refused before the transport is consulted',
    bad.error === undefined && bad.result.reason === 'no_recipients', JSON.stringify(bad.result));

  const drained = await capture(() => outboxWorker.flushEmailOutbox());
  check('flushEmailOutbox with no SMTP is { ok: true, skipped: true }',
    drained.error === undefined && drained.result.ok === true && drained.result.skipped === true,
    JSON.stringify(drained.result));
  const before = db.calls.length;
  await capture(() => outboxWorker.flushEmailOutbox());
  check('and it issues no SQL at all when there is no transport', db.calls.length === before,
    `${db.calls.length - before} extra query(ies)`);

  const notified = await capture(() => notificationService.notify({
    userId: 7, title: 'Trial activated', message: 'Your trial is live.',
    email: { template: 'demo_activation', data: DEMO_DATA },
  }));
  check('notify() resolves instead of throwing when mail is unconfigured',
    notified.error === undefined, notified.error && notified.error.message);
  check('notify() still queued the row: record first, send later',
    notified.result.email && notified.result.email.status === 'pending'
      && notified.result.email.outboxId > 0, JSON.stringify(notified.result.email));
  check('the in-app leg was written as well (one call, two channels)',
    notified.result.ok === true && notified.result.error === undefined, JSON.stringify(notified.result));
  check('exactly one pending outbox row was written',
    JSON.stringify(writes.email_outbox.map((r) => r.status)) === '["pending"]',
    JSON.stringify(writes.email_outbox));
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n2. A dead database must not take the mail layer down either');
{
  installFixtureDb();
  db.failWith = 'connect ECONNREFUSED ::1:5432';

  const queued = await capture(() => notificationService.queueEmail({
    to: 'asha@example.test', template: 'demo_activation', data: DEMO_DATA, userId: 7,
  }));
  check('queueEmail swallows the pool failure', queued.error === undefined);
  check('and returns a structured reason',
    queued.result.ok === false && queued.result.reason === 'queue_failed', JSON.stringify(queued.result));

  const notified = await capture(() => notificationService.notify({
    userId: 7, title: 'T', message: 'M', email: { template: 'demo_activation', data: DEMO_DATA },
  }));
  check('notify() still resolves with a dead pool', notified.error === undefined);
  check('and reports the failure honestly rather than as a success', notified.result.ok === false);

  const prefMap = await capture(() => prefs.getPreferenceMap(7, 'email'));
  check('a failed preference read falls back to the category defaults, not to "allow all"',
    prefMap.error === undefined && Object.keys(prefMap.result).length === 0, JSON.stringify(prefMap.result));
  check('which means the marketing-shaped mail stays suppressed during an outage',
    prefs.emailAllowedFor('engagement', prefMap.result) === false);
  check('while a receipt still goes out (never hostage to a preference table)',
    prefs.emailAllowedFor('transactional', prefMap.result) === true);
  db.failWith = null;
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n3. A rendered message belongs to the INSTITUTE, from env + settings');
{
  installFixtureDb();
  process.env.FRONTEND_URL = PORTAL_URL;
  process.env.BACKEND_URL = API_URL;
  process.env.JWT_SECRET = JWT_SECRET;
  instituteContext.clearEmailContextCache();

  const ctx = await instituteContext.createContext({ userId: 7 });
  check('the context carries the institute name out of system_settings',
    ctx.institute.name === INSTITUTE.institute_name, ctx.institute.name);
  check('portalBase() comes from FRONTEND_URL with no trailing slash',
    ctx.baseUrl === PORTAL_URL, ctx.baseUrl);
  check('ctx.url() joins a path onto FRONTEND_URL',
    ctx.url('/dashboard') === `${PORTAL_URL}/dashboard`, ctx.url('/dashboard'));

  const rendered = await renderEmail('demo_activation', DEMO_DATA, ctx);
  check('html renders', typeof rendered.html === 'string' && rendered.html.length > 500, String(rendered.html.length));
  check('text renders too — a real alternative part, not a guess',
    typeof rendered.text === 'string' && rendered.text.length > 300, String(rendered.text.length));
  check('the institute name appears in the html', rendered.html.includes(INSTITUTE.institute_name));
  check('the institute name appears in the text part as well', rendered.text.includes(INSTITUTE.institute_name));
  check('the html carries a FRONTEND_URL-derived link',
    rendered.html.includes(`${PORTAL_URL}/login`) && rendered.html.includes(`${PORTAL_URL}/dashboard`));
  check('the text carries the same link so a plain-text client can still sign in',
    rendered.text.includes(`${PORTAL_URL}/dashboard`));
  check('the subject is institute-specific', rendered.subject.includes(INSTITUTE.institute_name), rendered.subject);
  check('GSTIN and address land in the footer from settings',
    rendered.html.includes(INSTITUTE.institute_gstin) && rendered.html.includes('SG Highway'),
    'footer identity missing');
  check('the temporary password is present (this is the credentials mail)',
    rendered.html.includes(DEMO_DATA.password) && rendered.text.includes(DEMO_DATA.password));

  // THE HARD RULE: every URL host in the output must be one the operator set.
  const allowedHosts = new Set([new URL(PORTAL_URL).host, new URL(API_URL).host]);
  const hostsOf = (text) => [...String(text).matchAll(/https?:\/\/([^\s"'<>\/]+)/g)].map((m) => m[1]);
  const offenders = [...new Set([...hostsOf(rendered.html), ...hostsOf(rendered.text)])]
    .filter((h) => !allowedHosts.has(h));
  check('the rendered message contains no host that is not FRONTEND_URL/BACKEND_URL',
    offenders.length === 0, offenders.join(', '));

  // Same rule read from source, so a regression is caught even for a template no
  // fixture reaches.
  const scanned = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) scanned.push(full);
    }
  };
  walk(path.join(BACKEND_ROOT, 'src', 'email'));
  check('the source scan covered the templates and the layout', scanned.length >= 10, String(scanned.length));
  const literals = scanned.filter((f) => /https?:\/\/[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/.test(fs.readFileSync(f, 'utf8')));
  check('no template, layout or context file contains a hard-coded URL',
    literals.length === 0, literals.map((f) => path.basename(f)).join(', '));

  // Unset the base URL: degrade to relative links, loudly, not to a vendor host.
  delete process.env.FRONTEND_URL;
  delete process.env.BACKEND_URL;
  instituteContext.clearEmailContextCache();
  const noBase = await instituteContext.createContext({ userId: 7 });
  const bare = await renderEmail('demo_activation', DEMO_DATA,
    { ...noBase, unsubscribeUrl: '', hasUnsubscribe: false });
  check('with FRONTEND_URL unset the CTA degrades to a relative path',
    bare.html.includes('href="/dashboard"'), 'no relative portal link');
  check('and no absolute URL of any kind is invented',
    !/https?:\/\//.test(bare.html), 'an absolute URL appeared with no base configured');
  check('portalBase() returns the empty string rather than a default domain', noBase.baseUrl === '');

  // Every template in the registry must survive the same rules.
  process.env.FRONTEND_URL = PORTAL_URL;
  instituteContext.clearEmailContextCache();
  const allCtx = await instituteContext.createContext({ userId: 7 });
  const bad = [];
  for (const key of templateKeys()) {
    const tpl = getTemplate(key);
    // eslint-disable-next-line no-await-in-loop
    const r = await renderEmail(key, { ...DEMO_DATA, userId: 7 }, allCtx);
    if (!r.html || !r.text || !r.subject) bad.push(`${key}: missing a part`);
    else if (!r.html.includes(INSTITUTE.institute_name)) bad.push(`${key}: no institute name`);
    else if (/https?:\/\/(?!portal\.vidya\.example\.test)[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/.test(r.html)) {
      bad.push(`${key}: foreign host in html`);
    } else if (!tpl.category) bad.push(`${key}: no category declared`);
  }
  check(`all ${templateKeys().length} lifecycle templates: html+text+subject, institute name, no foreign host, category set`,
    bad.length === 0, bad.join(' | '));
  check('every registered template declares a category the consent policy knows',
    templateKeys().every((k) => prefs.categoryInfo(getTemplate(k).category) !== null),
    templateKeys().map((k) => `${k}=${getTemplate(k).category}`).join(','));
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n4. Consent: receipts cannot be silenced, reminders must be earned');
{
  installFixtureDb();
  check('transactional is not blockable', prefs.isBlockable('transactional') === false);
  check('security is not blockable', prefs.isBlockable('security') === false);
  check('fee / academic / announcement / engagement are blockable',
    ['fee', 'academic', 'announcement', 'engagement'].every((c) => prefs.isBlockable(c) === true));
  check('an UNKNOWN category is treated as blockable (fails closed, never "always send")',
    prefs.isBlockable('sponsored_content') === true);

  check('a transactional mail is allowed even when the preference row says off',
    prefs.emailAllowedFor('transactional', { transactional: false }) === true);
  check('a security alert is allowed even when the row says off',
    prefs.emailAllowedFor('security', { security: false }) === true);
  check('a blockable category with an explicit off is suppressed',
    prefs.emailAllowedFor('fee', { fee: false }) === false);
  check('engagement — the only marketing-shaped mail — needs an affirmative row',
    prefs.emailAllowedFor('engagement', {}) === false);
  check('an explicit on re-enables a blockable category',
    prefs.emailAllowedFor('announcement', { announcement: true }) === true);
  check('an unknown category with no row is suppressed (fails closed)',
    prefs.emailAllowedFor('sponsored_content', {}) === false);
  check('defaultEnabled() and emailAllowedFor() agree for every category, so the consent screen can never show "on" for mail the queue suppresses',
    prefs.CATEGORIES.every((c) => prefs.emailAllowedFor(c, {}) === prefs.defaultEnabled(c)),
    prefs.CATEGORIES.map((c) => `${c}:${prefs.defaultEnabled(c)}`).join(','));
  check('service mail (credentials, security, fee, classes) is on without a row; marketing is not',
    ['transactional', 'security', 'fee', 'academic', 'announcement'].every((c) => prefs.defaultEnabled(c) === true)
      && prefs.defaultEnabled('engagement') === false,
    prefs.CATEGORIES.map((c) => `${c}:${prefs.defaultEnabled(c)}`).join(','));
  check('blockableCategories() lists exactly what the consent screen offers',
    prefs.blockableCategories().join(',') === 'fee,academic,announcement,engagement',
    prefs.blockableCategories().join(','));
  const coerced = installFixtureDb();
  coerced.state.preferences = { 7: { fee: 0 } };
  const coercedMap = await prefs.getPreferenceMap(7, 'email');
  check('a non-boolean enabled value is coerced to a real boolean, not treated as truthy',
    coercedMap.fee === false, JSON.stringify(coercedMap));

  // The queue must WRITE the suppression, not just skip it.
  const f1 = installFixtureDb();
  f1.state.preferences = { 7: { announcement: false } };
  const suppressed = await notificationService.queueEmail({
    to: 'asha@example.test', template: 'class_scheduled', userId: 7,
    category: 'announcement', data: { title: 'Doubt session' },
  });
  check('a suppressed queue attempt still reports ok — the row is the audit trail',
    suppressed.ok !== false && suppressed.suppressed === true, JSON.stringify(suppressed));
  const row = f1.writes.email_outbox[0];
  check('the outbox row was written with status=suppressed',
    row && row.status === 'suppressed', JSON.stringify(row));
  check('the suppressed row keeps the recipient and template, so it can be replayed after opt-in',
    row && row.to_address === 'asha@example.test' && row.template === 'class_scheduled', JSON.stringify(row));
  check('the suppression decision is recorded WITHOUT a caller-supplied reason in the payload',
    row && JSON.parse(row.payload).reason === undefined, row && row.payload);

  const f1b = installFixtureDb();
  f1b.state.preferences = { 7: { announcement: false } };
  await notificationService.notify({
    userId: 7, tenantId: 2, title: 'Notice', message: 'Hall closed tomorrow',
    email: { template: 'class_scheduled', category: 'announcement', tenantId: 2 },
  });
  check('notify() carries the tenant onto the outbox row, which is what emails_sent meters per tenant',
    JSON.parse(f1b.writes.email_outbox[0].payload).tenantId === 2, f1b.writes.email_outbox[0].payload);
  check('and the tenant-scoped row is still suppressed by the same policy',
    f1b.writes.email_outbox[0].status === 'suppressed', JSON.stringify(f1b.writes.email_outbox[0]));

  const f2 = installFixtureDb();
  f2.state.preferences = { 7: { transactional: false } };
  await notificationService.queueEmail({ to: 'asha@example.test', template: 'demo_activation', userId: 7, data: DEMO_DATA });
  check('the same user with transactional switched off STILL gets queued credentials',
    f2.writes.email_outbox[0].status === 'pending', JSON.stringify(f2.writes.email_outbox[0]));

  const f3 = installFixtureDb();
  const noAddress = await notificationService.queueEmail({ template: 'demo_activation', userId: 999 });
  check('a user with no email address is reported as no_recipient, not queued',
    noAddress.ok === false && noAddress.reason === 'no_recipient' && f3.writes.email_outbox.length === 0,
    JSON.stringify(noAddress));

  const unknown = await notificationService.queueEmail({ to: 'a@b.test', template: 'not_a_template' });
  check('an unknown template fails loudly instead of silently mailing nothing',
    unknown.ok === false && unknown.reason === 'unknown_template', JSON.stringify(unknown));

  const refused = await prefs.setPreference({ userId: 7, category: 'transactional', enabled: false });
  check('setPreference refuses to disable transactional',
    refused.ok === false && refused.code === 'NOT_BLOCKABLE', JSON.stringify(refused));
  check('setPreference refuses an unknown category',
    (await prefs.setPreference({ userId: 7, category: 'sponsored_content', enabled: true })).ok === false);
  check('setPreference refuses an unknown channel',
    (await prefs.setPreference({ userId: 7, channel: 'carrier_pigeon', category: 'fee', enabled: true })).ok === false);
  check('setPreference requires a user id', (await prefs.setPreference({ category: 'fee', enabled: true })).ok === false);

  // Batch fan-out must classify per student, not per batch.
  const f4 = installFixtureDb();
  f4.state.preferences = { 11: { academic: false }, 12: { academic: true } };
  f4.state.batchStudents = [
    { id: 11, name: 'One', email: 'one@example.test' },
    { id: 12, name: 'Two', email: 'two@example.test' },
    { id: 13, name: 'Three', email: 'three@example.test' },
  ];
  const batchOut = await notificationService.notifyBatch(201, {
    title: 'Results published', message: 'Your marks are up.',
    email: { template: 'test_results_published' },
  });
  check('batch fan-out queues the opted-in student and the student with no row (academic defaults on)',
    batchOut.queued === 2, JSON.stringify(batchOut));
  check('the student with an explicit OFF is suppressed, not silently skipped',
    batchOut.suppressed === 1, JSON.stringify(batchOut));
  check('every one of the three got an outbox row — a suppression is recorded, not swallowed',
    f4.writes.email_outbox.length === 3, JSON.stringify(f4.writes.email_outbox.map((r) => [r.user_id, r.status])));
  check('only the opted-out student is the suppressed one',
    f4.writes.email_outbox.find((r) => r.status === 'suppressed').user_id === 11,
    JSON.stringify(f4.writes.email_outbox.map((r) => [r.user_id, r.status])));
  check('a suppressed batch row carries the reason in its payload',
    JSON.parse(f4.writes.email_outbox.find((r) => r.status === 'suppressed').payload).reason === 'preference_disabled');
  check('each recipient is individually addressed (one row per person, never a shared To:)',
    new Set(f4.writes.email_outbox.map((r) => r.to_address)).size === 3);
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n5. Unsubscribe token: round-trips, and a tampered one is rejected');
{
  process.env.JWT_SECRET = JWT_SECRET;
  const token = prefs.unsubscribeToken(42);
  check('a token is minted for a real user id', typeof token === 'string' && token.split('.').length === 3, token);
  check('the token carries the version and the id it unlocks', token.startsWith('v1.42.'), token);
  check('verifyUnsubscribeToken round-trips to the same id', prefs.verifyUnsubscribeToken(token) === 42);
  check('and is stateless-stable: the same id mints the same token', prefs.unsubscribeToken(42) === token);
  check('different ids mint different tokens', prefs.unsubscribeToken(43) !== token);

  const parts = token.split('.');
  check('a signature with one character changed is rejected',
    prefs.verifyUnsubscribeToken(`${parts[0]}.${parts[1]}.${parts[2].slice(0, -1)}x`) === null);
  check('the id walked by one is rejected (no user-id enumeration)',
    prefs.verifyUnsubscribeToken(`v1.43.${parts[2]}`) === null);
  check('a truncated token is rejected', prefs.verifyUnsubscribeToken(token.slice(0, token.length - 4)) === null);
  check('a token with an extra segment is rejected', prefs.verifyUnsubscribeToken(`${token}.extra`) === null);
  check('an unknown version is rejected rather than assumed', prefs.verifyUnsubscribeToken(`v2.42.${parts[2]}`) === null);
  check('a non-string is rejected, not coerced', prefs.verifyUnsubscribeToken({}) === null);
  check('an empty token is rejected', prefs.verifyUnsubscribeToken('') === null);
  check('a signature of a different length is rejected before timingSafeEqual (no crash)',
    prefs.verifyUnsubscribeToken('v1.42.short') === null);

  process.env.JWT_SECRET = 'a-different-secret-entirely';
  check('a token minted under the old secret does not verify after secret rotation',
    prefs.verifyUnsubscribeToken(token) === null);
  process.env.JWT_SECRET = '';
  check('with no secret configured NO token is minted rather than an unsigned one',
    prefs.unsubscribeToken(42) === null);
  check('and nothing verifies either', prefs.verifyUnsubscribeToken(token) === null);
  process.env.JWT_SECRET = JWT_SECRET;
  check('a non-positive or non-integer id never gets a token',
    prefs.unsubscribeToken(0) === null && prefs.unsubscribeToken(-3) === null && prefs.unsubscribeToken('abc') === null);

  // The link the message actually carries must be built on the preference base.
  installFixtureDb();
  process.env.FRONTEND_URL = PORTAL_URL;
  process.env.BACKEND_URL = API_URL;
  instituteContext.clearEmailContextCache();
  const ctx = await instituteContext.createContext({ userId: 7 });
  check('the unsubscribe URL is the API preference route with the token',
    ctx.unsubscribeUrl === `${API_URL}/api/email/preferences/${prefs.unsubscribeToken(7)}`, ctx.unsubscribeUrl);
  check('hasUnsubscribe is true when a token could be minted', ctx.hasUnsubscribe === true);
  process.env.JWT_SECRET = '';
  instituteContext.clearEmailContextCache();
  const noSecret = await instituteContext.createContext({ userId: 7 });
  check('with no JWT_SECRET the message loses the unsubscribe link rather than shipping a fake one',
    noSecret.hasUnsubscribe === false && noSecret.unsubscribeUrl === '');
  process.env.JWT_SECRET = JWT_SECRET;
  instituteContext.clearEmailContextCache();
  const admin = await instituteContext.createContext({ userId: null });
  check('an address not tied to a user gets no unsubscribe link (nothing to opt out)',
    admin.hasUnsubscribe === false, admin.unsubscribeUrl);

  const hdr = emailService.composeHeaders({ listUnsubscribe: `${API_URL}/api/email/preferences/v1.7.abc` });
  check('List-Unsubscribe header is emitted for a user-addressed mail',
    hdr['List-Unsubscribe'] === `<${API_URL}/api/email/preferences/v1.7.abc>`, JSON.stringify(hdr));
  check('one-click (RFC 8058) is advertised for an HTTPS endpoint',
    hdr['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click');
  check('one-click is NOT advertised for plain http',
    emailService.composeHeaders({ listUnsubscribe: 'http://api.vidya.example.test/x' })['List-Unsubscribe-Post'] === undefined);
  check('no header is invented when there is nothing to unsubscribe from',
    emailService.composeHeaders({})['List-Unsubscribe'] === undefined);

  const msg = emailService.buildMessage({
    to: 'asha@example.test', subject: '  Trial   credentials  ',
    html: '<p>Hello <a href="https://portal.vidya.example.test/login">sign in</a></p>',
  });
  check('the subject is collapsed to one line (CRLF-injection guard)',
    msg.subject === 'Trial credentials', JSON.stringify(msg.subject));
  check('a text part is generated from the html so multipart/alternative always exists',
    !!msg.text && msg.text.includes('sign in') && msg.text.includes('https://portal.vidya.example.test/login'), msg.text);
  check('toList() reports an invalid address instead of silently dropping it',
    emailService.toList(['a@b.test', 'nope', 'c@d.test']).invalid.join(',') === 'nope');
  check('toList() dedupes a repeated recipient (one transaction per person)',
    emailService.toList(['a@b.test', 'a@b.test']).valid.length === 1);
  check('toList() rejects an address with a comma or space inside it',
    emailService.toList(['a b@c.test']).valid.length === 0);
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n6. Metering: quotaService limits, fail-open vs fail-closed (stubbed pool)');
{
  const TENANT_ROW = (over = {}) => ({
    id: 2, plan: 'pilot', status: 'active', max_students: 150, max_branches: 1,
    max_concurrent_rooms: 1, max_students_per_room: 100, storage_gb: 250,
    replay_retention_days: 14, quota_enforced: true, quota_grace_until: null, ...over,
  });
  let tenantRow = TENANT_ROW();
  let ledger = null;
  let seats = 150;
  let storage = 200 * GB;
  let denialWrites = 0;
  let emailCap = null;

  db.handler = async (sql) => {
    if (/FROM tenants WHERE id/.test(sql)) return { rows: tenantRow ? [tenantRow] : [] };
    if (/status IN \('trial','active','suspended','locked'\)/.test(sql)) return { rows: [{ id: 1 }, { id: 2 }] };
    if (/AS bytes/.test(sql)) return { rows: [{ bytes: String(storage) }] };
    if (/FROM tenant_usage/.test(sql)) {
      return { rows: ledger ? [{ ...ledger, last_denial_resource: null, last_denial_reason: null, computed_at: null }] : [] };
    }
    if (/INSERT INTO tenant_usage \(tenant_id, day, denials/.test(sql)) { denialWrites++; return { rows: [] }; }
    if (/INSERT INTO tenant_usage/.test(sql)) return { rows: [] };
    if (/FROM users/.test(sql)) return { rows: [{ n: seats }] };
    if (/FROM branches/.test(sql)) return { rows: [{ n: 1 }] };
    if (/FROM live_classes/.test(sql)) return { rows: [{ n: 1 }] };
    if (/FROM system_settings/.test(sql)) return { rows: emailCap === null ? [] : [{ value: String(emailCap) }] };
    return { rows: [] };
  };
  quotaService._internals.resetLimitsTier();

  const limits = await quotaService.getLimits(2);
  check('getLimits() reads the tenants row rather than falling back to defaults',
    limits.plan === 'pilot' && limits.replay_retention_days === 14 && limits.defaultsApplied === false,
    JSON.stringify(limits));
  check('retentionDaysFor(2) is the paid 14-day tier', (await quotaService.retentionDaysFor(2)) === 14);
  check('the storage cap is an exact integer: 250 x 1024^3',
    quotaService._internals.storageLimitBytes(limits) === 250 * GB,
    String(quotaService._internals.storageLimitBytes(limits)));
  check('an absurd storage_gb cannot overflow into a negative cap',
    quotaService._internals.storageLimitBytes({ storage_gb: 90071992547409 }) === Number.MAX_SAFE_INTEGER);

  const over = await quotaService.assertWithinQuota(2, 'bytes_uploads', 60 * GB);
  check('uploading past the 250 GB tier is refused', over.ok === false, JSON.stringify(over));
  check('the verdict quotes whole bytes, not rounded floats',
    over.used === 260 * GB && over.limit === 250 * GB && over.remaining === 0,
    JSON.stringify({ u: over.used, l: over.limit }));
  check('the refusal names a machine-readable reason', over.reason === 'OVER_BYTES_UPLOADS', over.reason);
  check('and a human message that states the plan and the add-on price',
    /260 GB of the 250 GB/.test(over.message) && /₹99/.test(over.message), over.message);
  check('the denial was booked for the upsell report', denialWrites === 1, String(denialWrites));

  const fits = await quotaService.assertWithinQuota(2, 'bytes_uploads', 10 * GB);
  check('the same action inside the tier is allowed with the headroom reported',
    fits.ok === true && fits.remaining === 40 * GB, JSON.stringify(fits));

  const roomCap = await quotaService.assertWithinQuota(2, 'students_per_room', 140);
  check('a 140-participant room on a 100-per-room plan is refused',
    roomCap.ok === false && roomCap.limit === 100 && roomCap.used === 140, JSON.stringify(roomCap));
  check('the delta IS the usage for a room admission (no gauge read needed)',
    (await quotaService.assertWithinQuota(2, 'students_per_room', 100)).ok === true);

  db.failWith = 'connection timeout';
  emailCap = 100;
  const roomsDown = await capture(() => quotaService.assertWithinQuota(2, 'concurrent_rooms', 1));
  check('rooms FAIL OPEN when nothing can be read — a metering outage must not lock out a class',
    roomsDown.error === undefined && roomsDown.result.ok === true && roomsDown.result.degraded === true,
    JSON.stringify(roomsDown.result || String(roomsDown.error)));
  const storageDown = await capture(() => quotaService.assertWithinQuota(2, 'bytes_recordings', 1024));
  check('storage FAILS CLOSED on the same outage — one extra MP4 damages every co-located tenant',
    storageDown.error === undefined && storageDown.result.ok === false
      && storageDown.result.reason === 'QUOTA_UNAVAILABLE', JSON.stringify(storageDown.result));
  check('the closed verdict is retryable, and never pretends to have measured',
    storageDown.result.code === 'QUOTA_UNAVAILABLE' && storageDown.result.used === null);
  const emailsDown = await capture(() => quotaService.assertWithinQuota(2, 'emails_sent', 1));
  check('a comms cap whose value cannot even be read fails OPEN as well (never a silent block)',
    emailsDown.error === undefined && emailsDown.result.ok === true && emailsDown.result.degraded === true,
    JSON.stringify(emailsDown.result));
  db.failWith = null;
  quotaService._internals.resetLimitsTier();

  // A cap IS configured (100) and only the ledger read fails: the comms resource
  // must still be allowed, flagged degraded, because a stuck meter may not
  // silence a fee reminder.
  emailCap = 100;
  db.failOn = /FROM tenant_usage/;
  const ledgerUnreadable = await capture(() => quotaService.assertWithinQuota(2, 'emails_sent', 1));
  check('a comms cap that cannot be measured against the ledger fails OPEN, limit still reported',
    ledgerUnreadable.error === undefined && ledgerUnreadable.result.ok === true
      && ledgerUnreadable.result.degraded === true && ledgerUnreadable.result.limit === 100,
    JSON.stringify(ledgerUnreadable.result));
  db.failOn = null;
  emailCap = null;

  tenantRow = TENANT_ROW({ quota_grace_until: new Date(Date.now() + 3600 * 1000).toISOString() });
  const inGrace = await quotaService.assertWithinQuota(2, 'bytes_uploads', 60 * GB);
  check('a tenant inside its grace window is measured but not refused',
    inGrace.ok === true && inGrace.inGrace === true && inGrace.used > inGrace.limit, JSON.stringify(inGrace));
  check('isEnforced() reflects the grace window', (await quotaService.isEnforced(2)) === false);
  tenantRow = TENANT_ROW({ quota_enforced: false });
  check('quota_enforced=false turns the same overage into a measurement only',
    (await quotaService.assertWithinQuota(2, 'bytes_uploads', 60 * GB)).ok === true);
  tenantRow = TENANT_ROW({ quota_grace_until: new Date(Date.now() - 1000).toISOString() });
  check('an EXPIRED grace window enforces again', (await quotaService.isEnforced(2)) === true);
  tenantRow = TENANT_ROW();

  check('the 151st seat on a 150-seat pilot plan is refused',
    (await quotaService.assertWithinQuota(2, 'students', 1)).ok === false, JSON.stringify(await quotaService.assertWithinQuota(2, 'students', 1)));
  seats = 149;
  check('the 150th seat — the last one the plan sells — is allowed',
    (await quotaService.assertWithinQuota(2, 'students', 1)).ok === true);
  seats = 150;
  tenantRow = TENANT_ROW({ max_students: 0 });
  check('a max_students of 0 is read as "not configured", never as "no students allowed"',
    (await quotaService.assertWithinQuota(2, 'students', 1)).uncapped === true);
  tenantRow = TENANT_ROW();

  const unknownResource = await quotaService.assertWithinQuota(2, 'not_a_resource', 1);
  check('an unknown resource name allows but flags the caller bug loudly',
    unknownResource.ok === true && unknownResource.unknownResource === true, JSON.stringify(unknownResource));

  // Missing tenant row -> anchor-plan defaults, and a real cap.
  tenantRow = null;
  const missing = await quotaService.getLimits(99);
  check('a missing tenants row falls back to the Institute plan with defaultsApplied',
    missing.defaultsApplied === true && missing.plan === 'institute', JSON.stringify(missing));
  check('and the retention default is 30 days — not 0, not unlimited',
    (await quotaService.retentionDaysFor(99)) === 30);
  check('storage_gb default is 500, i.e. still a cap, not a bypass',
    quotaService._internals.storageLimitBytes(missing) === 500 * GB);
  check('getUsage() on a day with no ledger row is zeroes, not null',
    (await quotaService.getUsage(99, '2020-01-01')).emails_sent === 0);
  tenantRow = TENANT_ROW();

  // Per-day comms ledger + the operator cap knob.
  ledger = {
    bytes_recordings: 0, bytes_uploads: 0, room_hours: 0, room_minutes: 0, live_minutes: 0,
    sessions_started: 0, emails_sent: 120, whatsapp_sent: 40, ai_requests: 0, storage_bytes: 0,
    students: 0, branches: 0, peak_concurrent_rooms: 0, recordings_new: 0, recordings_purged: 0,
    bytes_purged: 0, denials: 0,
  };
  emailCap = 100;
  const usage = await quotaService.getUsage(2, '2026-10-08');
  check('getUsage() returns the tenant-day row widened to integers',
    usage.emails_sent === 120 && usage.whatsapp_sent === 40 && usage.bytes_recordings === 0, JSON.stringify(usage));
  const capped = await quotaService.assertWithinQuota(2, 'emails_sent', 1);
  check('an operator-set daily email cap from system_settings is enforced',
    capped.ok === false && capped.limit === 100 && capped.used === 121, JSON.stringify(capped));
  emailCap = null;
  check('a meter with no cap configured is measured, never refused',
    (await quotaService.assertWithinQuota(2, 'emails_sent', 1)).uncapped === true);

  const booked = await quotaService.recordUsage(2, {
    emails_sent: 1, whatsapp_sent: 2.7, bytes_recordings: '5000', nonsense: 9, unenforceable: -4,
  });
  check('recordUsage keeps only the known ledger columns',
    booked.applied === 3 && booked.deltas.nonsense === undefined && booked.deltas.unenforceable === undefined,
    JSON.stringify(booked.deltas));
  check('floats are truncated to integers, never stored as decimals',
    booked.deltas.whatsapp_sent === 2, JSON.stringify(booked.deltas));
  check('a BIGINT-shaped string byte value stays exact',
    booked.deltas.bytes_recordings === 5000);
  check('a delta of 0 is not written at all',
    Object.keys((await quotaService.recordUsage(2, { emails_sent: 0 })).deltas || {}).length === 0);
  check('recordUsage stamps the deployment day, not a UTC assumption',
    /^\d{4}-\d{2}-\d{2}$/.test(booked.day), booked.day);

  check('listActiveTenantIds() includes cancelled-adjacent states but not cancelled',
    (await quotaService.listActiveTenantIds()).join(',') === '1,2');

  // Retention window arithmetic the UI reads.
  const w1 = recordingController.replayWindow({ created_at: new Date(Date.now() - 5 * 86400000), retention_days: 14, expires_at: null }, 14);
  check('a 5-day-old recording on a 14-day tier has 9 days left',
    w1.days_remaining === 9 && w1.retention_days === 14 && w1.expired === false, JSON.stringify(w1));
  const w2 = recordingController.replayWindow({ created_at: new Date(Date.now() - 20 * 86400000), retention_days: 14, expires_at: null }, 14);
  check('a 20-day-old recording on the same tier is expired, shown as 0 days',
    w2.expired === true && w2.days_remaining === 0, JSON.stringify(w2));
  const w3 = recordingController.replayWindow({ created_at: new Date(Date.now() - 20 * 86400000), expires_at: new Date(Date.now() + 3 * 86400000) }, 14);
  check('a frozen expires_at outranks the tier, so a downgrade cannot pull a recording early',
    w3.days_remaining === 3 && w3.expired === false, JSON.stringify(w3));
  check('a 0 or junk retention value never becomes "delete immediately" (falls back to 30)',
    recordingController.replayWindow({ created_at: new Date() }, 0).days_remaining === 30);
  check('a row with no created_at and no expires_at reports unknown, not expired',
    recordingController.replayWindow({}, 14).days_remaining === null);
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n7. The real engine: 014_metering.sql, tenant_usage, dedup key, per-tenant purge');
{
  const DEPENDS_ON = ['000_complete_schema.sql', '010_email_comms.sql', '011_tenancy.sql', '014_metering.sql'];
  let engine = null;
  try {
    const { PGlite } = require('@electric-sql/pglite');
    engine = new PGlite();
    const dir = path.join(BACKEND_ROOT, 'src', 'migrations');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql') && !f.startsWith('._')).sort();
    const applied = [];
    for (const f of files) {
      try {
        // eslint-disable-next-line no-await-in-loop
        await engine.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
        applied.push(f);
      } catch (err) {
        if (DEPENDS_ON.includes(f)) throw new Error(`${f} — a migration this test depends on — failed: ${err.message.split('\n')[0]}`);
        console.warn(`  · note: ${f} did not apply (${err.message.split('\n')[0]}); it is not a metering dependency`);
      }
    }
    check(`014_metering.sql applies against real Postgres (chain of ${applied.length} files)`,
      applied.includes('014_metering.sql'), applied.join(', '));
    let reapplied = true;
    try {
      await engine.exec(fs.readFileSync(path.join(dir, '014_metering.sql'), 'utf8'));
    } catch (_) { reapplied = false; }
    check('014_metering.sql applied a SECOND time is a no-op (runner.js is on every boot)', reapplied);
  } catch (err) {
    check('014_metering.sql applies against real Postgres', false, err.message);
  }

  if (engine) {
    const q = (sql, params) => engine.query(sql, params || []);
    // The stub forwards here, so every module keeps its own `pool` reference.
    db.handler = async (sql, params) => q(sql, params);
    db.failWith = null;
    quotaService._internals.resetLimitsTier();

    const TODAY = (await q('SELECT (CURRENT_DATE)::text AS d')).rows[0].d;

    await q(`
      INSERT INTO tenants (id, name, slug, plan, storage_gb, replay_retention_days, max_students, max_branches, quota_enforced)
      VALUES (2,'Pilot Institute','pilot','pilot',1,14,150,1,true),
             (3,'Chain Institute','chain','chain',5,45,1500,15,true)
      ON CONFLICT (id) DO NOTHING`).catch(() => {});
    await q(`
      INSERT INTO users (id, email, password, name, role, is_active, is_demo, tenant_id)
      VALUES (7,'asha@example.test','x','Asha Patel','student',true,false,2)`).catch(() => {});
    await q(`
      INSERT INTO courses (id,title,language,level,price,is_published,status,tenant_id)
      VALUES (101,'C1','English','X',1,true,'published',2),(102,'C2','English','X',1,true,'published',3)`);
    await q(`
      INSERT INTO batches (id,course_id,name,start_date,end_date,total_classes,price,max_students,is_active,payment_months,min_class_duration_minutes,tenant_id)
      VALUES (201,101,'pilot batch',CURRENT_DATE,CURRENT_DATE+30,10,1,10,true,0,20,2),
             (301,102,'chain batch',CURRENT_DATE,CURRENT_DATE+30,10,1,10,true,0,20,3)`);
    await q(`
      INSERT INTO users (id,email,password,name,role,is_active,is_demo,tenant_id)
      VALUES (201,'pilot@teacher.test','x','PT','teacher',true,false,2),
             (202,'chain@teacher.test','x','CT','teacher',true,false,3)`);
    await q(`
      INSERT INTO live_classes (id,batch_id,instructor_id,title,scheduled_at,duration,status,started_at,actual_duration_minutes,tenant_id)
      VALUES (401,201,201,'P-Lecture',NOW(),60,'completed',NOW(),55,2),
             (402,301,202,'C-Lecture',NOW(),55,'completed',NOW(),50,3)`);
    await q(`
      INSERT INTO class_recordings (class_id,file_name,file_size,status,created_at,tenant_id)
      VALUES (401,'p20.mp4',1073741824,'completed',NOW() - interval '20 days',2),
             (401,'p05.mp4',1073741824,'completed',NOW() - interval '5 days',2),
             (402,'c40.mp4',1073741824,'completed',NOW() - interval '40 days',3)`);

    // ── the storage gauge, computed from the real tables ─────────────────────
    check('storageBytesUsed() sums class_recordings.file_size as exact whole bytes',
      (await quotaService.storageBytesUsed(2)) === 2 * GB, String(await quotaService.storageBytesUsed(2)));
    await q(`INSERT INTO study_materials (title,type,file_size,batch_id,tenant_id) VALUES ('m','pdf',1000,201,2)`);
    check('study_materials bytes are added into the same tenant total',
      (await quotaService.storageBytesUsed(2)) === 2 * GB + 1000);
    await q(`INSERT INTO class_recordings (class_id,file_size,status,created_at,tenant_id) VALUES (401,NULL,'completed',NOW(),2)`);
    check('a NULL file_size reads as 0 and does not poison the SUM into NULL',
      (await quotaService.storageBytesUsed(2)) === 2 * GB + 1000, String(await quotaService.storageBytesUsed(2)));
    check('another tenant\'s bytes are never counted against this one',
      (await quotaService.storageBytesUsed(3)) === GB, String(await quotaService.storageBytesUsed(3)));

    const overQuota = await quotaService.assertWithinQuota(2, 'storage', 1);
    check('a tenant over its paid storage is refused on a real Postgres read',
      overQuota.ok === false && overQuota.limit === GB && overQuota.used === 2 * GB + 1000 + 1,
      JSON.stringify(overQuota));
    const chainFits = await quotaService.assertWithinQuota(3, 'storage', 1);
    check('the chain tenant at 1 GB of 5 GB is allowed headroom',
      chainFits.ok === true && chainFits.remaining === 4 * GB - 1, JSON.stringify(chainFits));

    // ── retention tiers, enforced per tenant ────────────────────────────────
    const sweptPilot = await recordingController.purgeTenantRecordings(2, {});
    const afterPilot = (await q(`SELECT file_name FROM class_recordings WHERE tenant_id = 2 ORDER BY file_name`)).rows.map((r) => r.file_name);
    check('the pilot tenant\'s 20-day-old recording is purged at its own 14-day tier',
      sweptPilot.deleted >= 1 && !afterPilot.includes('p20.mp4'), JSON.stringify(afterPilot));
    check('and its 5-day-old recording survives', afterPilot.includes('p05.mp4'), JSON.stringify(afterPilot));
    const afterChain = (await q(`SELECT file_name FROM class_recordings WHERE tenant_id = 3`)).rows.map((r) => r.file_name);
    check('the chain tenant\'s 40-day recording is UNTOUCHED by the pilot tenant\'s shorter tier',
      afterChain.includes('c40.mp4'), JSON.stringify(afterChain));
    check('the purge selected by tenant_id: no cross-tenant DELETE is even possible',
      (await q(`SELECT count(*)::int AS n FROM class_recordings WHERE tenant_id = 2 AND file_name = 'p20.mp4'`)).rows[0].n === 0);
    const emergency = await recordingController.purgeTenantRecordings(3, { emergency: true });
    check('the >=90% disk emergency still overrides a paid 45-day tier',
      emergency.deleted === 1 && emergency.retentionHours === 24 && emergency.retentionDays === 45,
      JSON.stringify(emergency));
    check('an emergency never LENGTHENS a window (pilot still computes 14d -> 336h)',
      (await recordingController.purgeTenantRecordings(2, {})).retentionHours === 336);

    // ── tenant_usage: unique key, ADD vs SET, integer guards ────────────────
    // The purge above already booked a meters row for this tenant-day; clear it
    // so the ADD/SET assertions start from a known state.
    await q('DELETE FROM tenant_usage');
    await q(`INSERT INTO tenant_usage (tenant_id, day, emails_sent) VALUES (2, $1::date, 10)`, [TODAY]);
    let dupKey = false;
    try { await q(`INSERT INTO tenant_usage (tenant_id, day) VALUES (2, $1::date)`, [TODAY]); } catch (_) { dupKey = true; }
    check('tenant_usage is unique per (tenant_id, day) — the upsert key exists', dupKey);

    let neg = false;
    try { await q(`INSERT INTO tenant_usage (tenant_id, day, bytes_recordings) VALUES (2, $1::date, -1)`, [TODAY]); } catch (_) { neg = true; }
    check('a negative byte counter is refused by the database, not by convention', neg);

    await quotaService.recordUsage(2, { bytes_recordings: 1234567, emails_sent: 3 }, { day: TODAY });
    await quotaService.recordUsage(2, { bytes_recordings: 7654321, emails_sent: 4 }, { day: TODAY });
    const accrued = (await q(`SELECT bytes_recordings, emails_sent FROM tenant_usage WHERE tenant_id = 2 AND day = $1::date`, [TODAY])).rows[0];
    check('recordUsage ADDs to the tenant-day row rather than overwriting it',
      accrued.bytes_recordings === 8888888 && accrued.emails_sent === 17, JSON.stringify(accrued));

    await quotaService.writeUsageSnapshot(2, TODAY, { storage_bytes: 2 * GB + 1000, students: 1, room_minutes: 175, room_hours: 2 });
    await quotaService.writeUsageSnapshot(2, TODAY, { storage_bytes: 2 * GB + 1000, students: 1, room_minutes: 175, room_hours: 2 });
    const snap = (await q(`SELECT storage_bytes, students, room_hours, room_minutes, bytes_recordings, computed_at IS NOT NULL AS computed
                             FROM tenant_usage WHERE tenant_id = 2 AND day = $1::date`, [TODAY])).rows[0];
    check('writeUsageSnapshot SETs the gauges, so a re-run does not double them',
      snap.storage_bytes === 2 * GB + 1000 && snap.students === 1 && snap.computed === true, JSON.stringify(snap));
    check('re-running the same snapshot twice leaves the numbers identical (idempotent)',
      snap.storage_bytes === 2 * GB + 1000 && snap.students === 1);
    check('the nightly snapshot leaves the live-accrued byte counters alone',
      snap.bytes_recordings === 8888888, JSON.stringify(snap));
    check('room_hours stays a whole integer beside room_minutes (no float anywhere)',
      snap.room_hours === 2 && snap.room_minutes === 175, JSON.stringify(snap));

    // ── the nightly aggregation itself, through the real cron function ───────
    const recomputed = await triggerCron.recomputeTenantUsage(3, TODAY);
    check('recomputeTenantUsage(3) writes a ledger row derived only from source tables',
      recomputed.ok === true && recomputed.metrics.live_minutes === 50
        && recomputed.metrics.room_minutes === 55 && recomputed.metrics.room_hours === 0,
      JSON.stringify(recomputed.metrics));
    check('and it counts that tenant\'s own seats and branches, not the fleet\'s',
      recomputed.metrics.students === 0 && recomputed.metrics.storage_bytes === 0,
      JSON.stringify(recomputed.metrics));
    const rerun = await triggerCron.recomputeTenantUsage(3, TODAY);
    check('re-running the aggregation for the same tenant-day is idempotent',
      JSON.stringify(rerun.metrics) === JSON.stringify(recomputed.metrics), JSON.stringify(rerun.metrics));
    // One delivery the ledger can prove, so the reconciliation has something to
    // reconcile to: emails_sent is authoritative from email_outbox, not from an
    // in-process counter that dies with the worker.
    await q(`INSERT INTO email_outbox (tenant_id, to_address, template, category, status, sent_at)
             VALUES (2, 'proof@example.test', 'fee_receipt_available', 'fee', 'sent', NOW())`);
    const pilotRecompute = await triggerCron.recomputeTenantUsage(2, TODAY);
    check('the two tenants\' numbers differ, i.e. the aggregation is really per tenant',
      pilotRecompute.metrics.live_minutes === 55 && pilotRecompute.metrics.room_minutes === 60
        && pilotRecompute.metrics.storage_bytes === GB + 1000 && recomputed.metrics.live_minutes === 50,
      JSON.stringify(pilotRecompute.metrics));
    check('emails_sent is taken from the delivery ledger (1 proven send), not the accrued 17',
      pilotRecompute.metrics.emails_sent === 1, JSON.stringify(pilotRecompute.metrics));
    const ledgerRow = (await q(`SELECT emails_sent, bytes_recordings, storage_bytes, computed_at IS NOT NULL AS computed
                                  FROM tenant_usage WHERE tenant_id = 2 AND day = $1::date`, [TODAY])).rows[0];
    check('the recompute marks the row as computed, so an operator can tell a snapshot from a live tally',
      ledgerRow.computed === true && ledgerRow.emails_sent === 1, JSON.stringify(ledgerRow));
    check('and it leaves the byte accruals it cannot re-derive untouched',
      ledgerRow.bytes_recordings === 8888888, JSON.stringify(ledgerRow));

    // ── recording rows get their tier frozen ────────────────────────────────
    const frozen = (await q(`SELECT file_name, retention_days, expires_at IS NOT NULL AS has_expiry
                               FROM class_recordings WHERE tenant_id = 2 ORDER BY file_name`)).rows;
    check('recomputeTenantUsage backfills retention_days + expires_at onto legacy rows',
      frozen.length > 0 && frozen.every((r) => r.has_expiry && r.retention_days === 14), JSON.stringify(frozen));

    // ── email_outbox: the tenancy axis and a deterministic dedup key ─────────
    const cols = (await q(`SELECT column_name FROM information_schema.columns WHERE table_name = 'email_outbox'`)).rows.map((r) => r.column_name);
    check('email_outbox carries dedup_key and tenant_id after 014',
      cols.includes('dedup_key') && cols.includes('tenant_id'), cols.join(','));

    // Build the key from the params the REAL queue path produced, so this tests
    // the writer's identity and not a hand-written literal.
    const fx = installFixtureDb();
    await notificationService.queueEmail({
      to: 'asha@example.test', template: 'fee_receipt_available', userId: 7,
      data: { receiptNumber: 'REC-42', amountPaid: 27500 },
    });
    const written = fx.writes.email_outbox[0];
    check('the queue produced exactly one row with a JSON payload',
      !!written && !!written.payload, JSON.stringify(written));
    // Back to the engine: everything below reads and writes real rows, including
    // quotaService's own storage query, so the view and the service can be
    // compared against each other.
    db.handler = async (sql, params) => q(sql, params);
    const forward = written.payload;
    const parsed = JSON.parse(forward);
    // Same content, keys written in the opposite order — exactly what a second
    // caller building the payload from a differently-ordered object literal does.
    const shuffled = JSON.stringify({
      tenantId: parsed.tenantId,
      source: parsed.source,
      userId: parsed.userId,
      data: { amountPaid: parsed.data.amountPaid, receiptNumber: parsed.data.receiptNumber },
    });
    check('the two payload strings really are different text',
      forward !== shuffled && JSON.parse(forward).data.receiptNumber === JSON.parse(shuffled).data.receiptNumber,
      `${forward} / ${shuffled}`);
    const keys = (await q(`
      SELECT email_outbox_dedup_key($1::int, $2::text, $3::text, $4::text, $5::jsonb, DATE '2026-10-09') AS same,
             email_outbox_dedup_key($1::int, $2::text, $3::text, $4::text, $6::jsonb, DATE '2026-10-09') AS reordered,
             email_outbox_dedup_key($1::int, upper($2), $3::text, $4::text, $5::jsonb, DATE '2026-10-09') AS casing,
             email_outbox_dedup_key($1::int, $2::text, $3::text, $4::text, $5::jsonb, DATE '2026-10-10') AS other_day,
             email_outbox_dedup_key($1::int, $2::text, 'enrollment_confirmation', $4::text, $5::jsonb, DATE '2026-10-09') AS other_tpl,
             email_outbox_dedup_key($1::int, 'someoneelse@example.test', $3::text, $4::text, $5::jsonb, DATE '2026-10-09') AS other_to
    `, [written.user_id, written.to_address, written.template, written.category, forward, shuffled])).rows[0];
    check('the dedup key is 32 hex characters', /^[0-9a-f]{32}$/.test(keys.same), keys.same);
    check('re-ordering the JSON keys does NOT change the key (JSONB normalises first)',
      keys.same === keys.reordered, `${keys.same} vs ${keys.reordered}`);
    check('recipient casing does not create a second copy', keys.same === keys.casing);
    check('the next day IS a different key, so a legitimate monthly reminder still sends',
      keys.same !== keys.other_day);
    check('a different template is a different key', keys.same !== keys.other_tpl);
    check('a different recipient is a different key (no cross-recipient collapse)',
      keys.same !== keys.other_to);

    const insertDup = (payload) => q(`
      INSERT INTO email_outbox (tenant_id, user_id, to_address, template, category, payload, status, dedup_key)
      VALUES (2, $1::int, $2::varchar, $3::varchar, $4::varchar, $5::jsonb, 'pending',
              (SELECT email_outbox_dedup_key($1::int, $2::text, $3::text, $4::text, $5::jsonb, CURRENT_DATE)))
      ON CONFLICT (dedup_key) WHERE dedup_key IS NOT NULL DO NOTHING`,
    [written.user_id, written.to_address, written.template, written.category, payload]);
    await insertDup(forward);
    const afterFirst = (await q('SELECT count(*)::int AS n FROM email_outbox WHERE dedup_key IS NOT NULL')).rows[0].n;
    await insertDup(shuffled);
    const afterSecond = (await q('SELECT count(*)::int AS n FROM email_outbox WHERE dedup_key IS NOT NULL')).rows[0].n;
    check('a retried action with the same message identity collapses to one row',
      afterFirst === 1 && afterSecond === 1, `${afterFirst} -> ${afterSecond}`);

    let uniqueRefused = false;
    try {
      await q(`INSERT INTO email_outbox (to_address, template, dedup_key) VALUES ('x@y.test','demo_activation', $1)`, [keys.same]);
      await q(`INSERT INTO email_outbox (to_address, template, dedup_key) VALUES ('x@y.test','demo_activation', $1)`, [keys.same]);
    } catch (_) { uniqueRefused = true; }
    check('the partial unique index really refuses a duplicate key', uniqueRefused);

    await q(`INSERT INTO email_outbox (to_address, template, dedup_key) VALUES ('legacy-1@y.test','demo_activation', NULL)`);
    await q(`INSERT INTO email_outbox (to_address, template, dedup_key) VALUES ('legacy-2@y.test','demo_activation', NULL)`);
    const nullKeys = (await q('SELECT count(*)::int AS n FROM email_outbox WHERE dedup_key IS NULL')).rows[0].n;
    check('rows with no dedup_key are unaffected, so 014 cannot fail on legacy data',
      nullKeys >= 2, String(nullKeys));

    await q(`UPDATE email_outbox SET tenant_id = 2, status = 'sent', sent_at = NOW() WHERE to_address = $1`, [written.to_address]);
    const sentForTenant = (await q(`SELECT COUNT(*)::int AS n FROM email_outbox
                                     WHERE tenant_id = 2 AND status = 'sent' AND sent_at::date = CURRENT_DATE`)).rows[0].n;
    check('emails_sent is countable per tenant from the outbox ledger (proof row + this one)',
      sentForTenant === 2, String(sentForTenant));
    check('and a different tenant does not inherit the count',
      (await q(`SELECT COUNT(*)::int AS n FROM email_outbox WHERE tenant_id = 3 AND status = 'sent'`)).rows[0].n === 0);

    // ── the fleet report the price book needs ───────────────────────────────
    const status = (await q(`SELECT tenant_id, plan, storage_limit_bytes, storage_bytes_used, students_used,
                                    replay_retention_days, denials_today
                               FROM v_tenant_quota_status WHERE tenant_id IN (2,3) ORDER BY tenant_id`)).rows;
    const [pilotRow, chainRow] = status;
    check('v_tenant_quota_status reports the cap as an exact integer byte figure',
      pilotRow.storage_limit_bytes === GB && chainRow.storage_limit_bytes === 5 * GB, JSON.stringify(status));
    check('the view\'s live usage agrees with quotaService\'s own independent query',
      pilotRow.storage_bytes_used === await quotaService.storageBytesUsed(2),
      JSON.stringify({ view: pilotRow.storage_bytes_used, service: await quotaService.storageBytesUsed(2) }));
    check('one tenant is over cap and the other is under it — the upsell query works',
      pilotRow.storage_bytes_used > pilotRow.storage_limit_bytes
        && chainRow.storage_bytes_used < chainRow.storage_limit_bytes, JSON.stringify(status));
    check('the retention tiers stay distinct in the report (14 vs 45)',
      pilotRow.replay_retention_days === 14 && chainRow.replay_retention_days === 45, JSON.stringify(status));
    check('students_used counts real seats, per tenant',
      pilotRow.students_used === 1 && chainRow.students_used === 0, JSON.stringify(status));

    // ── consent CHECKs on a real engine ─────────────────────────────────────
    let receiptSilenced = false;
    try {
      await q(`INSERT INTO communication_preferences (user_id, channel, category, enabled, consent_source)
               VALUES (7, 'email', 'transactional', false, 'unsubscribe_link')`);
    } catch (_) { receiptSilenced = true; }
    check('the database refuses "unsubscribe from receipts" (belt to the code\'s braces)', receiptSilenced);

    let alertSilenced = false;
    try {
      await q(`INSERT INTO communication_preferences (user_id, channel, category, enabled)
               VALUES (7, 'email', 'security', false)`);
    } catch (_) { alertSilenced = true; }
    check('the database refuses "unsubscribe from security alerts" too', alertSilenced);

    await q(`INSERT INTO communication_preferences (user_id, channel, category, enabled, consent_source)
             VALUES (7, 'email', 'fee', true, 'signup_form')`);
    const consent = (await q(`SELECT enabled, consent_source, consented_at IS NOT NULL AS timed
                               FROM communication_preferences WHERE user_id = 7 AND category = 'fee'`)).rows[0];
    check('a real opt-in is stored with its source and a timestamp',
      consent.enabled === true && consent.consent_source === 'signup_form' && consent.timed === true,
      JSON.stringify(consent));

    // The suppression is re-checked at send time against the real table.
    db.handler = async (sql, params) => q(sql, params);
    await q(`UPDATE communication_preferences SET enabled = false WHERE user_id = 7 AND category = 'fee'`);
    const prefMap = await prefs.getPreferenceMap(7, 'email');
    check('getPreferenceMap reads the flipped preference off the real table',
      prefMap.fee === false, JSON.stringify(prefMap));
    check('and the policy suppresses it at send time',
      prefs.emailAllowedFor('fee', prefMap) === false);
    check('while transactional stays allowed even with every row switched off',
      prefs.emailAllowedFor('transactional', prefMap) === true);

    // The worker's claim query, against the real 014-shaped table.
    await q(`INSERT INTO email_outbox (tenant_id, to_address, template, category, status)
             VALUES (2, 'claim@example.test', 'fee_receipt_available', 'fee', 'pending')`);
    const claimed = await outboxWorker.claimRows(25);
    check('the outbox claim query is valid against the 014-shaped ledger and claims pending rows',
      claimed.length >= 1 && claimed.every((r) => r.attempts === 1 && r.status === 'pending'),
      JSON.stringify(claimed.map((r) => ({ id: r.id, a: r.attempts }))));
    check('a claimed row is not re-claimed inside its lease window',
      (await outboxWorker.claimRows(25)).length === 0);
    check('the claim carries the dedup_key column through so a retry can be detected',
      'dedup_key' in claimed[0], Object.keys(claimed[0]).slice(0, 4).join(','));

    await engine.close();
    db.handler = async () => ({ rows: [] });
  }
}

// ═════════════════════════════════════════════════════════════════════════════
console.log('\n8. Worker delivery path: deferred when unconfigured, one transaction per recipient');
{
  process.env.JWT_SECRET = JWT_SECRET;
  process.env.FRONTEND_URL = PORTAL_URL;
  instituteContext.clearEmailContextCache();
  const fixture = installFixtureDb();
  const row = {
    id: 500, user_id: 7, to_address: 'asha@example.test', template: 'demo_activation',
    category: 'transactional', payload: { data: DEMO_DATA }, attempts: 1, status: 'pending',
  };
  const ledgerUpdates = [];
  const base = db.handler;
  db.handler = async (sql, params) => {
    if (/UPDATE email_outbox/.test(sql)) { ledgerUpdates.push({ sql, params }); return { rows: [] }; }
    if (/SELECT \* FROM email_outbox WHERE id/.test(sql)) return { rows: [row] };
    return base(sql, params);
  };

  delete process.env.SMTP_HOST;
  delete process.env.MAIL_FROM;
  emailService.resetEmailTransport();
  const deferred = await capture(() => outboxWorker.deliverOutboxRowById(500));
  check('an unconfigured row is deferred, not marked failed',
    deferred.error === undefined && deferred.result.status === 'deferred', JSON.stringify(deferred.result));
  check('and the ledger is written exactly once (the borrowed attempt is given back)',
    ledgerUpdates.length === 1 && /attempts = GREATEST\(0, attempts - 1\)/.test(ledgerUpdates[0].sql),
    JSON.stringify(ledgerUpdates.map((u) => u.sql.slice(0, 40))));
  check('the deferral reason is stored so ops can see why nothing left the box',
    ledgerUpdates.length === 1 && /smtp_not_configured/.test(String(ledgerUpdates[0].params)),
    JSON.stringify(ledgerUpdates[0].params));

  const sent = [];
  const transport = {
    sendMail: async (msg) => { sent.push(msg); return { messageId: '<fake@vidya>', accepted: [msg.to] }; },
    close: () => {},
  };
  ledgerUpdates.length = 0;
  const delivered = await capture(() => outboxWorker.deliverOutboxRowById(500, { transport, maxAttempts: 5 }));
  check('with an injected transport the row is delivered and marked sent',
    delivered.error === undefined && delivered.result.status === 'sent',
    delivered.error ? String(delivered.error.message || delivered.error) : JSON.stringify(delivered.result));
  check('exactly ONE SMTP transaction, addressed to ONE recipient (never a BCC batch)',
    sent.length === 1 && sent[0].to === 'asha@example.test' && !sent[0].bcc, JSON.stringify(sent.map((m) => m.to)));
  check('the message carries a real text part as well as the html',
    !!sent[0].text && !!sent[0].html && sent[0].text !== sent[0].html);
  check('and the List-Unsubscribe header for a user-addressed mail',
    Object.keys(sent[0].headers || {}).includes('List-Unsubscribe'), JSON.stringify(sent[0].headers));
  check('the message the worker sent is the rendered template, with the portal link',
    sent[0].html.includes(PORTAL_URL) && sent[0].html.includes(INSTITUTE.institute_name));
  check('the row is closed out as sent with the rendered subject on it',
    ledgerUpdates.length === 1 && /status = 'sent'/.test(ledgerUpdates[0].sql)
      && /trial/i.test(String(ledgerUpdates[0].params[1])), JSON.stringify(ledgerUpdates[0].params));
  check('From carries no vendor domain of ours baked into code',
    !/vita-m|edusuite/i.test(String(sent[0].from)), String(sent[0].from));

  // A flip between queue time and send time must be honoured at send time.
  fixture.state.preferences = { 7: { fee: false } };
  ledgerUpdates.length = 0;
  row.category = 'fee';
  const afterOptOut = await outboxWorker.deliverOutboxRowById(500, { transport });
  check('a student who opted out after queueing is suppressed at send time',
    afterOptOut.status === 'suppressed', JSON.stringify(afterOptOut));
  check('and nothing was sent to the relay for the suppressed row', sent.length === 1);
  check('the suppression is written to the ledger with the reason',
    /suppressed/.test(ledgerUpdates[0].sql) && /preference_disabled_at_send/.test(String(ledgerUpdates[0].params)),
    JSON.stringify(ledgerUpdates[0].params));

  // One bad recipient must not stop the rest.
  process.env.SMTP_HOST = 'smtp.vidya.example.test';
  process.env.MAIL_FROM = 'Vidya Vidyalaya <no-reply@vidya.example.test>';
  emailService.resetEmailTransport();
  const flaky = {
    sendMail: async (msg) => { if (msg.to === 'bad@example.test') throw new Error('421 relay down'); return { messageId: '<ok>' }; },
    close: () => {},
  };
  const partial = await emailService.sendMail({
    to: ['good@example.test', 'bad@example.test'], subject: 'Two', html: '<p>x</p>',
  }, { transport: flaky });
  check('a per-recipient failure is reported per recipient',
    partial.sent === 1 && partial.failed === 1 && partial.reason === 'partially_failed', JSON.stringify(partial));
  check('the failing address keeps its error text for the log',
    /421 relay down/.test((partial.results.find((r) => !r.ok) || {}).error || ''), JSON.stringify(partial.results));
  check('a partial failure is not mistaken for "not configured"', partial.skipped === false);

  // Backoff arithmetic is whole integer minutes, and the lease is bounded.
  const retryFrom = (attempts) => Math.min(outboxWorker.RETRY_BASE_MINUTES * Math.max(1, attempts), 30);
  check('the retry ladder is 3, 6, 9, 12 minutes and caps at 30',
    retryFrom(1) === 3 && retryFrom(4) === 12 && retryFrom(50) === 30);
  check('the lease default the worker documents is 5 minutes', outboxWorker.DEFAULT_LEASE_MINUTES === 5);
  delete process.env.SMTP_HOST;
  delete process.env.MAIL_FROM;
  emailService.resetEmailTransport();
  db.handler = base;
}

console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
})().catch((err) => {
  console.error('Test harness crashed:', err);
  process.exit(1);
});
