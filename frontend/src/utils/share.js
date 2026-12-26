import { fmtINR, fromPaise } from './money';

/**
 * Share-text builders for "Send on WhatsApp".
 *
 * WhatsApp accepts a TEXT body only (`https://wa.me/?text=`), so these produce
 * the summary a director would type by hand — in the flat, no-markdown style
 * that reads well on a phone. No URLs, no attachment links, no student emails:
 * the message is addressed to a person who may forward it.
 */

const RULE = '────────────';

export function duesSheetMessage({ collectedPaise = 0, receivablePaise = 0, overduePaise = 0, students = 0, batches = 0, institute }) {
  const lines = [
    institute ? `${institute} — Dues summary` : 'Dues summary',
    new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' }),
    RULE,
    `Collected     ${fmtINR(fromPaise(collectedPaise))}`,
    `Receivable    ${fmtINR(fromPaise(receivablePaise))}`,
    `Overdue       ${fmtINR(fromPaise(overduePaise))}`,
    RULE,
    `${students} student(s) across ${batches} batch(es)`,
  ];
  return lines.join('\n');
}

export function attendanceSummaryMessage({ batchName, month, present = 0, absent = 0, late = 0, percentage = 0, students = 0, institute }) {
  const lines = [
    institute ? `${institute} — Attendance` : 'Attendance register',
    `${batchName || 'Batch'} · ${month || new Date().toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })}`,
    RULE,
    `Students on roll  ${students}`,
    `Present           ${present}`,
    `Late              ${late}`,
    `Absent            ${absent}`,
    `Attendance        ${percentage}%`,
  ];
  return lines.join('\n');
}

export function receiptShareMessage({ receipt }) {
  if (!receipt) return '';
  const lines = [
    `${receipt.institute?.name || 'Fee receipt'} — Receipt ${receipt.receipt_no || receipt.receipt_number || receipt.id || ''}`,
    `Student: ${receipt.student_name || receipt.name || ''}`,
    `Batch: ${receipt.batch_name || ''}`,
    `Amount paid: ${fmtINR(receipt.amount || receipt.paid_amount || 0)}`,
    `Date: ${receipt.payment_date ? new Date(receipt.payment_date).toLocaleDateString('en-IN') : ''}`,
    RULE,
    'Pay online: https://wa.me/',
  ];
  // A receipt number alone is not personal data and is what the parent needs to
  // quote; the pay-online line is dropped when it would be a bare placeholder.
  return lines.filter(l => l !== 'Pay online: https://wa.me/').join('\n');
}

export function progressShareMessage({ data }) {
  if (!data) return '';
  const { student = {}, attendance = {}, homework = {}, financials = {}, institute = {} } = data;
  const lines = [
    `${institute.name || 'Acadynex'} — Progress note for ${student.name || 'student'}`,
    RULE,
    `Attendance   ${attendance.attendance_rate ?? 0}% (${attendance.attended ?? 0}/${attendance.total_held ?? 0} classes)`,
    `Homework     ${homework.submission_rate ?? 0}% submitted (${homework.submitted ?? 0}/${homework.total_assigned ?? 0})`,
    homework.average_grade ? `Average grade ${homework.average_grade}` : null,
    `Fees         ${fmtINR(financials.paid_amount || 0)} paid, ${fmtINR(financials.due_amount || 0)} due`,
    `Batches      ${(data.batches || []).map(b => b.name).filter(Boolean).join(', ')}`,
    RULE,
    'Generated from the Acadynex 360° progress card.',
  ];
  return lines.filter(Boolean).join('\n');
}
