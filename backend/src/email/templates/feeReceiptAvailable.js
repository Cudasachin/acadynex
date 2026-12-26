/**
 * feeReceiptAvailable.js — GST fee receipt ready for download. Category
 * transactional: it is a tax document, so it is never opt-in-able.
 */

'use strict';

const L = require('./_layout');

module.exports = {
  key: 'fee_receipt_available',
  category: 'transactional',

  subject(data) {
    return data.receiptNumber
      ? `Your fee receipt ${data.receiptNumber} is ready`
      : 'Your fee receipt is ready';
  },

  render(data, ctx) {
    const name = data.name || 'there';
    const receiptUrl = ctx.url(data.receiptPath || '/dashboard/my-payments');
    const team = 'Accounts Office';

    const rows = [
      { label: 'Receipt number', value: data.receiptNumber || '' },
      { label: 'Amount received', value: data.amount !== undefined && data.amount !== null ? L.inr(data.amount) : '' },
      { label: 'Receipt date', value: L.formatDay(data.receiptDate) },
      { label: 'Payment mode', value: data.paymentMethod || '' },
      { label: 'Towards', value: data.batchName || data.courseTitle || '' },
      ctx.institute.gstin ? { label: 'GSTIN', value: ctx.institute.gstin } : null,
    ];

    const html = L.shell({
      ctx,
      preheader: 'A numbered GST receipt is available for your payment.',
      title: 'Your fee receipt is ready',
      blocks: [
        L.p(`Dear ${L.esc(name)}, thank you for your payment. A numbered receipt is now available in your portal.`),
        L.kv(rows.filter(Boolean)),
        L.p('Open the receipt in your payments dashboard to view or print it. It carries the institute GSTIN and the CGST/SGST split.'),
        L.p('This email is an acknowledgement; the receipt page in your portal is the authoritative document.', 'color:#5b6472;font-size:14px;'),
        L.signOff(ctx, team),
      ],
      cta: { url: receiptUrl, label: 'View my receipt' },
    });

    const text = L.textShell({
      ctx,
      title: 'Your fee receipt is ready',
      paragraphs: [
        `Dear ${name}, thank you for your payment. A numbered receipt is now available in your portal.`,
        'Open the receipt in your payments dashboard to view or print it. It carries the institute GSTIN and the CGST/SGST split.',
        'This email is an acknowledgement; the receipt page in your portal is the authoritative document.',
        'RECEIPT DETAILS',
      ],
      rows: rows.filter(Boolean),
      cta: { label: 'View my receipt', url: receiptUrl },
      signOffTeam: team,
    });

    return { html, text };
  },
};
