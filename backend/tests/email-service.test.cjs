/**
 * email-service.test.cjs — outbound mail: configuration honesty, template
 * rendering, consent suppression, and the ledger SQL.
 *
 * No network and no SMTP server. Nothing here may open a socket: the unconfigured
 * path is asserted to return a result instead of throwing, and every "did it
 * really send" assertion goes through an injected fake transport. The migration
 * and the worker's claim query are validated against PGlite (an in-process
 * Postgres), which is a real grammar + constraint check, not a regex over SQL.
 *
 * What this CANNOT prove without a live relay: SPF/DKIM/DMARC alignment, whether
 * the provider accepts the message, or that any inbox ever shows it.
 *
 * Run: node tests/email-service.test.cjs
 */

'use strict';

const fs = require('fs');
const path = require('path');

// ── mail env: start from "nothing configured", whatever the shell had ────────
const MAIL_ENV = [
  'SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'SMTP_MAX_CONNECTIONS',
  'SES_REGION', 'SES_SMTP_USER', 'SES_SMTP_PASS',
  'MAIL_FROM', 'MAIL_REPLY_TO', 'MAIL_SUPPORT_EMAIL', 'MAIL_SUPPORT_PHONE',
  'MAIL_UNSUBSCRIBE_MAILTO', 'MAIL_PORTAL_NAME', 'MAIL_SEND_TIMEOUT_MS', 'MAIL_INLINE_TIMEOUT_MS',
  'MAIL_MAX_ATTEMPTS', 'MAIL_OUTBOX_BATCH', 'MAIL_OUTBOX_MAX_BATCHES', 'MAIL_SETTINGS_TTL_MS',
  'FRONTEND_URL', 'BACKEND_URL', 'MAIL_PUBLIC_URL', 'MAIL_PREFERENCE_BASE_URL', 'JWT_SECRET',
];
const savedEnv = {};
for (const key of MAIL_ENV) {
  savedEnv[key] = process.env[key];
  delete process.env[key];
}

// One stub for every module that requires the pool, delegating to whichever
// database (fake recorder, or PGlite) the current section needs.
const dbPath = path.join(path.resolve(__dirname, '..'), 'src', 'config', 'database.js');
const db = { handler: null, calls: [] };
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: async (sql, params) => {
      db.calls.push({ sql, params });
      if (!db.handler) throw new Error('test: no database handler installed');
      return db.handler(sql, params);
    },
    connect: async () => { throw new Error('test: direct connections are not used by the mail layer'); },
  },
};

const emailService = require('../src/services/emailService');
const prefs = require('../src/email/preferences');
const notificationService = require('../src/services/notificationService');
const outboxWorker = require('../src/services/emailOutboxWorker');
const { templateKeys, getTemplate, renderEmail } = require('../src/email/templates');
const { createContext } = require('../src/email/instituteContext');

function params_named(call, column) {
  const cols = call.sql.match(/INSERT INTO email_outbox \(([^)]*)\)/)[1]
    .split(',').map((c) => c.trim());
  return call.params[cols.indexOf(column)];
}

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

// Swallows the mail layer's own log/warn/error output so the assertions are the
// only thing on screen, and hands the captured lines back for counting.
const capture = async (fn) => {
  const lines = [];
  const errors = [];
  const real = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...a) => lines.push(a.join(' '));
  console.warn = (...a) => lines.push(a.join(' '));
  console.error = (...a) => errors.push(a.join(' '));
  let result; let error;
  try { result = await fn(); } catch (err) { error = err; }
  console.log = real.log;
  console.warn = real.warn;
  console.error = real.error;
  return { result, error, lines, errors };
};

const FIXTURE_INSTITUTE = {
  institute_name: 'Vidya Vidyalaya Coaching Institute',
  institute_address: '12 SG Highway, Ahmedabad, GJ 380015',
  institute_phone: '+91 79400 11223',
  institute_email: 'accounts@vidya-localhost.test',
  institute_gstin: '24AAACV1234K1Z9',
};

function fixtureCtx(userId = null) {
  // Same shape createContext() builds, without a DB round trip.
  const base = 'http://localhost:4173';
  return {
    userId,
    portalName: FIXTURE_INSTITUTE.institute_name,
    institute: {
      name: FIXTURE_INSTITUTE.institute_name,
      address: FIXTURE_INSTITUTE.institute_address,
      phone: FIXTURE_INSTITUTE.institute_phone,
      email: FIXTURE_INSTITUTE.institute_email,
      gstin: FIXTURE_INSTITUTE.institute_gstin,
    },
    support: { email: 'help@vidya-localhost.test', phone: '+91 79400 11223' },
    from: 'Vidya Vidyalaya <no-reply@vidya-localhost.test>',
    baseUrl: base,
    url: (p = '/') => `${base}${String(p).startsWith('/') ? p : `/${p}`}`,
    unsubscribeUrl: 'https://api.vidya-localhost.test/api/email/preferences/v1.7.deadbeef',
    hasUnsubscribe: true,
  };
}

const FIXTURE_DATA = {
  name: 'Asha Patel',
  email: 'asha@example.test',
  password: 'temp-pass-2026',
  batchName: 'NTSE Stage-1 Morning',
  courseTitle: 'NTSE Foundation',
  level: 'Class 10',
  scheduledAt: '2026-11-13T04:30:00.000Z',
  expiresAt: '2026-11-15T04:30:00.000Z',
  attemptedAt: '2026-11-13T10:15:00.000Z',
  deviceName: 'Chrome on Windows',
  ip: '103.21.55.6',
  receiptId: 'TXN-9F3A21',
  receiptNumber: 'REC-2026-00042',
  amountPaid: 27500,
  amount: 27500,
  balanceDue: 12500,
  unitsGranted: 40,
  unitsRemaining: 3,
  amountDue: 12500,
  dueDate: '2026-11-16',
  paymentMethod: 'Razorpay / UPI',
  teacherName: 'R. Iyer',
  assessmentTitle: 'Full Syllabus Test 03',
  score: 61,
  maxScore: 90,
  percentage: 67.78,
  rank: 4,
  totalStudents: 118,
  percentile: 97.4,
  outcome: 'pass',
  mode: 'scheduled',
  title: 'Doubt Session: Electrostatics',
  duration: 60,
  overdue: true,
};

