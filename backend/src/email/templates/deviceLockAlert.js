/**
 * deviceLockAlert.js — sales manual §8.2 Email 5 (unrecognised device / lock
 * reset). Category security: never suppressible, and it deliberately carries no
 * "reset my device" link — the manual's flow is human verification by staff.
 */

'use strict';

const L = require('./_layout');

module.exports = {
  key: 'device_lock_alert',
  category: 'security',

  subject() {
    return 'Security alert: a new device tried to sign in to your account';
  },

  render(data, ctx) {
    const name = data.name || 'there';
    const team = 'Information Security Team';
    const loginUrl = ctx.url('/login');

    const rows = [
      { label: 'Time', value: L.formatWhen(data.attemptedAt) },
      { label: 'Device / browser', value: data.deviceName || data.userAgent || '' },
      { label: 'Approx. IP', value: data.ip || '' },
      { label: 'Registered device', value: data.registeredDevice || '' },
    ];

    const html = L.shell({
      ctx,
      preheader: 'A sign-in attempt was blocked by device locking.',
      title: 'New device sign-in attempt',
      blocks: [
        L.p(`Hello ${L.esc(name)}, a sign-in attempt was made on your student account from a new, unrecognised device or browser.`),
        L.p('Accounts on this platform are locked to your primary registered device to protect course materials and prevent credential sharing.'),
        L.kv(rows),
        L.p('If this was you moving to a new laptop or phone, contact the administration office or your instructor — they verify your identity and reset the device lock.'),
        data.locked
          ? L.note('This attempt was blocked. No access was granted.')
          : '',
        L.p(`If you did not attempt this sign-in${ctx.support.email ? `, tell us immediately at ${L.link(ctx.support.email, ctx.support.email)}` : ' immediately, please contact the administration office.'}`),
        L.signOff(ctx, team),
      ],
      cta: { url: loginUrl, label: 'Open my portal' },
    });

    const text = L.textShell({
      ctx,
      title: 'New device sign-in attempt',
      paragraphs: [
        `Hello ${name}, a sign-in attempt was made on your student account from a new, unrecognised device or browser.`,
        'Accounts on this platform are locked to your primary registered device to protect course materials and prevent credential sharing.',
        'If this was you moving to a new laptop or phone, contact the administration office or your instructor — they verify your identity and reset the device lock.',
        data.locked ? 'This attempt was blocked. No access was granted.' : '',
        `If you did not attempt this sign-in${ctx.support.email ? `, tell us immediately at ${ctx.support.email}` : ' immediately, please contact the administration office.'}`,
      ],
      rows,
      cta: { label: 'Open my portal', url: loginUrl },
      signOffTeam: team,
    });

    return { html, text };
  },
};
