/**
 * directMessage.js — the one-click "Email" action on rosters, modals and batch
 * headers. Category announcement: a notice from the institute, on by default
 * but switchable off by the recipient like every other notice.
 *
 * The caller supplies subject/message; both have sensible defaults so a single
 * click on the button sends a complete, branded mail with no compose step.
 */

'use strict';

const L = require('./_layout');

module.exports = {
  key: 'direct_message',
  category: 'announcement',

  subject(data = {}) {
    return data.subject || `A message from ${data.instituteName || 'your institute'}`;
  },

  render(data = {}, ctx) {
    const name = data.name || 'there';
    const institute = ctx.institute.name || data.instituteName || 'your institute';
    const message =
      data.message ||
      `Please sign in to your portal for the latest updates on your classes, assignments and fees. If anything looks wrong, reply to your instructor or contact the office.`;
    const portalUrl = ctx.url(data.ctaPath || '/dashboard');
    const ctaLabel = data.ctaLabel || 'Open my portal';
    const team = 'Student Support Services';

    const html = L.shell({
      ctx,
      preheader: data.subject || `A message from ${institute}`,
      title: data.subject || `A message from ${institute}`,
      blocks: [
        L.p(`Hello ${L.esc(name)},`),
        ...String(message)
          .split(/\n{2,}/)
          .map((para) => L.p(L.esc(para).replace(/\n/g, '<br>'))),
        data.batchName ? L.p(`Batch: <strong>${L.esc(data.batchName)}</strong>`) : '',
        L.signOff(ctx, team),
      ],
      cta: { url: portalUrl, label: ctaLabel },
    });

    const text = L.textShell({
      ctx,
      title: data.subject || `A message from ${institute}`,
      paragraphs: [`Hello ${name},`, '', message, ...(data.batchName ? ['', `Batch: ${data.batchName}`] : [])],
      cta: { url: portalUrl, label: ctaLabel },
      signOffTeam: team,
    });

    return { html, text };
  },
};