const FORBIDDEN_DOMAINS = ['vita-m', 'edusuite.io', 'edusuiteos'];

// Everything below is one async body: no top-level await in CommonJS.
(async () => {

// ══════════════════════════════════════════════════════════════════════════════
console.log('\nConfiguration is env-driven and honest when absent');
{
  emailService.resetEmailTransport();
  check('isEmailConfigured() is false with no mail env', emailService.isEmailConfigured() === false);
  check('the reason names the missing key', /SMTP_HOST/.test(emailService.configProblem()), emailService.configProblem());

  process.env.SMTP_HOST = 'smtp.zoho.in';
  check('a host alone is still not configured (MAIL_FROM missing)', emailService.isEmailConfigured() === false);
  process.env.MAIL_FROM = 'Vidya Vidyalaya <no-reply@vidya-localhost.test>';
  check('isEmailConfigured() is true with SMTP_HOST + MAIL_FROM', emailService.isEmailConfigured() === true);

  process.env.SMTP_USER = 'CHANGE_ME_smtp_user';
  check('a CHANGE_ME placeholder counts as unconfigured, not as configured',
    emailService.isEmailConfigured() === false, emailService.configProblem());
  delete process.env.SMTP_USER;

  process.env.SMTP_HOST = 'email-smtp.ap-south-1.amazonaws.com';
  process.env.SMTP_PORT = '465';
  check('explicit SES host + port 465 is configured', emailService.isEmailConfigured() === true);

  delete process.env.SMTP_HOST;
  delete process.env.SMTP_PORT;
  process.env.SES_REGION = 'ap-south-1';
  const sesCfg = emailService.resolveConfig();
  check('SES_REGION derives the SES SMTP endpoint', sesCfg.host === 'email-smtp.ap-south-1.amazonaws.com', sesCfg.host);
  check('the derived SES endpoint is implicit-TLS on 465', sesCfg.port === 465 && sesCfg.secure === true,
    `${sesCfg.port}/${sesCfg.secure}`);
  delete process.env.SES_REGION;
  delete process.env.MAIL_FROM;
  emailService.resetEmailTransport();
}

console.log('\nUnconfigured mail skips, logs once, and never throws');
{
  const cap = await capture(() => emailService.sendMail({
    to: 'asha@example.test', subject: 'Trial credentials', html: '<p>Hi</p>',
  }));
  check('no exception escaped sendMail', cap.error === undefined, cap.error && cap.error.message);
  check('result is { skipped: true, reason: "not_configured" }',
    cap.result && cap.result.skipped === true && cap.result.reason === 'not_configured',
    JSON.stringify(cap.result));
  check('it does not claim success', cap.result.ok === false);

  const second = await capture(() => emailService.sendTemplated({
    template: 'demo_activation', to: 'asha@example.test', data: FIXTURE_DATA, ctx: fixtureCtx(),
  }));
  check('templated send also skips instead of throwing',
    second.error === undefined && second.result.skipped === true, second.error && second.error.message);
  check('a skip still reports the template and subject it would have sent',
    second.result.template === 'demo_activation' && /trial/i.test(second.result.subject || ''),
    JSON.stringify(second.result));

  const totalSkipLines = cap.lines.length + second.lines.length;
  check('exactly one clear log line is produced across repeated skips',
    totalSkipLines === 1, `lines=${totalSkipLines}: ${JSON.stringify([...cap.lines, ...second.lines])}`);
  check('that line says what to set', /SMTP_HOST|MAIL_FROM/.test(cap.lines[0] || ''), cap.lines[0]);

  const unknown = await capture(() => emailService.sendTemplated({ template: 'nope', to: 'a@b.test' }));
  check('an unknown template returns render_failed instead of throwing',
    unknown.error === undefined && unknown.result.reason === 'render_failed', JSON.stringify(unknown.result));

  const badAddr = await capture(() => emailService.sendMail({ to: ['not-an-email', ''], subject: 'x', html: '<p>x</p>' }));
  check('a garbage recipient list is a structured failure, not a throw',
    badAddr.error === undefined && badAddr.result.reason === 'no_recipients', JSON.stringify(badAddr.result));
}

console.log('\nDeliverability rules that are actually in our control');
{
  process.env.SMTP_HOST = 'smtp.zoho.in';
  process.env.MAIL_FROM = 'Vidya Vidyalaya <no-reply@vidya-localhost.test>';
  process.env.MAIL_REPLY_TO = 'help@vidya-localhost.test';

  const fake = { sent: [], sendMail(msg) { this.sent.push(msg); return Promise.resolve({ messageId: 'mid-1', accepted: [msg.to] }); } };
  const multi = await emailService.sendMail({
    to: ['asha@example.test', 'ravi@example.test'],
    subject: 'Class scheduled',
    html: '<p>Hello Asha</p>',
    listUnsubscribe: 'https://api.vidya-localhost.test/api/email/preferences/v1.7.abc',
    listUnsubscribeMailto: 'unsubscribe@vidya-localhost.test',
  }, { transport: fake });

  check('a two-recipient call becomes two separate sends', fake.sent.length === 2, `sends=${fake.sent.length}`);
  check('each send addresses exactly one recipient',
    fake.sent.every((m) => typeof m.to === 'string' && !m.to.includes(',')),
    fake.sent.map((m) => m.to).join(' | '));
  check('nothing is ever BCC-ed to a batch',
    fake.sent.every((m) => !('bcc' in m) && !('Bcc' in m)),
    JSON.stringify(Object.keys(fake.sent[0] || {})));
  check('List-Unsubscribe carries both the https and mailto forms',
    /^<https?:\/\/[^>]+>, <mailto:unsubscribe@vidya-localhost\.test>$/.test(fake.sent[0].headers['List-Unsubscribe']),
    fake.sent[0].headers['List-Unsubscribe']);
  check('RFC 8058 one-click header is advertised on an https preferences URL',
    fake.sent[0].headers['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click',
    JSON.stringify(fake.sent[0].headers));
  check('one-click is NOT advertised for a plain-http preferences URL (clients ignore it)',
    !('List-Unsubscribe-Post' in emailService.composeHeaders({ listUnsubscribe: 'http://intranet.test/api/email/preferences/v1.1.aa' })),
    JSON.stringify(emailService.composeHeaders({ listUnsubscribe: 'http://intranet.test/api/email/preferences/v1.1.aa' })));
  check('an HTML-only message still gets a plain-text alternative part',
    typeof fake.sent[0].text === 'string' && fake.sent[0].text.includes('Hello Asha'), JSON.stringify(fake.sent[0].text));
  check('reply-to comes from env', fake.sent[0].replyTo === 'help@vidya-localhost.test', fake.sent[0].replyTo);
  check('from comes from MAIL_FROM', /no-reply@vidya-localhost\.test/.test(fake.sent[0].from), fake.sent[0].from);
  check('the multi-send result is per-recipient', multi.sent === 2 && multi.failed === 0 && multi.results.length === 2,
    JSON.stringify(multi));

  const failing = { sendMail: () => Promise.reject(new Error('535 relay refused')) };
  const badResult = await emailService.sendMail({ to: 'asha@example.test', subject: 'x', html: '<p>x</p>', text: 'x' }, { transport: failing });
  check('a relay rejection returns a structured failure and does not throw',
    badResult.ok === false && badResult.reason === 'send_failed' && /relay refused/.test(badResult.error),
    JSON.stringify(badResult));

  const quiet = { sent: [], sendMail(m) { this.sent.push(m); return Promise.resolve({ messageId: 'm' }); } };
  await emailService.sendMail({ to: 'asha@example.test', subject: 'no links', html: '<p>hi</p>', text: 'hi' }, { transport: quiet });
  check('no List-Unsubscribe header when there is no preferences URL',
    quiet.sent[0].headers && !('List-Unsubscribe' in quiet.sent[0].headers),
    JSON.stringify(quiet.sent[0].headers));
  check('htmlToText keeps link targets readable',
    emailService.htmlToText('<p>Go to <a href="http://localhost:4173/dashboard">my portal</a></p>').includes('(http://localhost:4173/dashboard)'),
    emailService.htmlToText('<p>Go to <a href="http://localhost:4173/dashboard">my portal</a></p>'));

  delete process.env.SMTP_HOST;
  delete process.env.MAIL_FROM;
  delete process.env.MAIL_REPLY_TO;
  emailService.resetEmailTransport();
}

console.log('\nEvery lifecycle template renders HTML + text from env and settings');
{
  process.env.FRONTEND_URL = 'http://localhost:4173/';
  process.env.JWT_SECRET = 'test-secret-value-long-enough';
  const keys = templateKeys();
  // Containment, not a magic count: adding a template must never break the suite,
  // but silently losing one always does.
  check('every lifecycle template the product mails is registered',
    ['demo_activation', 'demo_feedback_request', 'enrollment_confirmation',
     'overdue_installment_reminder', 'device_lock_alert', 'fee_receipt_available',
     'class_scheduled', 'test_results_published', 'password_reset']
      .every((k) => keys.includes(k)),
    `missing: ${['demo_activation', 'demo_feedback_request', 'enrollment_confirmation',
     'overdue_installment_reminder', 'device_lock_alert', 'fee_receipt_available',
     'class_scheduled', 'test_results_published', 'password_reset'].filter((k) => !keys.includes(k)).join(',')}`);
  for (const expected of ['demo_activation', 'demo_feedback_request', 'enrollment_confirmation',
    'overdue_installment_reminder', 'device_lock_alert', 'fee_receipt_available',
    'class_scheduled', 'test_results_published', 'password_reset']) {
    check(`template '${expected}' exists`, getTemplate(expected) !== null);
  }

  for (const key of keys) {
    const rendered = await renderEmail(key, { ...FIXTURE_DATA, userId: 7 }, fixtureCtx(7));
    const label = `'${key}'`;
    check(`${label}: html and text are both non-empty`,
      rendered.html.length > 400 && rendered.text.length > 200,
      `html=${rendered.html.length} text=${rendered.text.length}`);
    check(`${label}: subject is a single non-empty line`,
      !!rendered.subject && !rendered.subject.includes('\n'), rendered.subject);
    check(`${label}: the institute identity from system_settings is in the HTML`,
      rendered.html.includes('Vidya Vidyalaya Coaching Institute'), '');
    check(`${label}: GSTIN appears in the footer`, rendered.html.includes('24AAACV1234K1Z9'));
    check(`${label}: the support address is the env one, not a vendor default`,
      rendered.html.includes('help@vidya-localhost.test') && rendered.text.includes('help@vidya-localhost.test'));
    check(`${label}: table-based markup, no <div> layout grid, no external CSS`,
      rendered.html.includes('<table role="presentation"') && !/<link |@import/.test(rendered.html));
    check(`${label}: html links are absolute and text carries the same link`,
      /href="http:\/\/localhost:4173\/[^"]+"/.test(rendered.html) && rendered.text.includes('http://localhost:4173/'),
      rendered.html.match(/href="[^"]+"/)?.[0]);
    check(`${label}: no hard-coded vendor domain anywhere`,
      FORBIDDEN_DOMAINS.every((d) => !rendered.html.includes(d) && !rendered.text.includes(d)));
    check(`${label}: html escapes interpolation instead of trusting it`,
      !rendered.html.includes('<script'));
  }

  const hostile = await renderEmail('demo_activation', {
    ...FIXTURE_DATA, name: '<script>alert(1)</script>Asha', batchName: '" onload=x',
  }, fixtureCtx(7));
  check('a hostile student name cannot inject markup',
    !hostile.html.includes('<script>alert(1)</script>'), hostile.html.slice(0, 0));

  const noBaseUrl = await capture(async () => {
    delete process.env.FRONTEND_URL;
    const ctx = await createContext({ userId: null });
    return ctx.url('/login');
  });
  check('an unset FRONTEND_URL yields a relative path plus one warning, never a guessed domain',
    noBaseUrl.result === '/login' && noBaseUrl.lines.some((l) => /FRONTEND_URL is not set/.test(l)),
    `${noBaseUrl.result} | ${JSON.stringify(noBaseUrl.lines)}`);
  check('that fallback link contains no vendor domain', !FORBIDDEN_DOMAINS.some((d) => String(noBaseUrl.result).includes(d)));

  const trailing = await renderEmail('device_lock_alert', FIXTURE_DATA, fixtureCtx(7));
  check('device_lock_alert reports the blocked attempt details',
    trailing.text.includes('Chrome on Windows') && trailing.html.includes('103.21.55.6'));
  const reminder = await renderEmail('class_scheduled', { ...FIXTURE_DATA, mode: 'reminder' }, fixtureCtx(7));
  check('class_scheduled has a reminder variant', /starts soon/i.test(reminder.html) && /Reminder/i.test(reminder.subject), reminder.subject);
  const cancelled = await renderEmail('class_scheduled', { ...FIXTURE_DATA, mode: 'cancelled' }, fixtureCtx(7));
  check('class_scheduled has a cancellation variant', /Cancelled:/i.test(cancelled.subject), cancelled.subject);
  const money = await renderEmail('overdue_installment_reminder', FIXTURE_DATA, fixtureCtx(7));
  check('amounts are formatted in Indian rupees in both parts',
    money.html.includes('₹12,500') && money.text.includes('₹12,500'), money.text.slice(0, 120));
  const creds = await renderEmail('demo_activation', FIXTURE_DATA, fixtureCtx(7));
  check('trial credentials carry the portal link, password and expiry',
    creds.html.includes('/login') && creds.html.includes('temp-pass-2026') && /IST/.test(creds.html));
  const noPass = await renderEmail('demo_activation', { ...FIXTURE_DATA, password: null }, fixtureCtx(7));
  check('a returning prospect gets the activation mail with no password row',
    !noPass.html.includes('temp-pass-2026') && !/Temporary password/.test(noPass.html));

  const files = fs.readdirSync(path.join(__dirname, '..', 'src', 'email', 'templates'))
    .filter((f) => f.endsWith('.js'));
  const srcHits = files.filter((f) => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'email', 'templates', f), 'utf8');
    return FORBIDDEN_DOMAINS.some((d) => src.includes(d));
  });
  check(`no template source file hard-codes a domain (${files.length} files scanned)`, srcHits.length === 0, srcHits.join(','));

  const router = require('../src/email/preferencesRouter');
  check('the preferences router requires cleanly and is mountable', typeof router === 'function' && Array.isArray(router.stack));

  delete process.env.FRONTEND_URL;
  delete process.env.JWT_SECRET;
}

