/**
 * crm.test.cjs — pure CRM CORE rules. NO database.
 * Covers scoring, the stage machine, source normalisation, round-robin
 * assignment, follow-up due logic, the chatbot qualifier and CSV export.
 *
 * Run: node backend/tests/crm.test.cjs
 */

'use strict';

const {
  STAGES,
  isValidStage,
  canTransitionStage,
  normalizeLeadSource,
  computeScore,
  pickCounsellor,
  isFollowupDue,
  nextFollowupAt,
  matchFaq,
  wantsHuman,
  chatNextStep,
  toConversionCsv,
} = require('../src/services/features/crmRules');

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n=== crm: stage machine ===\n');
check('five stages in pipeline order', JSON.stringify(STAGES) === JSON.stringify(['new', 'contacted', 'qualified', 'enrolled', 'lost']));
check('new → contacted is legal', canTransitionStage('new', 'contacted'));
check('contacted → qualified → enrolled chain holds',
  canTransitionStage('contacted', 'qualified') && canTransitionStage('qualified', 'enrolled'));
check('new → enrolled skips are rejected', canTransitionStage('new', 'enrolled') === false);
check('any open stage may drop to lost',
  canTransitionStage('new', 'lost') && canTransitionStage('qualified', 'lost'));
check('lost reopens to new, enrolled is terminal',
  canTransitionStage('lost', 'new') && canTransitionStage('enrolled', 'new') === false);
check('unknown stages are invalid', isValidStage('prospect') === false && canTransitionStage('new', 'prospect') === false);

console.log('\n=== crm: scoring + sources ===\n');
const rules = [{ event: 'demo_requested', points: 10 }, { event: 'chatbot_qualified', points: 15 }, { event: 'no_response', points: -2 }];
const s1 = computeScore(['demo_requested', 'chatbot_qualified'], rules);
check('events sum to 25', s1.score === 25, JSON.stringify(s1));
check('unknown events are ignored', computeScore(['demo_requested', 'mystery'], rules).score === 10);
check('score floors at zero', computeScore([{ event: 'no_response', count: 99 }], rules).score === 0);
check('counts multiply points', computeScore([{ event: 'demo_requested', count: 3 }], rules).score === 30);
check('"Facebook" normalises to social, junk to other',
  normalizeLeadSource('Facebook') === 'social' && normalizeLeadSource('carrier-pigeon') === 'other');

console.log('\n=== crm: round-robin + follow-ups ===\n');
check('round-robin cycles 7→9→7', (() => {
  const a = pickCounsellor([7, 9], -1);
  const b = pickCounsellor([7, 9], a.nextIndex);
  const c = pickCounsellor([7, 9], b.nextIndex);
  return a.id === 7 && b.id === 9 && c.id === 7;
})());
check('empty candidate list picks nobody', pickCounsellor([], -1) === null);
const past = new Date(Date.now() - 3600 * 1000).toISOString();
const future = new Date(Date.now() + 3600 * 1000).toISOString();
check('overdue open lead is due', isFollowupDue({ stage: 'contacted', next_followup_at: past }));
check('enrolled lead is never due', isFollowupDue({ stage: 'enrolled', next_followup_at: past }) === false);
check('future follow-up is not due', isFollowupDue({ stage: 'new', next_followup_at: future }) === false);
check('nextFollowupAt adds 24h in UTC', nextFollowupAt('2026-01-01T00:00:00Z', 24) === '2026-01-02T00:00:00.000Z');

console.log('\n=== crm: chatbot qualifier ===\n');
let st = {};
let t1 = chatNextStep(st, 'Asha');
check('chat captures name, asks course', t1.state.step === 'ask_course' && t1.qualified === false, t1.reply);
let t2 = chatNextStep(t1.state, 'Physics');
check('chat captures course, asks phone', t2.state.step === 'ask_phone', t2.reply);
let t3 = chatNextStep(t2.state, 'not a number');
check('chat rejects a bad phone, stays put', t3.state.step === 'ask_phone' && t3.qualified === false);
let t4 = chatNextStep(t2.state, '+91 98123 45678');
check('chat qualifies on a valid phone', t4.qualified === true && t4.state.step === 'qualified');
check('FAQ answers without advancing the qualifier', matchFaq('what are the fees?') !== null
  && chatNextStep({ step: 'ask_course' }, 'what are the fees?').state.step === 'ask_course');
check('"talk to a human" escalates', wantsHuman('I want to talk to a human') && chatNextStep({}, 'I want a human').escalated === true);
check('escalated chats stay frozen', chatNextStep({ step: 'ask_name', escalated: true }, 'Asha').escalated === true);

console.log('\n=== crm: conversion CSV ===\n');
const csv = toConversionCsv([{ gclid: 'abc', conversion_name: 'Enrolled', conversion_time: '2026-01-02 10:00:00 +0000', conversion_value: 1, conversion_currency: 'INR' }]);
check('CSV has Google header + row', csv.startsWith('Google Click ID,Conversion Name') && csv.includes('abc,Enrolled'), JSON.stringify(csv));

console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed\n`);
process.exit(failed === 0 ? 0 : 1);
