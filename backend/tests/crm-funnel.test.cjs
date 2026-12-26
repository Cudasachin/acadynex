/**
 * crm-funnel.test.cjs — the admissions CRM's data integrity.
 *
 * WHAT IS TESTED AND WHY
 * ---------------------------------------------------------------------------
 * The demo-request funnel is the top of the revenue funnel and it had a set of
 * defects that no amount of UI work would have surfaced, because every one of
 * them was in a SQL string:
 *
 *   1. The public INSERT omitted `tenant_id`, so the database default (1)
 *      applied and EVERY public lead from EVERY institute landed in tenant 1.
 *      On a multi-tenant box that is both a data-integrity bug and a
 *      cross-tenant leak of one institute's leads into another's CRM.
 *   2. The duplicate-lead check had no tenant predicate and no `deleted_at`
 *      predicate, so a lead could be refused because ANOTHER institute had the
 *      same email and course, and a rejected-and-deleted lead could never
 *      re-apply.
 *   3. The list endpoint selected `dr.*`, which includes
 *      `demo_requests.demo_password` — the PLAINTEXT trial password — and
 *      shipped it to every caller of the list.
 *   4. The post-demo feedback ask selected `status IN ('demo_taken',
 *      'converted')`, but 'converted' is not a legal status (the CHECK
 *      constraint forbids it), so a lead that had already converted was
 *      silently skipped.
 *   5. The feedback-ask UPDATE wrote `updated_at` — a column no migration had
 *      ever created — so it raised 42703, the stamp was never written, and
 *      the same lead was re-asked for feedback every 30 minutes for ever.
 *   6. `markDemoTaken` and `rescheduleDemo` wrote without a tenant predicate.
 *   7. `cleanupOldRequests` and the nightly cron deleted across every tenant.
 *   8. The demo auto-conversion on payment updated `demo_requests` without a
 *      tenant predicate.
 *
 * HOW
 * ---------------------------------------------------------------------------
 * The pool is replaced in the module cache with a recorder that returns
 * plausible rows and remembers every statement. The assertions are then made
 * against the SQL that was actually sent — which is the only place these
 * defects lived. A migration-text assertion covers (5)'s other half, the
 * missing column itself.
 *
 * Run: node backend/tests/crm-funnel.test.cjs
 */

'use strict';

