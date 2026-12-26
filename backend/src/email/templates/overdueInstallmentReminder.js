/**
 * overdueInstallmentReminder.js — sales manual §8.2 Email 4 (installment due /
 * overdue, with the pay link). Category fee: reminders are opt-in-able, which is
 * exactly why the pay link must never be the student's only route to paying.
 */

'use strict';

const L = require('./_layout');

module.exports = {
  key: 'overdue_installment_reminder',
  category: 'fee',

  subject(data) {
    const batch = data.batchName ? ` for ${data.batchName}` : '';
    return data.overdue
      ? `Overdue: complete your tuition installment${batch} to restore full access`
      : `Tuition installment${batch} is due ${L.formatDay(data.dueDate)}`;
  },

  render(data, ctx) {
    const name = data.name || 'there';
    const payUrl = ctx.url(data.payPath || '/dashboard/my-payments');
    const team = 'Accounts & Admissions Office';

    const rows = [
      { label: 'Batch', value: data.batchName || '' },
      { label: 'Installment', value: data.installmentLabel || '' },
      { label: 'Due date', value: L.formatDay(data.dueDate) },
      { label: 'Amount due', value: data.amountDue !== undefined && data.amountDue !== null ? L.inr(data.amountDue) : '' },
      { label: 'Sessions remaining', value: data.unitsRemaining !== undefined && data.unitsRemaining !== null ? `${data.unitsRemaining} class(es)` : '' },
    ];

    const html = L.shell({
      ctx,
      preheader: 'A tuition installment needs your attention.',
      title: data.overdue ? 'Your installment is overdue' : 'A tuition installment is due soon',
      blocks: [
        L.p(`Dear ${L.esc(name)},${data.overdue
          ? ` an installment for <strong>${L.esc(data.batchName || 'your batch')}</strong> is overdue.`
          : ` the upcoming installment for <strong>${L.esc(data.batchName || 'your batch')}</strong> is due on <strong>${L.esc(L.formatDay(data.dueDate))}</strong>.`}`),
        L.p('Paying on time keeps your live-class access, study materials and session recordings running without interruption.'),
        L.kv(rows),
        data.accessLocked
          ? L.note('Classroom access for this batch is on hold until the balance is settled. It restores automatically once the payment is recorded.')
          : '',
        L.p('Pay securely online by UPI, debit/credit card or net banking.'),
        L.p('Already paid by bank transfer? Share the transfer reference with the accounts office and your ledger balance will be updated manually.', 'color:#5b6472;font-size:14px;'),
        L.signOff(ctx, team),
      ],
      cta: { url: payUrl, label: 'Pay installment securely online' },
    });

    const text = L.textShell({
      ctx,
      title: data.overdue ? 'Your installment is overdue' : 'A tuition installment is due soon',
      paragraphs: [
        data.overdue
          ? `Dear ${name}, an installment for ${data.batchName || 'your batch'} is overdue.`
          : `Dear ${name}, the upcoming installment for ${data.batchName || 'your batch'} is due on ${L.formatDay(data.dueDate)}.`,
        'Paying on time keeps your live-class access, study materials and session recordings running without interruption.',
        'Pay securely online by UPI, debit/credit card or net banking.',
        data.accessLocked
          ? 'NOTE: Classroom access for this batch is on hold until the balance is settled. It restores automatically once the payment is recorded.'
          : '',
        'Already paid by bank transfer? Share the transfer reference with the accounts office and your ledger balance will be updated manually.',
      ],
      rows,
      cta: { label: 'Pay installment securely online', url: payUrl },
      signOffTeam: team,
    });

    return { html, text };
  },
};
