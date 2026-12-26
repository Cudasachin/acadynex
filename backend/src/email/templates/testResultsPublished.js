/**
 * testResultsPublished.js — results are live (assessment publishResults).
 * Category academic, opt-in-able: the result itself is always visible in the
 * portal and in the in-app notification, so this mail is a convenience copy.
 */

'use strict';

const L = require('./_layout');

module.exports = {
  key: 'test_results_published',
  category: 'academic',

  subject(data) {
    return data.assessmentTitle
      ? `Your result for ${data.assessmentTitle} is out`
      : 'Your test result is out';
  },

  render(data, ctx) {
    const name = data.name || 'there';
    const resultsUrl = ctx.url(data.resultsPath || '/dashboard/tests');
    const team = 'Examinations Office';

    const pct = data.percentage !== undefined && data.percentage !== null
      ? `${Number(data.percentage).toFixed ? Number(data.percentage).toFixed(1) : data.percentage}%`
      : '';
    const rows = [
      { label: 'Test', value: data.assessmentTitle || '' },
      { label: 'Score', value: data.score !== undefined && data.score !== null ? `${data.score} / ${data.maxScore}` : '' },
      { label: 'Percentage', value: pct },
      { label: 'Rank', value: data.rank ? `#${data.rank}${data.totalStudents ? ` of ${data.totalStudents}` : ''}` : '' },
      { label: 'Percentile', value: data.percentile ? Number(data.percentile).toFixed(1) : '' },
      { label: 'Outcome', value: data.outcome ? String(data.outcome).toUpperCase() : '' },
    ];

    const html = L.shell({
      ctx,
      preheader: `Your ${data.assessmentTitle || 'test'} result has been published.`,
      title: 'Your test result is out',
      blocks: [
        L.p(`Hello ${L.esc(name)}, the results for <strong>${L.esc(data.assessmentTitle || 'your recent test')}</strong> have been published.`),
        L.kv(rows),
        L.p('Open your tests page in the portal to see the published percentage and your rank among the batch.'),
        L.p('The portal entry is the authoritative record if this email and your dashboard ever disagree.', 'color:#5b6472;font-size:14px;'),
        L.signOff(ctx, team),
      ],
      cta: { url: resultsUrl, label: 'View my result' },
    });

    const text = L.textShell({
      ctx,
      title: 'Your test result is out',
      paragraphs: [
        `Hello ${name}, the results for ${data.assessmentTitle || 'your recent test'} have been published.`,
        'RESULT SUMMARY',
        'Open your tests page in the portal to see the published percentage and your rank among the batch.',
        'The portal entry is the authoritative record if this email and your dashboard ever disagree.',
      ],
      rows,
      cta: { label: 'View my result', url: resultsUrl },
      signOffTeam: team,
    });

    return { html, text };
  },
};
