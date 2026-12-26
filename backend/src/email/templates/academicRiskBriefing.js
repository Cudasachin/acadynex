/**
 * academicRiskBriefing.js — the weekly note the academic director acts on.
 * Category academic; it is a staff operational mail, not marketing.
 */

'use strict';

const L = require('./_layout');

module.exports = {
  key: 'academic_risk_briefing',
  category: 'academic',

  subject(data) {
    return data.weekLabel
      ? `Academic risk briefing — week of ${data.weekLabel}`
      : 'Academic risk briefing';
  },

  render(data, ctx) {
    const counts = data.counts || {};
    const students = Array.isArray(data.students) ? data.students.slice(0, 12) : [];
    const rows = [
      { label: 'Critical', value: String(counts.critical || 0) },
      { label: 'High risk', value: String(counts.high || 0) },
      { label: 'Watch', value: String(counts.medium || 0) },
      { label: 'Students assessed', value: String(counts.total || 0) },
    ];

    const list = students.length
      ? `<ul style="margin:0 0 16px;padding-left:20px;">${students.map((s) => (
        `<li style="margin-bottom:8px;"><strong>${L.esc(s.name || 'Student')}</strong>` +
        ` — ${L.esc(s.batch_name || 'batch')} · risk ${Number(s.score).toFixed(0)}/100` +
        (s.trend_label ? ` · ${L.esc(s.trend_label)}` : '') +
        (Array.isArray(s.reasons) && s.reasons.length
          ? `<br /><span style="color:#5b6472;font-size:13px;">${L.esc(s.reasons.slice(0, 3).join(' · '))}</span>`
          : '') +
        '</li>'
      )).join('')}</ul>`
      : L.p('No student is currently in the critical or high-risk band. Keep the current interventions running.');

    const html = L.shell({
      ctx,
      preheader: `${counts.critical || 0} critical and ${counts.high || 0} high-risk students this week.`,
      title: 'Academic risk briefing',
      blocks: [
        L.p(`Hello ${L.esc(data.name || 'there')}, this is the weekly picture of students whose risk of dropping out is rising, computed from attendance, homework, tests, dues and engagement.`),
        L.kv(rows),
        L.strong('Students to act on this week'),
        list,
        L.p('Open the batch analytics page for the full cohort view, the reasons behind each score and the weak-subject profile.', 'color:#5b6472;font-size:14px;'),
        L.signOff(ctx, 'Academic Office'),
      ],
      cta: { url: ctx.url(data.analyticsPath || '/dashboard/my-students'), label: 'Open learning analytics' },
    });

    const text = L.textShell({
      ctx,
      title: 'Academic risk briefing',
      paragraphs: [
        `Critical: ${counts.critical || 0}; high: ${counts.high || 0}; watch: ${counts.medium || 0}; assessed: ${counts.total || 0}.`,
        students.length
          ? students.map((s) => {
            const reasons = Array.isArray(s.reasons) && s.reasons.length
              ? ` — ${s.reasons.slice(0, 3).join(' · ')}`
              : '';
            return `${s.name || 'Student'} (${s.batch_name || 'batch'}) — risk ${Number(s.score).toFixed(0)}/100${s.trend_label ? `, ${s.trend_label}` : ''}${reasons}`;
          }).join('\n')
          : 'No student is currently critical or high risk.',
      ],
      rows,
      cta: { label: 'Open learning analytics', url: ctx.url(data.analyticsPath || '/dashboard/my-students') },
      signOffTeam: 'Academic Office',
    });

    return { html, text };
  },
};