const path = require('path');
const fs = require('fs');

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`  ✅ ${label}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}
function eq(label, actual, expected) {
  check(label, JSON.stringify(actual) === JSON.stringify(expected),
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

console.log('\nCRM FUNNEL — DATA INTEGRITY\n');

// ── the recorder ─────────────────────────────────────────────────────────────
const statements = [];

function rowsFor(sql) {
  const s = sql.toLowerCase();
  // The feedback-ask candidate list. One row, so the loop body runs and the
  // stamp UPDATE is actually issued.
  if (s.includes('select dr.id, dr.email, dr.full_name')) {
    return [{
      id: 42, email: 'lead@example.com', full_name: 'Asha Rao',
      demo_user_id: 99, tenant_id: 1, teacher_name: 'Mr Rao',
    }];
  }
  // The list endpoint's projection.
  if (s.includes('select dr.id, dr.full_name, dr.email')) return [];
  if (s.includes('count(*)::int as n')) return [{ n: 0 }];          // trial-cap probe
  if (s.includes('select id from demo_requests')) return [];         // duplicate check
  if (s.includes('insert into demo_requests')) {
    return [{
      id: 1, full_name: 'Test Lead', email: 'lead@example.com', phone: '+919999999999',
      language: 'Physics', status: 'pending', tenant_id: 1, source: 'website',
    }];
  }
  if (s.includes('select * from demo_requests')) {                    // current request
    return [{
      id: 5, status: 'approved', tenant_id: 1, full_name: 'Asha Rao',
      scheduled_at: null, teacher_id: null,
    }];
  }
  // The recipient lookup notificationService does before it can queue mail.
  if (s.includes('from users where id =')) {
    return [{ id: 99, name: 'Asha Rao', email: 'asha@example.com', tenant_id: 1 }];
  }
  // The outbox row the feedback ask writes.
  if (s.includes('insert into email_outbox')) {
    return [{ id: 1, status: 'pending' }];
  }
  if (s.includes('update demo_requests')) return [{ id: 1, status: 'pending', tenant_id: 1 }];
  return [];
}

function fakePool() {
  return {
    query: async (sql, params) => {
      statements.push({ sql: String(sql).replace(/\s+/g, ' ').trim(), params: params || [] });
      return { rows: rowsFor(String(sql)), rowCount: 0 };
    },
    connect: async () => fakePool(),
    release: () => {},
    on: () => {},
  };
}
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: Object.assign(fakePool(), { Pool: undefined }),
};

const demo = require('../src/controllers/demoRequestController');

// ── helpers ──────────────────────────────────────────────────────────────────
function sqlMatching(pattern) {
  return statements.filter(s => pattern.test(s.sql));
}
function reset() { statements.length = 0; }

function mockRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
  return res;
}

const staff = {
  id: 7, role: 'admin', tenant_id: 1, email: 'admin@example.com',
  permissions: { all: true },
};

// ── 1. the public capture path ───────────────────────────────────────────────
(async () => {
  reset();
  {
    const req = {
      body: {
        fullName: 'Asha Rao', email: 'asha@example.com', phone: '+919812345678',
        language: 'Physics', source: 'website',
        utm_source: 'google', utm_campaign: 'jee-2026', referrer: 'https://x.test/a',
      },
      headers: {},
    };
    const res = mockRes();
    await demo.createDemoRequest(req, res);
    eq('the public capture succeeds', res.statusCode, 201);

    const ins = sqlMatching(/insert into demo_requests/i)[0];
    check('the public INSERT exists', !!ins);
    if (ins) {
      check('the public INSERT writes tenant_id', /tenant_id/i.test(ins.sql), ins.sql.slice(0, 160));
      check('the public INSERT writes source', /\bsource\b/i.test(ins.sql), ins.sql.slice(0, 160));
      check('the public INSERT writes the utm columns', /utm_source/i.test(ins.sql));
      check('the public INSERT writes referrer', /referrer/i.test(ins.sql));
      // The tenant id must be a BOUND PARAMETER, never interpolated.
      check('the tenant id is a bind parameter', (ins.params || []).includes(1));
    }
  }

  // ── 2. the duplicate-lead check ───────────────────────────────────────────
  reset();
  {
    const req = {
      body: { fullName: 'Asha Rao', email: 'asha@example.com', phone: '+919812345678', language: 'Physics' },
      headers: {},
    };
    await demo.createDemoRequest(req, mockRes());
    const dup = sqlMatching(/select id from demo_requests/i)[0];
    check('a duplicate-lead check runs', !!dup);
    if (dup) {
      check('the duplicate check is tenant-scoped', /tenant_id\s*=\s*\$1/i.test(dup.sql), dup.sql);
      check('the duplicate check ignores deleted leads', /deleted_at is null/i.test(dup.sql), dup.sql);
      check('the duplicate check compares the email case-insensitively', /lower\(email\)/i.test(dup.sql), dup.sql);
      check('the duplicate check compares the course case-insensitively', /lower\(language\)/i.test(dup.sql), dup.sql);
    }
  }

  // ── 3. the list endpoint must not leak the plaintext password ────────────
  reset();
  {
    const req = { user: staff, query: {} };
    await demo.getAllDemoRequests(req, mockRes());
    const sel = sqlMatching(/select dr\./i)[0];
    check('the list endpoint selects explicit columns', !!sel);
    if (sel) {
      check('the list does NOT use SELECT dr.*', !/select dr\.\*/i.test(sel.sql), sel.sql.slice(0, 120));
      check('the list does NOT select demo_password', !/demo_password/i.test(sel.sql), sel.sql.slice(0, 200));
    }
  }

  // ── 4. the feedback-ask candidate query ───────────────────────────────────
  reset();
  {
    await demo.sendPendingFeedbackRequests({ hoursAfterDemo: 2, limit: 5 });
    const q = sqlMatching(/feedback_request_sent_at is null/i)[0];
    check('the feedback-ask query runs', !!q);
    if (q) {
      check('the feedback-ask query does NOT use the illegal status "converted"',
        !/status in \([^)]*'converted'/i.test(q.sql), q.sql);
      check('the feedback-ask query matches converted_to_user instead',
        /converted_to_user = true/i.test(q.sql), q.sql);
      check('the feedback-ask query skips leads that already gave feedback',
        /feedback_submitted_at is null/i.test(q.sql), q.sql);
    }
    const upd = sqlMatching(/update demo_requests set feedback_request_sent_at/i)[0];
    check('the feedback-ask stamp runs', !!upd);
    if (upd) {
      check('the feedback-ask stamp is tenant-scoped', /tenant_id/i.test(upd.sql), upd.sql);
    }
  }

  // ── 5. the writes that were missing a tenant predicate ───────────────────
  reset();
  {
    await demo.markDemoTaken({ user: staff, params: { id: '5' } }, mockRes());
    const u = sqlMatching(/update demo_requests set status = 'demo_taken'/i)[0];
    check('markDemoTaken writes', !!u);
    if (u) check('markDemoTaken is tenant-scoped', /tenant_id/i.test(u.sql), u.sql);
  }
  reset();
  {
    // Must be a future timestamp: rescheduleDemo rejects anything more than
    // 6 hours in the past (demoRequestController.js), so a hardcoded date
    // rots — this fixture silently expired on 2026-11-01 and failed the check.
    const soon = new Date(Date.now() + 48 * 60 * 60 * 1000);
    const pad = (n) => String(n).padStart(2, '0');
    const futureStamp = `${soon.getFullYear()}-${pad(soon.getMonth() + 1)}-${pad(soon.getDate())}T${pad(soon.getHours())}:${pad(soon.getMinutes())}`;
    await demo.rescheduleDemo(
      { user: staff, params: { id: '5' }, body: { scheduled_at: futureStamp } },
      mockRes()
    );
    const u = sqlMatching(/update demo_requests set scheduled_at/i)[0];
    check('rescheduleDemo writes', !!u);
    if (u) check('rescheduleDemo is tenant-scoped', /tenant_id/i.test(u.sql), u.sql);
  }
  reset();
  {
    await demo.cleanupOldRequests({ user: staff }, mockRes());
    const u = sqlMatching(/update demo_requests set deleted_at/i)[0];
    check('cleanupOldRequests writes', !!u);
    if (u) {
      check('cleanupOldRequests is tenant-scoped', /tenant_id/i.test(u.sql), u.sql);
    }
  }

  // ── 6. the payment auto-conversion ────────────────────────────────────────
  {
    const src = fs.readFileSync(path.join(backendRoot, 'src', 'controllers', 'paymentController.js'), 'utf8');
    const block = src.slice(src.indexOf('Auto-convert demo user'), src.indexOf('Auto-convert demo user') + 2000);
    check('the demo auto-conversion is tenant-scoped',
      /update demo_requests[\s\S]{0,300}tenant_id/i.test(block), block.slice(0, 400));
  }

  // ── 7. the nightly cron ───────────────────────────────────────────────────
  {
    const src = fs.readFileSync(path.join(backendRoot, 'src', 'server.js'), 'utf8');
    const start = src.indexOf("cron.schedule('0 2 * * *'");
    const block = src.slice(start, start + 2000);
    check('the cleanup cron runs per tenant', /tenant_id/i.test(block), block.slice(0, 500));
    check('the cleanup cron only destroys CLOSED leads',
      /status in \('rejected', 'demo_taken', 'cancelled'\)/i.test(block), block.slice(0, 700));
    check('the cleanup cron reads a per-tenant retention window',
      /demo_lead_retention_days/i.test(block), block.slice(0, 900));
  }

  // ── 8. the migration itself ───────────────────────────────────────────────
  {
    const mig = fs.readFileSync(
      path.join(backendRoot, 'src', 'migrations', '025_crm_attribution_and_lead_timeline.sql'),
      'utf8'
    );
    check('migration 025 creates demo_requests.updated_at',
      /alter table demo_requests\s+add column if not exists updated_at/i.test(mig));
    check('migration 025 creates the attribution columns',
      /source varchar\(32\)/i.test(mig) && /utm_source/i.test(mig) && /referrer/i.test(mig));
    check('migration 025 creates the lead-ownership columns',
      /assigned_to/i.test(mig) && /follow_up_at/i.test(mig));
    check('migration 025 creates the lead timeline table',
      /create table if not exists demo_request_events/i.test(mig));
    check('migration 025 fixes the feedback-ask index predicate',
      /where status = 'demo_taken' or converted_to_user = true/i.test(mig));
    check('migration 025 constrains source to a closed set',
      /chk_demo_requests_source/i.test(mig));
  }

  // ── 9. source normalisation ───────────────────────────────────────────────
  {
    const normalize = demo._internals?.normalizeSource;
    check('the source normaliser is exported for testing', typeof normalize === 'function');
    if (typeof normalize === 'function') {
      eq('a missing source defaults to website', normalize(undefined), 'website');
      eq('"Web" normalises to website', normalize('Web'), 'website');
      eq('"walk-in" normalises to walk_in', normalize('walk-in'), 'walk_in');
      eq('"Facebook" normalises to social', normalize('Facebook'), 'social');
      eq('"ads" normalises to campaign', normalize('ads'), 'campaign');
      eq('an unknown source becomes other', normalize('carrier-pigeon'), 'other');
      eq('"website" stays website', normalize('website'), 'website');
    }
  }

  console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => {
  console.error('crm-funnel test crashed:', err);
  process.exit(1);
});
