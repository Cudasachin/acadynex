/**
 * deviceCode.js — the step-up code for signing in from a new device.
 *
 * Category `transactional`, so the preference policy treats it as
 * non-blockable: a student must always be able to reach the code that lets
 * them into the account they paid for. Making this suppressible is how you get
 * "I am locked out and the email never arrived" tickets.
 *
 * The code is shown as digits in the body, never as a link. A link would be
 * opened on whatever device the mail was read on, which is exactly the device
 * we are trying to prove the student controls. The link this mail does carry
 * goes to the account page, where a student who realises the sign-in was not
 * them can change their password.
 */

'use strict';

const L = require('./_layout');

module.exports = {
  key: 'device_code',
  category: 'transactional',

  subject() {
    return 'Your sign-in code';
  },

  render(data, ctx) {
    const name = data.name || 'there';
    const minutes = data.expiresInMinutes || 10;
    const code = String(data.code || '');
    const accountUrl = ctx.url('/dashboard/profile');

    const rows = [
      { label: 'Account', value: data.email || '' },
      { label: 'New device', value: data.deviceName || 'A device we do not recognise' },
      { label: 'Signed in from', value: data.ip || '' },
      { label: 'Code expires', value: `${minutes} minutes` },
    ];

    const html = L.shell({
      ctx,
      preheader: `Use code ${code} to finish signing in. It expires in ${minutes} minutes.`,
      title: 'Confirm your new device',
      blocks: [
        L.p(`Hello ${L.esc(name)}, someone signed in to your account with the correct password from a device we have not seen before.`),
        L.p(`To finish signing in, enter this code on that device. It expires in ${minutes} minutes.`),
        L.kv([{ label: 'Your code', value: code }]),
        L.note('If this was not you, change your password now — someone has it. The code below will not help them, but your password currently does.'),
        L.signOff(ctx, 'Support Team'),
      ],
      cta: { url: accountUrl, label: 'Go to my account' },
    });

    const text = L.textShell({
      ctx,
      title: 'Confirm your new device',
      paragraphs: [
        `Hello ${name}, someone signed in to your account with the correct password from a new device.`,
        `To finish signing in, enter this code on that device. It expires in ${minutes} minutes.`,
        code,
        'If this was not you, change your password now — someone has it: ' + accountUrl,
      ],
      rows,
      signOffTeam: 'Support Team',
    });

    return { html, text };
  },
};
