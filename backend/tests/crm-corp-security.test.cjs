/**
 * crm-corp-security.test.cjs — two tenant-isolation fixes, NO database.
 *
 *  1. crmService.chatMessage: a public (anonymous) caller may only continue a
 *     lead-less web-public session. Without that scope any visitor could pass a
 *     staff CRM session id and advance/score its linked lead (session IDOR).
 *  2. corporateService.enrollEmployee: the employee_id must belong to the caller's
 *     tenant, else an admin could enroll another institute's user (cross-tenant).
 *
 * Run: node backend/tests/crm-corp-security.test.cjs
 */

'use strict';

const path = require('path');

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}
function stub(rel, exports) {
  require.cache[require.resolve(rel)] = { id: rel, filename: rel, loaded: true, exports };
}

const queries = [];
const state = { chatSessionRows: [], corpClientRows: [], corpEmployeeRows: [] };
const fakePool = {
  async query(sql, params) {
    queries.push({ sql, params });
    if (/^\s*SELECT/.test(sql) && /FROM chatbot_sessions/.test(sql)) return { rows: state.chatSessionRows };
    if (/INSERT INTO chatbot_sessions/.test(sql)) {
      return { rows: [{ id: 999, tenant_id: params[0], lead_id: params[1], channel: params[2], state: { step: 'ask_name' }, qualified: false }] };
    }
    if (/UPDATE chatbot_sessions/.test(sql)) return { rows: [] };
    if (/FROM corporate_clients/.test(sql)) return { rows: state.corpClientRows };
    if (/SELECT id FROM users WHERE id/.test(sql)) return { rows: state.corpEmployeeRows };
    if (/INSERT INTO corporate_enrollments/.test(sql)) {
      return { rows: [{ id: 77, tenant_id: params[0], corporate_client_id: params[1], employee_id: params[2] }] };
    }
    return { rows: [] };
  },
};

stub('../src/config/database', fakePool);
stub('../src/services/auditLog', { auditLog: async () => null });
stub('../src/services/notificationService', { notify: async () => ({ ok: true }) });
stub('../src/services/notificationQueue', { enqueueNotification: async () => ({ ok: true }) });
stub('../src/services/invoiceService', { issueInvoice: async () => ({ id: 1 }) });

const crm = require('../src/services/crmService');
const corp = require('../src/services/corporateService');

const chatSelects = () => queries.filter((q) => /^\s*SELECT/.test(q.sql) && /FROM chatbot_sessions/.test(q.sql));
const chatInserts = () => queries.filter((q) => /INSERT INTO chatbot_sessions/.test(q.sql));
const enrollInserts = () => queries.filter((q) => /INSERT INTO corporate_enrollments/.test(q.sql));

async function run() {
  console.log('\n=== CRM public chat: session IDOR scope ===\n');

  // Attack: a visitor passes a staff session id. The scoped lookup finds nothing
  // (staff session has a lead / other channel), so a NEW anonymous session is made.
  queries.length = 0;
  state.chatSessionRows = []; // staff session not visible under the public scope
  const attack = await crm.chatMessage(fakePool, { tenantId: 1, sessionId: 5, channel: 'web-public', message: 'hi', publicOnly: true });
  const sel = chatSelects()[0];
  check('public session lookup is scoped to web-public + lead-less',
    !!sel && /channel = \$3/.test(sel.sql) && /lead_id IS NULL/.test(sel.sql) && sel.params[2] === 'web-public',
    sel && sel.sql);
  check('staff session id does NOT get advanced (new anonymous session created)',
    attack.session_id === 999 && chatInserts().length === 1);

  // Legit: continuing a genuine lead-less web-public session.
  queries.length = 0;
  state.chatSessionRows = [{ id: 7, tenant_id: 1, lead_id: null, channel: 'web-public', state: { step: 'ask_name' }, qualified: false }];
  const legit = await crm.chatMessage(fakePool, { tenantId: 1, sessionId: 7, channel: 'web-public', message: 'hi', publicOnly: true });
  check('lead-less public session is continued, not duplicated',
    legit.session_id === 7 && chatInserts().length === 0);

  // Staff path keeps full (tenant-scoped) access — no lead-less restriction.
  queries.length = 0;
  state.chatSessionRows = [{ id: 5, tenant_id: 1, lead_id: 42, channel: 'web', state: { step: 'ask_name' }, qualified: false }];
  const staff = await crm.chatMessage(fakePool, { tenantId: 1, sessionId: 5, channel: 'web', message: 'hi', publicOnly: false });
  const staffSel = chatSelects()[0];
  check('staff lookup is tenant-scoped without the lead-less restriction',
    staff.session_id === 5 && !!staffSel && !/lead_id IS NULL/.test(staffSel.sql));

  console.log('\n=== corporate enrollEmployee: employee tenant check ===\n');

  // Cross-tenant employee is rejected before any enrollment write.
  queries.length = 0;
  state.corpClientRows = [{ id: 10, tenant_id: 1 }];
  state.corpEmployeeRows = []; // employee 50 is NOT in tenant 1
  let rejected = null;
  try { await corp.enrollEmployee(1, 10, { employee_id: 50 }); } catch (err) { rejected = err; }
  check('cross-tenant employee_id rejected (400)', !!rejected && rejected.status === 400, rejected && rejected.message);
  check('no enrollment row written for a cross-tenant employee', enrollInserts().length === 0);

  // Same-tenant employee is enrolled.
  queries.length = 0;
  state.corpEmployeeRows = [{ id: 50 }];
  const okRow = await corp.enrollEmployee(1, 10, { employee_id: 50 });
  check('same-tenant employee enrolled', okRow && okRow.employee_id === 50 && enrollInserts().length === 1);

  // A client from another tenant is still rejected (pre-existing guard intact).
  queries.length = 0;
  state.corpClientRows = []; // client 999 not in tenant 1
  let noClient = null;
  try { await corp.enrollEmployee(1, 999, { employee_id: 50 }); } catch (err) { noClient = err; }
  check('cross-tenant client rejected (404)', !!noClient && noClient.status === 404);
  check('no enrollment written for a cross-tenant client', enrollInserts().length === 0);

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
}

run().catch((err) => { console.error('Test harness error:', err); process.exit(1); });