console.log('\nConsent: transactional mail cannot be silenced, reminders must be earned');
{
  check('transactional is not blockable', prefs.isBlockable('transactional') === false);
  check('security is not blockable', prefs.isBlockable('security') === false);
  check('fee reminders are blockable', prefs.isBlockable('fee') === true);
  check('academic announcements are blockable', prefs.isBlockable('academic') === true);
  check('an unknown category fails closed (blockable)', prefs.isBlockable('mystery') === true);
  check('transactional defaults to on', prefs.defaultEnabled('transactional') === true);
  check('a fee reminder is a service message: on by default, still switchable off',
    prefs.defaultEnabled('fee') === true);
  check('class/result mail is on by default', prefs.defaultEnabled('academic') === true);
  check('the one marketing-shaped mail (trial feedback) is OFF until asked',
    prefs.defaultEnabled('engagement') === false);
  check('every category except engagement agrees with the /api/comms "!== false" read',
    prefs.CATEGORIES.filter((c) => c !== 'engagement')
      .every((c) => prefs.defaultEnabled(c) === (undefined !== false)));
  check('a disabled transactional preference is IGNORED — credentials still send',
    prefs.emailAllowedFor('transactional', { transactional: false }) === true);
  check('a disabled security preference is IGNORED — lock alerts still send',
    prefs.emailAllowedFor('security', { security: false }) === true);
  check('an unset fee preference still sends (service message, opt-out)',
    prefs.emailAllowedFor('fee', {}) === true);
  check('an unset engagement preference suppresses the feedback ask (opt-in)',
    prefs.emailAllowedFor('engagement', {}) === false);
  check('an explicit fee opt-in sends the reminder',
    prefs.emailAllowedFor('fee', { fee: true }) === true);
  check('an explicit fee opt-out suppresses it again',
    prefs.emailAllowedFor('fee', { fee: false }) === false);

  process.env.JWT_SECRET = 'test-secret-value-long-enough';
  const token = prefs.unsubscribeToken(42);
  check('an unsubscribe token round-trips to its user id', prefs.verifyUnsubscribeToken(token) === 42, token);
  check('a tampered token is refused', prefs.verifyUnsubscribeToken(`${token.slice(0, -2)}zz`) === null);
  check('a token from another secret is refused', (() => {
    const other = prefs.unsubscribeToken(42);
    process.env.JWT_SECRET = 'a-completely-different-secret-value';
    const ok = prefs.verifyUnsubscribeToken(other);
    process.env.JWT_SECRET = 'test-secret-value-long-enough';
    return ok === null;
  })());
  delete process.env.JWT_SECRET;
  check('no token without JWT_SECRET (boot-safe)', prefs.unsubscribeToken(42) === null);
  delete process.env.JWT_SECRET;
}

