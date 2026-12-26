/**
 * demoActivation.js — sales manual §8.2 Email 1 (48-hour trial credentials).
 * Category transactional: a prospect who cannot sign in has no trial to convert.
 */

'use strict';

const L = require('./_layout');

module.exports = {
  key: 'demo_activation',
  category: 'transactional',

  subject(data, ctx) {
    const institute = (ctx && ctx.institute.name) || data.instituteName || '';
    return `Welcome to your trial${institute ? ` at ${institute}` : ''} — your login details are inside`;
  },

  render(data, ctx) {
    const name = data.name || 'there';
    const institute = ctx.institute.name || '';
    const loginUrl = ctx.url('/login');
    const portalUrl = ctx.url('/dashboard');
    const team = 'Admissions Team';

    const rows = [
      { label: 'Portal link', value: loginUrl },
      { label: 'Login email', value: data.email || '' },
      { label: 'Temporary password', value: data.password || '' },
      { label: 'Trial expires', value: L.formatWhen(data.expiresAt) },
    ];

    const sessionRows = [
      { label: 'Course', value: [data.courseTitle, data.level].filter(Boolean).join(' — ') },
      { label: 'Batch', value: data.batchName || '' },
      { label: 'Live trial class', value: L.formatWhen(data.scheduledAt) },
    ];

    const html = L.shell({
      ctx,
      preheader: 'Your trial portal is active for the next 48 hours.',
      title: `Welcome to your trial at ${institute || 'our institute'}, ${name}`,
      blocks: [
        L.p(`We are excited to welcome you to your trial class at <strong>${L.esc(institute || 'our institute')}</strong>!`),
        L.p('Your temporary student portal is now active for the next <strong>48 hours</strong>. You can explore course syllabi, view interactive learning exercises, and join your scheduled live trial session.'),
        L.p('<strong>Your trial login details</strong>', 'margin-bottom:8px;'),
        L.kv(rows),
        data.password
          ? L.note('This password is temporary and only works until the trial expires. Please change it from your profile after your first login.')
          : '',
        data.scheduledAt
          ? [
              L.p('<strong>Your live trial session</strong>', 'margin-bottom:8px;'),
              L.kv(sessionRows),
              L.p('Sign in to your dashboard and click the green <strong>Enter Classroom</strong> button when the class starts. No Zoom download and no separate meeting link.'),
            ].join('\n')
          : L.p('Your trial class will be scheduled shortly — keep an eye on this inbox.'),
        L.p(`If you did not ask for a trial${institute ? ` at ${L.esc(institute)}` : ''}, please ignore this email${ctx.support.email ? ` or tell us at ${L.link(ctx.support.email, ctx.support.email)}` : ''}.`),
        L.signOff(ctx, team),
      ],
      cta: { url: portalUrl, label: 'Sign in to my trial portal' },
    });

    const text = L.textShell({
      ctx,
      title: `Welcome to your trial at ${institute || 'our institute'}, ${name}`,
      paragraphs: [
        `We are excited to welcome you to your trial class at ${institute || 'our institute'}!`,
        'Your temporary student portal is now active for the next 48 hours. You can explore course syllabi, view interactive learning exercises, and join your scheduled live trial session.',
        'YOUR TRIAL LOGIN DETAILS',
        data.password
          ? 'This password is temporary and only works until the trial expires. Please change it from your profile after your first login.'
          : '',
        data.scheduledAt
          ? 'Your live trial class is booked. Sign in to your dashboard and click "Enter Classroom" when the class starts — no Zoom download and no separate meeting link.'
          : 'Your trial class will be scheduled shortly — keep an eye on this inbox.',
        `If you did not ask for a trial${institute ? ` at ${institute}` : ''}, please ignore this email${ctx.support.email ? ` or tell us at ${ctx.support.email}` : ''}.`,
      ],
      rows: [
        ...rows,
        ...sessionRows,
      ],
      cta: { label: 'Sign in to my trial portal', url: portalUrl },
      signOffTeam: team,
    });

    return { html, text };
  },
};
