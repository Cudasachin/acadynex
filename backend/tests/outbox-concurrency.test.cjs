/**
 * outbox-concurrency.test.cjs — the outbox drain's bounded worker pool.
 *
 * Delivery used to be a sequential for…await, so a 25-row batch took 25 serial
 * SMTP round-trips. It now overlaps sends with a small pool. These checks pin
 * that the pool (a) delivers every claimed row exactly once, (b) keeps the
 * summary counters exact, and (c) actually runs sends concurrently.
 *
 * Run: node backend/tests/outbox-concurrency.test.cjs
 */

'use strict';

const path = require('path');
const backendRoot = path.resolve(__dirname, '..');
const resolve = (rel) => require.resolve(path.join(backendRoot, rel));

let passed = 0; let failed = 0;
function check(label, cond, detail = '') {
  if (cond) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

const N = 12;
const sentAddresses = [];
let inFlight = 0; let maxInFlight = 0;
let claimCalls = 0;

const fakePool = {
  query: async (sql) => {
    const s = String(sql);
    if (/WITH due/.test(s)) {
      claimCalls += 1;
      if (claimCalls > 1) return { rows: [] }; // stop after the first batch
      return { rows: Array.from({ length: N }, (_, i) => ({
        id: i + 1, template: 'demo_activation', category: 'transactional',
        user_id: i + 1, to_address: `user${i + 1}@t.test`, payload: { data: {} }, attempts: 1,
      })) };
    }
    return { rows: [] }; // markSent / markFailure / etc.
  },
};

const cache = (p, exports) => { require.cache[p] = { id: p, filename: p, loaded: true, exports }; };
cache(resolve('src/config/database.js'), fakePool);
cache(resolve('src/services/emailService.js'), {
  isEmailConfigured: () => true,
  resolveConfig: () => ({ timeoutMs: 1000 }),
  sendMail: async (msg) => {
    inFlight += 1; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 15)); // simulate SMTP I/O so overlap is observable
    sentAddresses.push(msg.to);
    inFlight -= 1;
    return { ok: true, messageId: `mid-${msg.to}` };
  },
});
cache(resolve('src/email/templates/index.js'), {
  getTemplate: () => ({}),
  renderEmail: () => ({ subject: 's', html: '<p>h</p>', text: 't' }),
});
cache(resolve('src/email/preferences.js'), {
  getPreferenceMap: async () => ({}),
  emailAllowedFor: () => true,
});
cache(resolve('src/email/instituteContext.js'), {
  createContext: async () => ({ hasUnsubscribe: false }),
});

const { flushEmailOutbox } = require('../src/services/emailOutboxWorker');

(async () => {
  console.log('\n=== Outbox drain: bounded concurrency ===\n');

  const summary = await flushEmailOutbox({ limit: N, maxBatches: 1 });

  check('every claimed row is processed', summary.processed === N, `processed=${summary.processed}`);
  check('every row is sent', summary.sent === N, `sent=${summary.sent}`);
  check('no failures / retries / suppressions', summary.failed === 0 && summary.retrying === 0 && summary.suppressed === 0, JSON.stringify(summary));
  check('sendMail was called exactly once per row', sentAddresses.length === N, `calls=${sentAddresses.length}`);
  check('no address was sent twice', new Set(sentAddresses).size === N, `unique=${new Set(sentAddresses).size}`);
  check('sends actually overlapped (concurrency > 1)', maxInFlight > 1, `maxInFlight=${maxInFlight}`);
  check('the pool is bounded (not all at once)', maxInFlight <= 5, `maxInFlight=${maxInFlight}`);

  console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => { console.error('outbox-concurrency test crashed:', err); process.exit(1); });