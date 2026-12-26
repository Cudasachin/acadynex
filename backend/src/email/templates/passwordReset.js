/**
 * passwordReset.js — "forgot my password" link.
 *
 * Category `transactional`, which the preference policy marks non-blockable: a
 * person must always be able to get back into their own account, so an
 * unsubscribe toggle can never legally or ethically suppress this one.
 *
 * The token appears in the URL and nowhere in the body text besides the button.
 */

'use strict';

const L = require('./_layout');

module.exports = {
  key: 'password_reset',
  category: 'transactional',

  subject() {
    return 'Reset your password';
  },

  render(data, ctx) {
    const name = data.name || 'there';
    const minutes = data.expiresInMinutes || 30;
    const resetUrl = ctx.url(`/reset-password?token=${encodeURIComponent(data.token || '')}`);

    const rows = [
      { label: 'Account', value: data.email || '' },
      { label: 'Requested', value: L.formatWhen(data.requestedAt) },
      { label: 'Link expires', value: `${minutes} minutes` },
    ];

    const html = L.shell({
      ctx,
      preheader: `Someone asked to reset the password on this account. The link is valid for ${minutes} minutes.`,
      title: 'Reset your password',
      blocks: [
        L.p(`Hello ${L.esc(name)}, we received a request to reset the password for ${L.esc(data.email || 'this account')}.`),
        L.p('Use the button below to choose a new password. For your protection this link works once only and expires in ' + `${minutes} minutes.`),
        L.kv(rows),
        L.note('If you did not request this, you do not need to do anything — your password has not been changed and the link will simply expire.'),
        L.signOff(ctx, 'Support Team'),
      ],
      cta: { url: resetUrl, label: 'Choose a new password' },
    });

    const text = L.textShell({
      ctx,
      title: 'Reset your password',
      paragraphs: [
        `Hello ${name}, we received a request to reset the password for ${data.email || 'this account'}.`,
        `Use this link to choose a new password. It works once only and expires in ${minutes} minutes:`,
        resetUrl,
        'If you did not request this, you do not need to do anything — your password has not been changed.',
      ],
      rows,
      signOffTeam: 'Support Team',
    });

    return { html, text };
  },
};
