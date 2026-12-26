/**
 * enrollmentConfirmation.js — sales manual §8.2 Email 3 (payment accepted,
 * credits unlocked). Category transactional: it is the money record.
 */

'use strict';

const L = require('./_layout');

module.exports = {
  key: 'enrollment_confirmation',
  category: 'transactional',

  subject() {
    return 'Enrollment confirmed — your class credits are ready';
  },

  render(data, ctx) {
    const name = data.name || 'there';
    const institute = ctx.institute.name || 'our institute';
    const dashboardUrl = ctx.url('/dashboard');
    const team = `Student Support Services${institute ? ` | ${institute}` : ''}`;

    const rows = [
      { label: 'Receipt ID', value: data.receiptId ? `#${data.receiptId}` : '' },
      { label: 'Batch', value: data.batchName || '' },
      { label: 'Amount paid', value: data.amountPaid !== undefined && data.amountPaid !== null ? L.inr(data.amountPaid) : '' },
      { label: 'Credits unlocked', value: data.unitsGranted !== undefined && data.unitsGranted !== null ? `${data.unitsGranted} session(s)` : '' },
      { label: 'Balance remaining', value: data.balanceDue !== undefined && data.balanceDue !== null ? L.inr(data.balanceDue) : '' },
      { label: 'Payment method', value: data.paymentMethod || '' },
      { label: 'Paid on', value: L.formatDay(data.paidAt) },
    ];

    const html = L.shell({
      ctx,
      preheader: `Enrollment in ${data.batchName || 'your batch'} is confirmed.`,
      title: `Enrollment confirmed, ${name}`,
      blocks: [
        L.p(`Thank you for your payment, ${L.esc(name)}. Your enrollment in <strong>${L.esc(data.batchName || 'your batch')}</strong> is officially confirmed.`),
        L.p('<strong>Payment summary</strong>', 'margin-bottom:8px;'),
        L.kv(rows),
        L.p('You can now access your batch study materials, join cohort discussions, complete interactive exercises and enter all scheduled live classes.'),
        L.p('This email is your payment acknowledgement. For the GST receipt, open your payments dashboard.', 'color:#5b6472;font-size:14px;'),
        L.signOff(ctx, team),
      ],
      cta: { url: dashboardUrl, label: 'Go to my dashboard' },
    });

    const text = L.textShell({
      ctx,
      title: `Enrollment confirmed, ${name}`,
      paragraphs: [
        `Thank you for your payment, ${name}. Your enrollment in ${data.batchName || 'your batch'} is officially confirmed.`,
        'You can now access your batch study materials, join cohort discussions, complete interactive exercises and enter all scheduled live classes.',
        'This email is your payment acknowledgement. For the GST receipt, open your payments dashboard.',
        'PAYMENT SUMMARY',
      ],
      rows: rows,
      cta: { label: 'Go to my dashboard', url: dashboardUrl },
      signOffTeam: team,
    });

    return { html, text };
  },
};