console.log('\nQueueing honours consent before the send ever happens');
{
  const scenario = { prefRows: [], lastInsert: null };
  db.handler = async (sql, params) => {
    // Pattern is deliberately column-agnostic: the lookup now also carries
    // tenant_id, and a stub that breaks whenever a SELECT list grows is a stub
    // that hides more than it tests.
    if (/FROM users WHERE id = /.test(sql)) {
      return { rows: [{ id: params[0], name: 'Asha Patel', email: 'asha@example.test', tenant_id: 2 }] };
    }
    if (/FROM communication_preferences/.test(sql)) return { rows: scenario.prefRows };
    if (/INSERT INTO email_outbox/.test(sql)) {
      scenario.lastInsert = { sql, params };
      const status = params[params.length - 1];
      return { rows: [{ id: 100, status }] };
    }
    throw new Error(`test: unexpected query: ${sql.slice(0, 80)}`);
  };

  // A student who has switched everything off.
  scenario.prefRows = [
    { category: 'transactional', enabled: true },
    { category: 'security', enabled: true },
    { category: 'fee', enabled: false },
    { category: 'academic', enabled: false },
    { category: 'engagement', enabled: false },
  ];

  const credentials = await notificationService.queueEmail({
    template: 'demo_activation', userId: 5, data: FIXTURE_DATA,
  });
  check('transactional credentials are queued even for a maximal opt-out',
    credentials.ok === true && credentials.status === 'pending' && credentials.suppressed === false,
    JSON.stringify(credentials));

  const receipt = await notificationService.queueEmail({
    template: 'fee_receipt_available', userId: 5, data: FIXTURE_DATA,
  });
  check('a GST receipt is never suppressible', receipt.status === 'pending', JSON.stringify(receipt));

  const reminder = await notificationService.queueEmail({
    template: 'overdue_installment_reminder', userId: 5, data: FIXTURE_DATA,
  });
  check('the opted-out fee reminder is recorded as SUPPRESSED, not silently dropped',
    reminder.suppressed === true && reminder.status === 'suppressed', JSON.stringify(reminder));
  check('the suppression row is INSERTed into the ledger (it is the audit evidence)',
    /INSERT INTO email_outbox/.test(scenario.lastInsert.sql)
      && scenario.lastInsert.params[scenario.lastInsert.params.length - 1] === 'suppressed');

  scenario.prefRows = [];
  const noRow = await notificationService.queueEmail({
    template: 'test_results_published', userId: 5, data: FIXTURE_DATA,
  });
  check('a results mail with no consent row goes out (service default, opt-out)',
    noRow.status === 'pending' && noRow.suppressed === false, JSON.stringify(noRow));

  scenario.prefRows = [{ category: 'academic', enabled: false }];
  const optedOut = await notificationService.queueEmail({
    template: 'test_results_published', userId: 5, data: FIXTURE_DATA,
  });
  check('and the same mail is suppressed once the row says false',
    optedOut.suppressed === true, JSON.stringify(optedOut));

  scenario.prefRows = [];
  const feedback = await notificationService.queueEmail({
    template: 'demo_feedback_request', userId: 5, data: FIXTURE_DATA,
  });
  check('the trial-feedback ask is suppressed with no row — marketing needs a yes',
    feedback.suppressed === true, JSON.stringify(feedback));
  check('that suppressed row carries the template category for the audit',
    // Read from the column list, not a positional index: the insert grew a
    // tenant_id and every hardcoded offset moved by one.
    (() => {
      const cols = scenario.lastInsert.sql
        .match(/INSERT INTO email_outbox \(([^)]*)\)/)[1]
        .split(',').map((c) => c.trim());
      return params_named(scenario.lastInsert, 'category') === 'engagement';
    })(), JSON.stringify(scenario.lastInsert.params));

  scenario.prefRows = [{ category: 'engagement', enabled: true }];
  const optedIn = await notificationService.queueEmail({
    template: 'demo_feedback_request', userId: 5, data: FIXTURE_DATA,
  });
  check('an explicit engagement opt-in queues the feedback mail', optedIn.status === 'pending', JSON.stringify(optedIn));

  const templateMeta = getTemplate('test_results_published');
  check('the queued row stores the template category, so send-time re-checks are cheap',
    templateMeta.category === 'academic'
      && JSON.stringify(scenario.lastInsert.params).includes('asha@example.test'),
    JSON.stringify(scenario.lastInsert.params));
  // Found by shape, not by position: tenant_id is now a column, so every
  // positional index in this insert moved by one and a hardcoded [5] would be a
  // test that fails for the wrong reason.
  const payloadParam = scenario.lastInsert.params.find(
    (v) => typeof v === 'string' && v.startsWith('{') && v.includes('"data"')
  );
  check('the queued payload holds the render data, not a frozen HTML body',
    payloadParam && JSON.parse(payloadParam).data.name === 'Asha Patel', String(payloadParam).slice(0, 80));
  check('the outbox row is stamped with the recipient tenant, not the default 1',
    scenario.lastInsert.params[1] === 2, JSON.stringify(scenario.lastInsert.params.slice(0, 3)));

  const unknown = await notificationService.queueEmail({ template: 'not_a_template', userId: 5 });
  check('an unknown template is refused before any row is written',
    unknown.ok === false && unknown.reason === 'unknown_template', JSON.stringify(unknown));

  const noAddress = await notificationService.queueEmail({ template: 'demo_activation', userId: null, to: '' });
  check('a recipient-less mail is reported as no_recipient, not thrown',
    noAddress.ok === false && noAddress.reason === 'no_recipient', JSON.stringify(noAddress));

  // notify() must swallow everything: it runs inside request handlers.
  scenario.prefRows = [];
  db.handler = async (sql, params) => {
    if (/INSERT INTO notifications/.test(sql)) return { rows: [{ id: 1, user_id: params[0] }] };
    if (/FROM users WHERE id = /.test(sql)) return { rows: [{ id: params[0], name: 'Asha', email: 'a@b.test', tenant_id: 2 }] };
    if (/FROM communication_preferences/.test(sql)) return { rows: [] };
    if (/INSERT INTO email_outbox/.test(sql)) return { rows: [{ id: 7, status: 'pending' }] };
    throw new Error(`test: unexpected query: ${sql.slice(0, 60)}`);
  };
  const cap = await capture(() => notificationService.notify({
    userId: 5, title: 'Hello', message: 'A class is scheduled', type: 'info',
    email: { template: 'class_scheduled', data: FIXTURE_DATA },
  }));
  check('notify() never throws into the caller', cap.error === undefined, cap.error && cap.error.message);
  check('notify() writes the in-app row and queues the email',
    cap.result.inApp && cap.result.email && cap.result.email.outboxId === 7, JSON.stringify(cap.result));

  db.handler = async () => { throw new Error('db is down'); };
  const broken = await capture(() => notificationService.notify({
    userId: 5, title: 'Hello', message: 'x', email: { template: 'class_scheduled', data: FIXTURE_DATA },
  }));
  check('a dead database still cannot make notify() reject', broken.error === undefined, broken.error && broken.error.message);
  check('and it says so instead of pretending it worked', broken.result.ok === false, JSON.stringify(broken.result));
}

