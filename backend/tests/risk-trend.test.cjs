/**
 * risk-trend.test.cjs — the pure trend rule and the briefing template.
 * The SQL is exercised by the migration validator; this suite must not need a
 * database (requiring the service would open a pg pool).
 */

'use strict';

const { trendDirection, TREND_EPSILON } = require('../src/services/features/riskTrendRules');
const template = require('../src/email/templates/academicRiskBriefing');

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n=== risk trend rules ===\n');
check('noise stays stable', trendDirection(2).direction === 'stable');
check('a 5-point rise is worsening', trendDirection(TREND_EPSILON).direction === 'worsening');
check('a 5-point fall is improving', trendDirection(-TREND_EPSILON).direction === 'improving');
check('a large rise is labelled', trendDirection(23).label === 'up 23 pts');
check('a large fall is labelled', trendDirection(-17).label === 'down 17 pts');
check('missing delta is stable', trendDirection(undefined).direction === 'stable');
check('string deltas are coerced', trendDirection('12').direction === 'worsening');

const ctx = {
  userId: 1,
  portalName: 'Example Academy',
  institute: { name: 'Example Academy', address: '', phone: '', email: '', gstin: '' },
  support: { email: 'office@example.com', phone: '' },
  from: '',
  baseUrl: 'https://institute.example',
  url: (p) => `https://institute.example${p}`,
  unsubscribeUrl: '',
  hasUnsubscribe: false,
};
const data = {
  name: '<Admin>',
  weekLabel: '2026-10-18',
  counts: { critical: 2, high: 3, medium: 5, total: 40 },
  students: [
    { name: '<script>alert(1)</script>', batch_name: 'Batch A', score: 88, reasons: ['missed 6 classes'], trend_label: 'up 12 pts' },
  ],
};
const rendered = template.render(data, ctx);
check('subject names the week', template.subject(data).includes('2026-10-18'));
check('render returns html and text', Boolean(rendered.html && rendered.text));
check('critical count is in the mail', rendered.text.includes('Critical: 2'));
check('student name is escaped in HTML', !rendered.html.includes('<script>alert(1)</script>'));
check('reason is included', rendered.text.includes('missed 6 classes'));
check('template is academic', template.category === 'academic');

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
