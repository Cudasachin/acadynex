'use strict';

/**
 * comms-automation.test.cjs — COMMS AUTOMATION slice rules (057).
 *
 * Pure checks only: merge-field render, quiet-hours, A/B pick, idempotency
 * identity, trigger evaluation. NO DB, NO network.
 *
 * Run with:  node backend/tests/comms-automation.test.cjs
 * (NOT registered in package.json — that file is not this slice's to edit.)
 *
 * NOTE: backend/tests/comms.test.cjs already exists (email/metering layer);
 * this file is deliberately separate so neither suite clobbers the other.
 */

const { renderMergeFields, isQuietHours, pickVariant } = require('../src/services/features/commsRules');
const { buildIdempotencyKey } = require('../src/services/notificationQueue');
const { evaluateTrigger } = require('../src/services/commsEngine');

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) { passed++; console.log(`  ✅ ${label}`); }
  else { failed++; console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n1. Merge-field render');
check('basic {{name}} renders', renderMergeFields('Hi {{name}}!', { name: 'Asha' }) === 'Hi Asha!');
check('dotted {{student.name}} renders', renderMergeFields('Hi {{student.name}}', { student: { name: 'Dev' } }) === 'Hi Dev');
check('unknown keys stay literal', renderMergeFields('Hi {{nope}}', {}) === 'Hi {{nope}}');
check('empty content renders empty', renderMergeFields('', { a: 1 }) === '' && renderMergeFields(null) === '');

console.log('\n2. Quiet-hours (UTC)');
check('23:00 UTC is quiet (21→8)', isQuietHours(new Date('2026-01-01T23:00:00Z'), 21, 8) === true);
check('10:00 UTC is not quiet (21→8)', isQuietHours(new Date('2026-01-01T10:00:00Z'), 21, 8) === false);
check('overnight wrap: 06:00 quiet (22→7)', isQuietHours(new Date('2026-01-01T06:00:00Z'), 22, 7) === true);
check('overnight wrap: 12:00 not quiet (22→7)', isQuietHours(new Date('2026-01-01T12:00:00Z'), 22, 7) === false);
check('start==end means never quiet', isQuietHours(new Date('2026-01-01T23:00:00Z'), 9, 9) === false);

console.log('\n3. A/B variant pick');
const ab = [{ name: 'A', weight: 1 }, { name: 'B', weight: 1 }];
check('same seed → same variant', pickVariant(ab, 'user-7') === pickVariant(ab, 'user-7'));
check('single variant always wins', pickVariant([{ name: 'only' }], 'x') === 'only');
check('empty variants → null', pickVariant([], 'x') === null);
check('result is always a known name', ['A', 'B'].includes(pickVariant(ab, 'user-123')));

console.log('\n4. Idempotency identity');
const base = { tenantId: 1, channel: 'email', to: 'Asha@X.test', template: 'fee', variables: { a: 1 }, scheduledAt: '2026-01-01T10:00:30Z' };
check('same message → same key', buildIdempotencyKey(base) === buildIdempotencyKey({ ...base }));
check('recipient differs → key differs', buildIdempotencyKey(base) !== buildIdempotencyKey({ ...base, to: 'dev@x.test' }));
check('casing/whitespace collapse', buildIdempotencyKey(base) === buildIdempotencyKey({ ...base, to: '  asha@x.test ' }));

console.log('\n5. Trigger evaluation');
const wf = { active: true, trigger_type: 'fee_due', trigger_conditions: { plan: 'pilot' } };
check('matching type + conditions fires', evaluateTrigger(wf, { type: 'fee_due', plan: 'pilot' }) === true);
check('wrong type does not fire', evaluateTrigger(wf, { type: 'other', plan: 'pilot' }) === false);
check('condition mismatch does not fire', evaluateTrigger(wf, { type: 'fee_due', plan: 'chain' }) === false);
check('inactive workflow never fires', evaluateTrigger({ ...wf, active: false }, { type: 'fee_due', plan: 'pilot' }) === false);

console.log(`\n${failed ? '❌' : '✅'} ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
