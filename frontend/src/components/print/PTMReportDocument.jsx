import PrintSheet from './PrintSheet';

/**
 * PTMReportDocument — the printable Parent–Teacher Meeting report.
 *
 * This is deliberately separate from the on-screen 360 card: printing the card
 * itself produced a screenshot of the modal (scroll containers, buttons, dark
 * cards). The drawer renders this document hidden; its Print button lifts only
 * this subtree into a clean A4 window via utils/print.printElement().
 */

function toNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function sumField(rows, field) {
  let total = 0;
  let found = false;
  for (const row of rows || []) {
    const value = toNumber(row?.[field]);
    if (value === null) continue;
    total += value;
    found = true;
  }
  return found ? total : null;
}

function money(value) {
  const number = toNumber(value);
  if (number === null) return '—';
  return `₹${number.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
}

function shortDate(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

function gradeFromPercentage(value) {
  const number = toNumber(value);
  if (number === null) return '—';
  if (number >= 90) return 'A+';
  if (number >= 80) return 'A';
  if (number >= 70) return 'B+';
  if (number >= 60) return 'B';
  if (number >= 50) return 'C';
  return 'D';
}

function percentageOf(row) {
  const score = toNumber(row?.grade);
  const max = toNumber(row?.max_score);
  if (score === null || max === null || max <= 0) return null;
  return Math.round((score / max) * 1000) / 10;
}

function scoreLabel(row) {
  const score = toNumber(row?.grade);
  const max = toNumber(row?.max_score);
  if (score === null) return row?.submission_id ? 'Pending review' : 'Not submitted';
  return max === null ? String(score) : `${score} / ${max}`;
}

export default function PTMReportDocument({
  student = {},
  batches = [],
  attendance = {},
  homework = {},
  financials = {},
  institute = null,
  remarks = '',
}) {
  const batch = batches[0] || {};
  const attendanceRate = toNumber(attendance.attendance_rate);
  const averageScore = toNumber(homework.average_grade);
  const creditsUsed = sumField(batches, 'used_units');
  const creditsRemaining = sumField(batches, 'remaining_units');
  const creditsTotal = sumField(batches, 'total_units');
  const dueAmount = toNumber(financials.due_amount);
  const paidAmount = toNumber(financials.paid_amount);
  const assessments = Array.isArray(homework.recent) ? homework.recent.slice(0, 12) : [];
  const remarksText = String(remarks || '').trim();
  const studentName = student.name || 'Student';
  const rollNumber = student.roll_number || student.id || '—';

  return (
    <PrintSheet
      id="ptm-report-document"
      title="Parent–Teacher Meeting Report"
      subtitle={`Academic progress review${batch.batch_name ? ` · ${batch.batch_name}` : ''}`}
      institute={institute}
      meta={[
        { label: 'Student', value: studentName },
        { label: 'Roll no.', value: rollNumber },
        { label: 'Batch', value: batch.batch_name || '—' },
        { label: 'Programme', value: batch.course_title || batch.batch_name || '—' },
      ]}
      footerNote="Compiled from the live attendance, assessment and fee ledgers."
      className="hidden print:block"
      contentClassName="ptm-report"
    >
      <section className="ptm-summary">
        <div className="ptm-summary-item">
          <span className="ptm-summary-label">Attendance</span>
          <strong className="ptm-summary-value">
            {attendanceRate === null ? '—' : `${attendanceRate}%`}
          </strong>
          <span className="ptm-summary-note">
            {attendance.attended ?? 0} of {attendance.total_held ?? 0} classes attended
          </span>
        </div>

        <div className="ptm-summary-item">
          <span className="ptm-summary-label">Average score</span>
          <strong className="ptm-summary-value">
            {averageScore === null ? '—' : `${averageScore}%`}
          </strong>
          <span className="ptm-summary-note">
            {homework.submitted ?? 0} of {homework.total_assigned ?? 0} tasks submitted
          </span>
        </div>

        <div className="ptm-summary-item">
          <span className="ptm-summary-label">Credits</span>
          <strong className="ptm-summary-value">
            {creditsUsed === null ? '—' : creditsUsed} / {creditsTotal === null ? '—' : creditsTotal}
          </strong>
          <span className="ptm-summary-note">
            {creditsRemaining === null ? '—' : creditsRemaining} remaining
          </span>
        </div>

        <div className="ptm-summary-item">
          <span className="ptm-summary-label">Dues</span>
          <strong className="ptm-summary-value">{money(dueAmount)}</strong>
          <span className="ptm-summary-note">Paid {money(paidAmount)}</span>
        </div>
      </section>

      <section className="ptm-section">
        <h2 className="ptm-section-title">Subjects &amp; assessments</h2>
        <table className="ptm-table">
          <thead>
            <tr>
              <th>Subject / assessment</th>
              <th>Batch</th>
              <th>Date</th>
              <th className="ptm-num">Score</th>
              <th>Grade</th>
            </tr>
          </thead>
          <tbody>
            {assessments.length === 0 ? (
              <tr>
                <td colSpan={5}>No assessments recorded yet.</td>
              </tr>
            ) : (
              assessments.map((row, index) => {
                const percentage = percentageOf(row);
                return (
                  <tr key={row.id || index}>
                    <td>{row.title || 'Assessment'}</td>
                    <td>{row.batch_name || batch.batch_name || '—'}</td>
                    <td>{row.submitted_at ? shortDate(row.submitted_at) : shortDate(row.due_date)}</td>
                    <td className="ptm-num">
                      {scoreLabel(row)}
                      {percentage === null ? '' : ` (${percentage}%)`}
                    </td>
                    <td>{row.letter_grade || gradeFromPercentage(percentage)}</td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </section>

      {remarksText && (
        <section className="ptm-section">
          <h2 className="ptm-section-title">Teacher remarks</h2>
          <p className="ptm-remarks">{remarksText}</p>
        </section>
      )}

      <div className="ptm-signatures">
        <div className="ptm-signature">
          <div className="ptm-signature-line" />
          <p className="ptm-signature-role">Class Teacher / Mentor</p>
          <p className="ptm-signature-name">{institute?.signatory || 'Academic Desk'}</p>
        </div>
        <div className="ptm-signature">
          <div className="ptm-signature-line" />
          <p className="ptm-signature-role">Parent / Guardian</p>
          <p className="ptm-signature-name">Signature &amp; date</p>
        </div>
      </div>
    </PrintSheet>
  );
}