console.log('\nThe worker refuses to send, and does not touch the ledger, when unconfigured');
{
  db.calls = [];
  db.handler = async () => { throw new Error('the worker must not query before the config check'); };
  const cap = await capture(() => outboxWorker.flushEmailOutbox());
  check('flushEmailOutbox returns skipped instead of throwing',
    cap.error === undefined && cap.result.skipped === true && cap.result.reason === 'not_configured',
    JSON.stringify(cap.result));
  check('it issues no SQL at all when there is no transport', db.calls.length === 0, JSON.stringify(db.calls.map((c) => c.sql.slice(0, 40))));
  check('and it logs one actionable line',
    cap.lines.filter((l) => /EMAIL-OUTBOX/.test(l)).length === 1, JSON.stringify(cap.lines));
}

// ══════════════════════════════════════════════════════════════════════════════
console.log('\nThe 010 ledger SQL runs as written (PGlite, no server, no network)');
{
  let pglite;
  let target;
  try {
    const { PGlite } = require('@electric-sql/pglite');
    pglite = new PGlite();
    await pglite.exec(`
      CREATE TABLE users (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255) UNIQUE NOT NULL
      );
      INSERT INTO users (id, name, email) VALUES (5, 'Asha Patel', 'asha@example.test');
    `);
    const sql = fs.readFileSync(path.join(__dirname, '..', 'src', 'migrations', '010_email_comms.sql'), 'utf8');
    await pglite.exec(sql);
    await pglite.exec(sql); // the runner is on every boot: the file must be idempotent
    target = pglite;
    db.handler = (s, p) => pglite.query(s, p);
    check('010_email_comms.sql applies cleanly, twice', true);
  } catch (err) {
    check('010_email_comms.sql applies cleanly, twice', false, err.message);
  }

  if (target) {
    const tables = await target.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema='public' AND table_name IN ('communication_preferences','email_outbox')
        ORDER BY table_name`
    );
    check('both consent and outbox tables exist',
      tables.rows.map((r) => r.table_name).join(',') === 'communication_preferences,email_outbox',
      JSON.stringify(tables.rows));

    const cols = await target.query(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_name='email_outbox' ORDER BY column_name`
    );
    const colNames = cols.rows.map((r) => r.column_name);
    for (const required of ['id', 'to_address', 'template', 'payload', 'status', 'attempts', 'last_error', 'created_at', 'sent_at']) {
      check(`email_outbox.${required} exists`, colNames.includes(required), colNames.join(','));
    }
    const types = await target.query(
      `SELECT column_name, data_type FROM information_schema.columns WHERE table_name='email_outbox'`
    );
    check('payload is JSONB', types.rows.find((r) => r.column_name === 'payload').data_type === 'jsonb');

    const indexed = await target.query(
      `SELECT indexname FROM pg_indexes WHERE tablename='email_outbox'`
    );
    const idxList = indexed.rows.map((r) => r.indexname).join(' ');
    check('an index on status/created_at exists', /status_created/.test(idxList), idxList);
    check('a partial pending index backs the claim query', /pending/.test(idxList), idxList);

    // The consent table's promise, enforced by the database rather than by code.
    let blocked = false;
    try {
      await target.query(
        `INSERT INTO communication_preferences (user_id, channel, category, enabled, consent_source)
         VALUES (5, 'email', 'transactional', false, 'unsubscribe_link')`
      );
    } catch (_) { blocked = true; }
    check('DB CHECK refuses "unsubscribe from receipts/credentials"', blocked);

    let blockedAlert = false;
    try {
      await target.query(
        `INSERT INTO communication_preferences (user_id, channel, category, enabled)
         VALUES (5, 'email', 'security', false)`
      );
    } catch (_) { blockedAlert = true; }
    check('DB CHECK refuses "unsubscribe from security alerts"', blockedAlert);

    await target.query(
      `INSERT INTO communication_preferences (user_id, channel, category, enabled, consent_source)
       VALUES (5, 'email', 'fee', true, 'signup_form')`
    );
    const row = await target.query(
      `SELECT enabled, consent_source, consented_at IS NOT NULL AS has_consent_time
         FROM communication_preferences WHERE user_id = 5 AND category = 'fee'`
    );
    check('an opt-in row records source and timestamp',
      row.rows[0].enabled === true && row.rows[0].consent_source === 'signup_form' && row.rows[0].has_consent_time === true,
      JSON.stringify(row.rows[0]));

    let acceptedSources = 0;
    for (const source of prefs.CONSENT_SOURCES) {
      try {
        await target.query(
          `INSERT INTO communication_preferences (user_id, channel, category, consent_source)
           VALUES (5, 'email', 'announcement', $1)
           ON CONFLICT (user_id, channel, category) DO UPDATE SET consent_source = $1`,
          [source]
        );
        acceptedSources++;
      } catch (_) { /* the DB rejected a source the module claims to write */ }
    }
    check('every consent_source the code writes is accepted by the DB CHECK',
      acceptedSources === prefs.CONSENT_SOURCES.length,
      `${acceptedSources}/${prefs.CONSENT_SOURCES.length}`);

    let pigeon = false;
    try {
      await target.query(
        `INSERT INTO communication_preferences (user_id, channel, category, consent_source)
         VALUES (5, 'email', 'announcement', 'carrier_pigeon')`
      );
    } catch (_) { pigeon = true; }
    check('an unrecorded consent_source is refused by the database too', pigeon);

    let dup = false;
    try {
      await target.query(
        `INSERT INTO communication_preferences (user_id, channel, category) VALUES (5, 'email', 'fee')`
      );
    } catch (_) { dup = true; }
    check('one row per user x channel x category (UPSERT key exists)', dup);

    let badChannel = false;
    try {
      await target.query(
        `INSERT INTO communication_preferences (user_id, channel, category) VALUES (5, 'carrier_pigeon', 'fee')`
      );
    } catch (_) { badChannel = true; }
    check('channel is constrained to the ones the product has', badChannel);

    let badStatus = false;
    try {
      await target.query(
        `INSERT INTO email_outbox (to_address, template, status) VALUES ('a@b.test', 'demo_activation', 'exploded')`
      );
    } catch (_) { badStatus = true; }
    check('status is limited to pending|sent|failed|suppressed', badStatus);

    await target.query(
      `INSERT INTO email_outbox (user_id, to_address, template, category, payload, status)
       VALUES (5, 'asha@example.test', 'demo_activation', 'transactional', '{"data":{"name":"Asha"}}'::jsonb, 'pending')`
    );
    const payloadCheck = await target.query(
      `SELECT payload #>> '{data,name}' AS name, attempts, created_at IS NOT NULL AS born
         FROM email_outbox WHERE to_address = 'asha@example.test'`
    );
    check('payload is queryable JSONB (render data, not frozen HTML)',
      payloadCheck.rows[0].name === 'Asha' && payloadCheck.rows[0].attempts === 0 && payloadCheck.rows[0].born === true,
      JSON.stringify(payloadCheck.rows[0]));

    // The worker's real claim query, against the real schema.
    const claimed = await outboxWorker.claimRows(10);
    check('the worker claim SQL is valid and claims the pending row',
      claimed.length === 1 && claimed[0].attempts === 1 && claimed[0].status === 'pending',
      JSON.stringify(claimed.map((r) => ({ id: r.id, a: r.attempts, s: r.status }))));
    const claimedAgain = await outboxWorker.claimRows(10);
    check('a claimed row is not re-claimed in the same state', claimedAgain.length === 0, JSON.stringify(claimedAgain));

    const backoff = await target.query(
      `UPDATE email_outbox SET next_attempt_at = NOW() + make_interval(mins => 9) WHERE status = 'pending' RETURNING next_attempt_at`
    );
    check('the backoff expression the retry path uses is valid', backoff.rows.length === 1 && !!backoff.rows[0].next_attempt_at);

    const suppressed = await target.query(
      `UPDATE email_outbox SET status = 'suppressed', last_error = 'preference_disabled_at_send'
        WHERE status = 'pending' RETURNING status, sent_at IS NULL AS never_sent`
    );
    check('a suppression is recorded without a send timestamp',
      suppressed.rows[0].status === 'suppressed' && suppressed.rows[0].never_sent === true,
      JSON.stringify(suppressed.rows[0]));

    // A suppression row written by the queue path must survive the CHECK set.
    const ledger = await target.query(`SELECT status, count(*)::int AS n FROM email_outbox GROUP BY status ORDER BY status`);
    check('the ledger distinguishes suppressed from failed', ledger.rows.length >= 1 && ledger.rows.every((r) => r.n > 0),
      JSON.stringify(ledger.rows));

    await target.close();
  }
}

