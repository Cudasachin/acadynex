import { useState, useEffect } from 'react';
import toast from 'react-hot-toast';
import { Printer } from 'lucide-react';
import api from '../services/api';
import Card from './Card';
import Badge from './Badge';
import Button from './Button';
import PTMReportDocument from './print/PTMReportDocument';
import { printElement } from '../utils/print';

function fmtINR(val) {
  const num = parseFloat(val || 0);
  return '₹' + num.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export default function Student360ProgressCard({ userId }) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [mentorRemarks, setMentorRemarks] = useState(
    'Demonstrates consistent engagement in live sessions. Actively completes coursework on schedule.'
  );

  useEffect(() => {
    if (!userId) return undefined;
    let cancelled = false;
    // No synchronous setState (it cascades a render) and a response that lands
    // after the card is gone is dropped.
    api.get(`/admin/users/${userId}/progress-360`)
      .then((res) => { if (!cancelled) setData(res.data); })
      .catch((err) => {
        if (cancelled) return;
        console.error('Failed to load 360 progress card:', err);
        toast.error('Failed to load 360° progress data');
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [userId]);

  const handlePrint = () => {
    // Print only the dedicated A4 document. The old window.print() captured
    // the modal shell, buttons and scroll containers as a screenshot.
    printElement('ptm-report-document', { title: 'Parent–Teacher Meeting Report' });
  };

  if (loading) {
    return (
      <div className="py-16 text-center text-xs text-ink-3">
        <div className="w-8 h-8 border-4 border-acc border-t-transparent rounded-full animate-spin mx-auto mb-2" />
        Analyzing student 360° academic performance...
      </div>
    );
  }

  if (!data) {
    return (
      <div className="py-12 text-center text-xs text-bad">
        Unable to load student progress data.
      </div>
    );
  }

  const { student, batches, attendance, homework, financials, institute } = data;
  const attRate = attendance.attendance_rate;
  const attVariant = attRate >= 85 ? 'success' : attRate >= 70 ? 'warning' : 'danger';
  const hwRate = homework.submission_rate;
  const hwVariant = hwRate >= 80 ? 'success' : hwRate >= 60 ? 'warning' : 'danger';

  return (
    <>
      <div className="space-y-5" id="ptm-report-card">
      {/* Top Controls (Hidden in Print) */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 bg-slab rounded-inner border border-hair print:hidden">
        <div>
          <span className="text-micro font-bold uppercase tracking-wider text-primary font-mono">
            PTM Comprehensive Dossier
          </span>
          <h3 className="text-label-sm font-bold text-ink mt-0.5">
            Student 360° Academic Performance Card
          </h3>
        </div>
        <Button size="xs" variant="primary" onClick={handlePrint} className="flex items-center gap-1.5">
          <Printer className="w-3.5 h-3.5" /> Print PTM Report Card
        </Button>
      </div>

      {/* Official Header for Printable Report (Visible in Print) */}
      <div className="hidden print:block border-b-2 border-ink pb-4 space-y-1">
        <div className="flex justify-between items-start">
          <div>
            <h1 className="text-h3 font-black text-ink uppercase tracking-tight">{institute.name}</h1>
            <p className="text-xs text-ink-3">{institute.address}</p>
            <p className="text-micro text-ink-4">Helpline: {institute.phone} • Email: {institute.email}</p>
          </div>
          <div className="text-right">
            <span className="inline-block px-3 py-1 bg-ink text-white font-bold text-xs uppercase tracking-wider font-mono">
              PTM Progress Card
            </span>
            <p className="text-micro text-ink-3 mt-1">
              Date: {new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}
            </p>
          </div>
        </div>
      </div>

      {/* Student Identity Banner */}
      <div className="p-4 rounded-inner bg-card border border-hair flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-full bg-primary/10 text-primary font-black text-base flex items-center justify-center shrink-0">
            {student.name.charAt(0).toUpperCase()}
          </div>
          <div>
            <h4 className="font-bold text-label-sm text-ink">{student.name}</h4>
            <p className="text-xs text-ink-3 font-mono">{student.email} • {student.phone || 'No phone'}</p>
          </div>
        </div>
        <div className="text-left sm:text-right">
          <p className="text-micro font-bold text-ink-4 uppercase tracking-wider">Active Cohort</p>
          <p className="text-xs font-semibold text-ink">
            {batches[0]?.batch_name || 'Enrolled Student'}
          </p>
          <p className="text-micro text-ink-3">{batches[0]?.course_title || 'Live Program'}</p>
        </div>
      </div>

      {/* 3-Pillar KPI Band */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {/* Pillar 1: Attendance */}
        <Card className="p-4 space-y-2 border-l-4 border-l-primary">
          <div className="flex items-center justify-between">
            <span className="text-micro uppercase font-bold text-ink-4 tracking-wider">
              1. Live Attendance
            </span>
            <Badge variant={attVariant}>{attRate}%</Badge>
          </div>
          <p className="text-2xl font-bold font-mono text-ink">
            {attendance.attended} <span className="text-xs text-ink-3 font-normal">/ {attendance.total_held} held</span>
          </p>
          <div className="flex justify-between text-micro text-ink-3 font-mono pt-1 border-t border-hair">
            <span className="text-warn-ink font-semibold">{attendance.late} Late</span>
            <span className="text-bad-ink font-semibold">{attendance.absent} Absent</span>
          </div>
        </Card>

        {/* Pillar 2: Homework */}
        <Card className="p-4 space-y-2 border-l-4 border-l-ok">
          <div className="flex items-center justify-between">
            <span className="text-micro uppercase font-bold text-ink-4 tracking-wider">
              2. Homework & Tasks
            </span>
            <Badge variant={hwVariant}>{hwRate}%</Badge>
          </div>
          <p className="text-2xl font-bold font-mono text-ink">
            {homework.submitted} <span className="text-xs text-ink-3 font-normal">/ {homework.total_assigned} tasks</span>
          </p>
          <div className="flex justify-between text-micro text-ink-3 font-mono pt-1 border-t border-hair">
            <span>Avg Grade: <strong className="text-ok-ink">{homework.average_grade ? `${homework.average_grade}%` : 'N/A'}</strong></span>
            <span className="text-warn-ink">{homework.pending} Pending</span>
          </div>
        </Card>

        {/* Pillar 3: Financials */}
        <Card className="p-4 space-y-2 border-l-4 border-l-purple-500">
          <div className="flex items-center justify-between">
            <span className="text-micro uppercase font-bold text-ink-4 tracking-wider">
              3. Fee Standing
            </span>
            <Badge variant={financials.status === 'completed' ? 'ok' : financials.status === 'partial' ? 'warn' : 'bad'}>
              {financials.status === 'completed' ? 'Fully Paid' : financials.status === 'partial' ? 'Partial' : 'Dues Pending'}
            </Badge>
          </div>
          <p className="text-2xl font-bold font-mono text-ink">
            {fmtINR(financials.paid_amount)}
          </p>
          <div className="flex justify-between text-micro text-ink-3 font-mono pt-1 border-t border-hair">
            <span>Total: {fmtINR(financials.total_fee)}</span>
            <span className={financials.due_amount > 0 ? 'text-bad-ink font-bold' : 'text-ok-ink'}>
              Due: {fmtINR(financials.due_amount)}
            </span>
          </div>
        </Card>
      </div>

      {/* Two Column Breakdown: Live Classes & Homework Tasks */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Recent Class Attendance Log */}
        <Card className="p-4 space-y-3">
          <h4 className="text-fine font-bold text-ink uppercase tracking-wider flex items-center justify-between">
            <span>Recent Live Sessions</span>
            <span className="text-micro text-ink-4 font-normal">Last {attendance.recent.length} sessions</span>
          </h4>

          {attendance.recent.length === 0 ? (
            <p className="py-6 text-center text-xs text-ink-4">No sessions recorded yet.</p>
          ) : (
            <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
              {attendance.recent.map(cls => (
                <div key={cls.id} className="p-2 rounded-ctrl bg-slab flex items-center justify-between text-xs">
                  <div className="min-w-0 pr-2">
                    <p className="font-semibold text-ink truncate text-micro">{cls.title}</p>
                    <p className="text-micro text-ink-4 font-mono">
                      {new Date(cls.scheduled_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })}
                    </p>
                  </div>
                  <span className={`text-micro font-bold px-2 py-0.5 rounded-full shrink-0 ${
                    cls.status === 'present' ? 'bg-ok-tint text-ok-ink' :
                    cls.status === 'late' ? 'bg-warn-tint text-warn-ink' :
                    'bg-bad-tint text-bad-ink'
                  }`}>
                    {cls.status === 'present' ? 'Present' : cls.status === 'late' ? 'Late' : 'Absent'}
                  </span>
                </div>
              ))}
            </div>
          )}
        </Card>

        {/* Recent Homework Submissions */}
        <Card className="p-4 space-y-3">
          <h4 className="text-fine font-bold text-ink uppercase tracking-wider flex items-center justify-between">
            <span>Homework Evaluations</span>
            <span className="text-micro text-ink-4 font-normal">Last {homework.recent.length} tasks</span>
          </h4>

          {homework.recent.length === 0 ? (
            <p className="py-6 text-center text-xs text-ink-4">No homework tasks assigned yet.</p>
          ) : (
            <div className="space-y-1.5 max-h-56 overflow-y-auto pr-1">
              {homework.recent.map(hw => (
                <div key={hw.id} className="p-2 rounded-ctrl bg-slab flex items-center justify-between text-xs">
                  <div className="min-w-0 pr-2">
                    <p className="font-semibold text-ink truncate text-micro">{hw.title}</p>
                    <p className="text-micro text-ink-4">
                      {hw.submission_id ? `Submitted: ${new Date(hw.submitted_at).toLocaleDateString('en-IN')}` : 'Not submitted'}
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    {hw.grade !== null ? (
                      <span className="font-mono font-bold text-ok-ink text-micro">
                        {hw.grade} / {hw.max_score}
                      </span>
                    ) : hw.submission_id ? (
                      <span className="text-micro font-semibold text-warn-ink">Pending Review</span>
                    ) : (
                      <span className="text-micro font-semibold text-bad-ink">Overdue</span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
      </div>

      {/* Teacher / Mentor Remarks Box */}
      <Card className="p-4 space-y-2">
        <label className="block text-xs font-bold text-ink uppercase tracking-wider">
          Mentor / Teacher Remarks (Included on Report Card)
        </label>
        <textarea
          rows="2"
          value={mentorRemarks}
          onChange={(e) => setMentorRemarks(e.target.value)}
          className="w-full p-2.5 rounded-ctrl border border-hair bg-slab text-xs text-ink focus:outline-none focus:border-acc resize-none"
          placeholder="Enter teacher comments for parent discussion..."
        />
      </Card>

      {/* Signatures & Seal (Included in Print) */}
      <div className="pt-8 border-t border-hair grid grid-cols-2 gap-8 text-center">
        <div className="space-y-1">
          <div className="h-10 border-b border-ink/40 w-44 mx-auto mb-1 flex items-end justify-center">
            <span className="font-serif italic text-ink-3 text-xs">Academic Desk</span>
          </div>
          <p className="text-xs font-bold text-ink">{institute.signatory}</p>
          <p className="text-micro text-ink-4">Instructor / Batch Coordinator</p>
        </div>

        <div className="space-y-1">
          <div className="h-10 border-b border-ink/40 w-44 mx-auto mb-1 flex items-end justify-center">
            <span className="font-serif italic text-ink-4 text-micro">—</span>
          </div>
          <p className="text-xs font-bold text-ink">Parent / Guardian Signature</p>
          <p className="text-micro text-ink-4">Acknowledgement of Progress Review</p>
        </div>
      </div>
    </div>

      <PTMReportDocument
        student={student}
        batches={batches}
        attendance={attendance}
        homework={homework}
        financials={financials}
        institute={institute}
        remarks={mentorRemarks}
      />
    </>
  );
}
