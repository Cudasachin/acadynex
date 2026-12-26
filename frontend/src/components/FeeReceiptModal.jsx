import { useState, useEffect } from 'react';
import toast from 'react-hot-toast';
import Button from './Button';
import Modal from './Modal';
import PrintSheet from './print/PrintSheet';
import api from '../services/api';
import { printElement } from '../utils/print';

function fmtPrice(n) {
  return (
    '₹' +
    parseFloat(n || 0).toLocaleString('en-IN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })
  );
}

export default function FeeReceiptModal({ paymentId, onClose }) {
  const [receipt, setReceipt] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!paymentId) return;

    let cancelled = false;

    api
      .get(`/payments/${paymentId}/receipt`)
      .then((res) => {
        if (!cancelled) setReceipt(res.data);
      })
      .catch((err) => {
        if (cancelled) return;
        console.error('Failed to load receipt:', err);
        toast.error('Failed to load fee receipt');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [paymentId]);

  const handlePrint = () => {
    printElement('gst-fee-receipt', { title: 'Fee receipt' });
  };

  const receiptDate = receipt
    ? new Date(receipt.receipt.date).toLocaleDateString('en-IN', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      })
    : null;
  const documentTitle = receipt?.institute?.gst_registered
    ? 'Official Tax Invoice & Receipt'
    : 'Official Fee Receipt';

  return (
    <Modal
      open
      onClose={onClose}
      size="lg"
      title={receipt ? documentTitle : 'Fee Receipt'}
      subtitle={
        receipt
          ? `${receipt.receipt.receipt_number} · ${receipt.student.name}`
          : 'Generating verified receipt…'
      }
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button size="sm" variant="secondary" onClick={onClose}>
            Close
          </Button>
          <Button size="sm" variant="primary" onClick={handlePrint} disabled={loading || !receipt}>
            Print / Save PDF
          </Button>
        </div>
      }
    >
      <PrintSheet
        id="gst-fee-receipt"
        title={receipt ? documentTitle : 'Fee Receipt'}
        subtitle={
          receipt
            ? `${receipt.student.name} · ${receipt.batch.course_title || receipt.batch.name}`
            : undefined
        }
        institute={receipt?.institute}
        meta={receipt ? [
          { label: 'Receipt no.', value: receipt.receipt.receipt_number },
          { label: 'Receipt date', value: receiptDate },
          { label: 'Student', value: receipt.student.name },
          { label: 'Program', value: receipt.batch.name || receipt.batch.course_title },
        ] : []}
        footerNote="Computer-generated receipt. Fees once paid are non-refundable."
        contentClassName="space-y-6"
      >
        {loading ? (
          <div className="py-20 text-center text-xs text-ink-3">
            <div className="w-8 h-8 border-4 border-acc border-t-transparent rounded-full animate-spin mx-auto mb-2" />
            Generating verified tax receipt...
          </div>
        ) : receipt ? (
          <div className="space-y-6 text-xs text-ink">
            {/* Institute + invoice meta (the PrintSheet header replaces this in print) */}
            <div className="flex flex-col sm:flex-row justify-between items-start gap-4 pb-6 border-b-2 border-hair print:hidden">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <div className="w-8 h-8 rounded-ctrl bg-primary text-on-acc font-bold flex items-center justify-center text-sm shadow-e-card">
                    E
                  </div>
                  <h1 className="text-h4 font-black text-ink tracking-tight uppercase">
                    {receipt.institute.name}
                  </h1>
                </div>
                <p className="text-micro text-ink-3 max-w-sm leading-relaxed">
                  {receipt.institute.address}
                </p>
                <div className="text-micro text-ink-4 space-x-3 pt-0.5">
                  {receipt.institute.gstin && (
                    <>
                      <span>
                        GSTIN: <strong className="font-mono text-ink font-semibold">
                          {receipt.institute.gstin}
                        </strong>
                      </span>
                      <span>•</span>
                    </>
                  )}
                  {receipt.institute.email && (
                    <span>
                      Email: <strong className="text-ink">{receipt.institute.email}</strong>
                    </span>
                  )}
                </div>
              </div>

              <div className="text-right sm:self-center border-l-2 sm:border-l-0 sm:pl-0 pl-3 border-acc">
                <span className="inline-block px-3 py-1 rounded-full bg-primary/10 text-primary font-bold text-micro uppercase tracking-wider mb-1.5 font-mono">
                  {receipt.institute.gst_registered ? 'Tax Invoice & Receipt' : 'Fee Receipt'}
                </span>
                <p className="text-xs font-mono font-bold text-ink">{receipt.receipt.receipt_number}</p>
                <p className="text-micro text-ink-3">
                  Date: {receiptDate}
                </p>
              </div>
            </div>

            {/* Student + cohort */}
            <div className="grid grid-cols-2 gap-4 p-4 rounded-inner bg-slab border border-hair">
              <div>
                <p className="text-micro font-bold uppercase tracking-wider text-ink-4">Student Details</p>
                <p className="text-sm font-bold text-ink mt-0.5">{receipt.student.name}</p>
                <p className="text-micro text-ink-3">{receipt.student.email}</p>
                <p className="text-micro text-ink-4 font-mono">{receipt.student.phone}</p>
              </div>

              <div>
                <p className="text-micro font-bold uppercase tracking-wider text-ink-4">Program / Cohort</p>
                <p className="text-sm font-bold text-ink mt-0.5">{receipt.batch.course_title}</p>
                <p className="text-micro text-ink-3">{receipt.batch.name}</p>
                <p className="text-micro font-mono text-acc-ink font-semibold mt-0.5">
                  Txn ID: {receipt.receipt.transaction_id}
                </p>
              </div>
            </div>

            {/* Line items */}
            <div className="border border-hair rounded-inner overflow-x-auto overscroll-contain">
              <table className="w-full min-w-[560px] text-left border-collapse">
                <thead className="bg-slab text-micro uppercase font-bold text-ink-4 border-b border-hair">
                  <tr>
                    <th className="py-2.5 px-3">Description</th>
                    <th className="py-2.5 px-3 text-center">SAC Code</th>
                    <th className="py-2.5 px-3 text-right">Taxable Value</th>
                    <th className="py-2.5 px-3 text-right">CGST (9%)</th>
                    <th className="py-2.5 px-3 text-right">SGST (9%)</th>
                    <th className="py-2.5 px-3 text-right">Total Amount</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-hair">
                  <tr>
                    <td className="py-3 px-3">
                      <p className="font-semibold text-ink">{receipt.receipt.notes}</p>
                      <p className="text-micro text-ink-4">Live Interactive Classes, Study Materials & Mentorship</p>
                    </td>
                    <td className="py-3 px-3 text-center font-mono text-micro text-ink-3">999293</td>
                    <td className="py-3 px-3 text-right font-mono font-semibold">{fmtPrice(receipt.receipt.base_amount)}</td>
                    <td className="py-3 px-3 text-right font-mono text-ink-3">{fmtPrice(receipt.receipt.cgst_amount)}</td>
                    <td className="py-3 px-3 text-right font-mono text-ink-3">{fmtPrice(receipt.receipt.sgst_amount)}</td>
                    <td className="py-3 px-3 text-right font-mono font-bold text-ink">
                      {fmtPrice(receipt.receipt.total_amount)}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            {!receipt.institute.gst_registered && (
              <p className="text-micro text-ink-4">
                This institute has not configured a GSTIN, so this is a fee receipt and
                not a tax invoice. Add the GSTIN in Settings to issue tax invoices.
              </p>
            )}

            {/* Payment status + totals */}
            <div className="flex flex-col sm:flex-row justify-between items-start gap-4 pt-2">
              <div className="space-y-1.5 max-w-xs">
                <div className="flex items-center gap-2">
                  <span className="text-micro uppercase font-bold tracking-wider text-ink-4">Payment Mode:</span>
                  <span className="text-xs font-semibold capitalize px-2 py-0.5 rounded bg-tile text-ink">
                    {receipt.receipt.payment_method}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-micro uppercase font-bold tracking-wider text-ink-4">Payment Status:</span>
                  <span
                    className={`text-micro font-bold uppercase tracking-wider px-2 py-0.5 rounded-full ${
                      receipt.receipt.due_amount <= 0 ? 'bg-ok-tint text-ok-ink' : 'bg-warn-tint text-warn-ink'
                    }`}
                  >
                    {receipt.receipt.due_amount <= 0 ? 'Paid in Full' : 'Partially Paid'}
                  </span>
                </div>
                {receipt.receipt.due_amount > 0 && (
                  <p className="text-micro text-bad font-semibold">
                    Remaining Dues: {fmtPrice(receipt.receipt.due_amount)}
                  </p>
                )}
              </div>

              <div className="w-full sm:w-60 bg-slab p-3.5 rounded-inner border border-hair space-y-1 text-right">
                <div className="flex justify-between text-micro text-ink-3">
                  <span>Taxable Base:</span>
                  <span className="font-mono">{fmtPrice(receipt.receipt.base_amount)}</span>
                </div>
                <div className="flex justify-between text-micro text-ink-3">
                  <span>GST (CGST + SGST 18%):</span>
                  <span className="font-mono">{fmtPrice(receipt.receipt.cgst_amount + receipt.receipt.sgst_amount)}</span>
                </div>
                <div className="flex justify-between text-xs font-bold text-ink pt-1.5 border-t border-hair">
                  <span>Amount Received:</span>
                  <span className="text-sm font-mono text-primary">{fmtPrice(receipt.receipt.total_amount)}</span>
                </div>
              </div>
            </div>

            {/* Footer */}
            <div className="pt-8 border-t border-hair flex flex-col sm:flex-row justify-between items-end gap-6">
              <div className="text-micro text-ink-4 space-y-1 max-w-sm">
                <p>• This is a system-generated computer receipt issued in compliance with GST Rules.</p>
                <p>• Fees once paid are non-refundable and subject to the terms of enrollment.</p>
                <p>• Keep this receipt for examination registration and tax filing records.</p>
              </div>

              <div className="text-center sm:text-right min-w-[180px]">
                <div className="h-10 border-b border-ink/40 w-44 mx-auto sm:ml-auto mb-1 flex items-end justify-center">
                  <span className="font-serif italic text-ink-3 text-xs tracking-wider">Acadynex Accounts</span>
                </div>
                <p className="text-micro font-bold text-ink">{receipt.institute.authorized_signatory}</p>
                <p className="text-micro text-ink-4">Authorized Signature & Seal</p>
              </div>
            </div>
          </div>
        ) : (
          <div className="py-16 text-center text-xs text-bad">Receipt record not found.</div>
        )}
      </PrintSheet>
    </Modal>
  );
}