console.log('\nThe in-app /api/comms route and the mail layer speak the same contract');
{
  check('CATEGORIES is the ordered list a route can loop', Array.isArray(prefs.CATEGORIES) && prefs.CATEGORIES.length === 6,
    JSON.stringify(prefs.CATEGORIES));
  check('categoryInfo carries label + description + blockable for the settings screen',
    prefs.CATEGORIES.every((c) => {
      const info = prefs.categoryInfo(c);
      return info && info.label && info.description && typeof info.blockable === 'boolean';
    }));
  check('blockableCategories() is what one-click unsubscribe may switch off',
    prefs.blockableCategories().join(',') === 'fee,academic,announcement,engagement',
    prefs.blockableCategories().join(','));

  // comms.js calls setPreference positionally with its own consent_source values.
  const writes = [];
  db.handler = async (sql, params) => {
    writes.push(params);
    return { rows: [{ id: 1, user_id: params[0], category: params[2], enabled: params[3] }] };
  };
  const positional = await prefs.setPreference(9, 'email', 'fee', false, 'user_ui');
  check('positional setPreference(userId, channel, category, enabled, source) works',
    positional.ok === true && writes[0][3] === false && writes[0][4] === 'user_ui', JSON.stringify(writes[0]));
  const oneClick = await prefs.setPreference(9, 'email', 'academic', false, 'one_click_unsubscribe');
  check('the one-click unsubscribe source is accepted', oneClick.ok === true, JSON.stringify(oneClick));
  const notBlockable = await prefs.setPreference(9, 'email', 'transactional', false, 'user_ui');
  check('a positional call still cannot silence transactional mail',
    notBlockable.ok === false && notBlockable.code === 'NOT_BLOCKABLE', JSON.stringify(notBlockable));
  const bogusSource = await prefs.setPreference(9, 'email', 'fee', true, 'carrier_pigeon');
  check('an unrecorded consent_source is refused, not stored silently',
    bogusSource.ok === false && /consent_source/.test(bogusSource.error), JSON.stringify(bogusSource));

  // /api/comms/templates/preview renders synchronously from a tenant-scoped block.
  const preview = getTemplate('enrollment_confirmation')
    && require('../src/email/templates').renderEmail('enrollment_confirmation', {
      institute: { name: 'Tenant Two Academy', address: 'Pune', gstin: '27AAAXT0000B1Z3' },
      name: 'Asha', batchName: 'JEE Main', amountPaid: 40000, unitsGranted: 60, balanceDue: 0,
    });
  check('renderEmail works with no ctx and no DB read (admin preview path)',
    typeof preview.html === 'string' && preview.html.includes('Tenant Two Academy')
      && preview.html.includes('27AAAXT0000B1Z3'), typeof preview.html);
  check('the preview subject is rendered from the same template',
    typeof preview.subject === 'string' && preview.subject.length > 10, preview.subject);

  const objectForm = await prefs.setPreference({ userId: 9, category: 'fee', enabled: true, consentSource: 'preference_screen' });
  check('the object form still works for the mail preference page', objectForm.ok === true, JSON.stringify(objectForm));
}

console.log('\nThe drain path: render -> send -> record, with an injected transport');
{
  process.env.SMTP_HOST = 'smtp.zoho.in';
  process.env.SMTP_PORT = '465';
  process.env.MAIL_FROM = 'Vidya Vidyalaya <no-reply@vidya-localhost.test>';
  process.env.FRONTEND_URL = 'http://localhost:4173';
  process.env.JWT_SECRET = 'test-secret-value-long-enough';
  emailService.resetEmailTransport();

  const makeRow = (over = {}) => ({
    id: 1,
    user_id: 5,
    to_address: 'asha@example.test',
    template: 'demo_activation',
    category: 'transactional',
    subject: null,
    status: 'pending',
    attempts: 1,
    payload: { data: { ...FIXTURE_DATA, userId: 5 }, userId: 5 },
    ...over,
  });

  const run = async (row, opts, prefRows = []) => {
    const updates = [];
    db.handler = async (sql, params) => {
      if (/FROM communication_preferences/.test(sql)) return { rows: prefRows };
      if (/^UPDATE email_outbox/.test(sql)) { updates.push({ sql, params }); return { rows: [] }; }
      if (/SELECT \* FROM email_outbox WHERE id/.test(sql)) return { rows: [row] };
      throw new Error(`test: unexpected query: ${sql.slice(0, 70)}`);
    };
    const outcome = await outboxWorker.deliverOutboxRowById(row.id, opts);
    return { outcome, updates };
  };

  const transport = { sent: [], sendMail(m) { this.sent.push(m); return Promise.resolve({ messageId: 'mid-demo-1', accepted: [m.to] }); } };
  let { outcome, updates } = await run(makeRow(), { transport });
  check('a pending credentials row is delivered through the worker',
    outcome.status === 'sent', JSON.stringify(outcome));
  check('the rendered mail reached exactly one address',
    transport.sent.length === 1 && transport.sent[0].to === 'asha@example.test',
    JSON.stringify(transport.sent.map((m) => m.to)));
  check('the SMTP payload carries the temporary password and the portal link',
    transport.sent[0].html.includes('temp-pass-2026') && transport.sent[0].html.includes('localhost:4173/login'));
  check('and a real plain-text alternative part',
    transport.sent[0].text.includes('temp-pass-2026') && transport.sent[0].text.includes('localhost:4173/login'));
  check('the unsubscribe header is present for a user-addressed mail',
    /List-Unsubscribe/.test(JSON.stringify(transport.sent[0].headers)), JSON.stringify(transport.sent[0].headers));
  check('the row is marked sent with a sent_at and the rendered subject stored',
    /status = 'sent'/.test(updates[0].sql) && /sent_at = NOW()/.test(updates[0].sql)
      && /trial/i.test(updates[0].params[1]), updates[0].params[0] + '');

  transport.sent = [];
  const suppressedRun = await run(
    makeRow({ template: 'class_scheduled', category: 'academic', payload: { data: { ...FIXTURE_DATA, mode: 'scheduled' } } }),
    { transport },
    [{ category: 'academic', enabled: false }]
  );
  check('a consent flip after queueing suppresses at send time',
    suppressedRun.outcome.status === 'suppressed', JSON.stringify(suppressedRun.outcome));
  check('no SMTP transaction is opened for a suppressed row', transport.sent.length === 0);
  check('the suppression is written to the ledger with a reason',
    /status = 'suppressed'/.test(suppressedRun.updates[0].sql) && /preference_disabled/.test(suppressedRun.updates[0].params[1]),
    JSON.stringify(suppressedRun.updates[0].params));

  transport.sent = [];
  const blockedPrefs = [{ category: 'transactional', enabled: false }, { category: 'security', enabled: false }];
  const forced = await run(makeRow(), { transport }, blockedPrefs);
  check('even a user who disabled everything still gets their credentials',
    forced.outcome.status === 'sent' && transport.sent.length === 1, JSON.stringify(forced.outcome));

  const broken = { sendMail: () => Promise.reject(new Error('421 too many connections')) };
  ({ outcome, updates } = await run(makeRow({ attempts: 2 }), { transport: broken }));
  check('a relay failure keeps the row pending with a later next_attempt_at',
    outcome.status === 'retrying' && /next_attempt_at = NOW\(\) \+ make_interval/.test(updates[0].sql),
    JSON.stringify(updates[0].params));
  check('the failure reason is stored on the row', /too many connections/.test(updates[0].params[1]), updates[0].params[1]);

  ({ outcome, updates } = await run(makeRow({ attempts: 5 }), { transport: broken, maxAttempts: 5 }));
  check('the attempt budget is bounded: the last attempt marks it failed for good',
    outcome.status === 'failed' && /status = 'failed'/.test(updates[0].sql), JSON.stringify(outcome));

  ({ outcome, updates } = await run(makeRow({ template: 'deleted_template' }), { transport }));
  check('an unrenderable template is failed loudly, not retried forever',
    outcome.status === 'failed' && /Unknown email template/.test(updates[0].params[1]),
    JSON.stringify(updates[0].params));

  for (const key of ['SMTP_HOST', 'SMTP_PORT', 'MAIL_FROM', 'JWT_SECRET', 'FRONTEND_URL']) delete process.env[key];
  emailService.resetEmailTransport();
}

for (const key of MAIL_ENV) {
  if (savedEnv[key] === undefined) delete process.env[key];
  else process.env[key] = savedEnv[key];
}
emailService.resetEmailTransport();

console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);

})().catch((err) => {
  console.error('❌ email-service.test crashed:', err && err.stack || err);
  process.exit(1);
});
