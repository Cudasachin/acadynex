import { useState, useEffect } from 'react';
import toast from 'react-hot-toast';
import api from '../services/api';
import Modal from './Modal';
import Card from './Card';
import Badge from './Badge';
import Button from './Button';
import CertificateModal from './CertificateModal';
import StudentIDCardModal from './StudentIDCardModal';
import Student360ProgressCard from './Student360ProgressCard';
import {
  TrophyIcon,
  MegaphoneIcon,
  GraduationIcon,
  CheckCircleIcon,
  CalendarIcon,
  BookIcon,
  CashIcon,
  CreditCardIcon,
} from './Icon';

function fmtDate(d) {
  if (!d) return '—';
  return new Date(d).toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function fmtINR(val) {
  const num = parseFloat(val || 0);
  return '₹' + num.toLocaleString('en-IN', { maximumFractionDigits: 0 });
}

/**
 * StudentDetailDrawer — Comprehensive Student Dossier, 1-Click Certificate
 * Generator & Weekly Parent Digest Preview / Dispatcher.
 */
export default function StudentDetailDrawer({
  open: openProp,
  isOpen,
  onClose,
  studentId: studentIdProp,
  userId,
  student: studentProp,
  batchId: batchIdProp,
  batchName: batchNameProp,
  courseTitle: courseTitleProp,
}) {
  const open = openProp !== undefined ? openProp : isOpen !== undefined ? isOpen : true;
  const resolvedStudentId = studentIdProp || userId || studentProp?.id || studentProp?.student_id;

  const [profile, setProfile] = useState(null);
  const [progress360, setProgress360] = useState(null);
  const [loadedForId, setLoadedForId] = useState(null);
  const [activeTab, setActiveTab] = useState('overview');

  // Certificate Modal state
  const [showCertificateModal, setShowCertificateModal] = useState(false);

  // ID Card Modal state
  const [showIdCardModal, setShowIdCardModal] = useState(false);

  // Parent Weekly Digest state
  const [showDigestModal, setShowDigestModal] = useState(false);
  const [digestData, setDigestData] = useState(null);
  const [digestLoading, setDigestLoading] = useState(false);
  const [sendingDigest, setSendingDigest] = useState(false);

  useEffect(() => {
    if (!open || !resolvedStudentId) return undefined;
    let cancelled = false;
    Promise.all([
      api.get(`/admin/users/${resolvedStudentId}/profile`).then((r) => r.data).catch(() => null),
      api.get(`/admin/users/${resolvedStudentId}/progress-360`).then((r) => r.data).catch(() => null),
    ]).then(([prof, prog]) => {
      if (cancelled) return;
      if (prof) setProfile(prof);
      if (prog) setProgress360(prog);
      setLoadedForId(resolvedStudentId);
    });
    return () => {
      cancelled = true;
    };
  }, [open, resolvedStudentId]);

  const loading = Boolean(open && resolvedStudentId && loadedForId !== resolvedStudentId);

  const studentObj =
    profile?.user ||
    progress360?.student ||
    studentProp || {
      id: resolvedStudentId,
      name: 'Student',
      email: '',
      phone: '',
    };

  const firstBatch =
    progress360?.batches?.[0] ||
    profile?.paidEnrollments?.[0] ||
    null;

  const resolvedBatchId =
    batchIdProp ||
    firstBatch?.batch_id ||
    firstBatch?.id ||
    studentProp?.batch_id ||
    studentProp?.student_batch_ids?.[0] ||
    null;

  const resolvedBatchName =
    batchNameProp ||
    firstBatch?.batch_name ||
    studentProp?.batch_name ||
    'Active Cohort';

  const resolvedCourseTitle =
    courseTitleProp ||
    firstBatch?.course_title ||
    studentProp?.course_title ||
    resolvedBatchName;

  const avgGrade = progress360?.homework?.average_grade ?? null;
  const computedGradeLabel =
    avgGrade === null
      ? 'A (Merit)'
      : avgGrade >= 90
      ? 'A+ (Distinction)'
      : avgGrade >= 80
      ? 'A (First Class)'
      : avgGrade >= 70
      ? 'B+ (Merit)'
      : 'Completed';

  const handleOpenParentDigest = async () => {
    setShowDigestModal(true);
    if (!resolvedStudentId) return;
    setDigestLoading(true);
    try {
      const params = {};
      if (resolvedBatchId) params.batch_id = resolvedBatchId;
      const res = await api.get(`/reports/digest/${resolvedStudentId}`, { params });
      setDigestData(res.data?.digest || res.data);
    } catch {
      // Fallback to 360 progress snapshot if no digest row or batch param missing
      setDigestData({
        student_name: studentObj.name,
        batch_name: resolvedBatchName,
        course_title: resolvedCourseTitle,
        week_label: 'Current Academic Week',
        attendance: {
          attended: progress360?.attendance?.attended ?? 0,
          held: progress360?.attendance?.total_held ?? 0,
          rate: progress360?.attendance?.attendance_rate ?? 100,
        },
        homework: {
          submitted: progress360?.homework?.submitted ?? 0,
          assigned: progress360?.homework?.total_assigned ?? 0,
          avg_score: progress360?.homework?.average_grade ?? null,
        },
        financials: {
          paid_amount: progress360?.financials?.paid_amount ?? 0,
          due_amount: progress360?.financials?.due_amount ?? 0,
          status: progress360?.financials?.status ?? 'completed',
        },
      });
    } finally {
      setDigestLoading(false);
    }
  };

  const handleSendDigestNow = async () => {
    if (!resolvedStudentId) return;
    setSendingDigest(true);
    try {
      const payload = {
        student_id: resolvedStudentId,
        dry_run: false,
      };
      if (resolvedBatchId) payload.batch_id = resolvedBatchId;
      await api.post('/reports/digest/run', payload);
      toast.success(`Weekly parent digest dispatched for ${studentObj.name}`);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Could not dispatch parent digest');
    } finally {
      setSendingDigest(false);
    }
  };

  if (!open) return null;

  return (
    <>
      <Modal
        open={open}
        onClose={onClose}
        title={studentObj?.name || 'Student Dossier'}
        subtitle={studentObj?.email || 'Academic & Financial 360° Overview'}
        size="xl"
      >
        <div className="space-y-5">
          {/* Student Header & Action Strip */}
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 p-4 rounded-inner bg-inset border border-hair">
            <div className="flex items-center gap-3.5 min-w-0">
              <div className="w-12 h-12 rounded-inner bg-acc-tint text-acc border border-acc-hair grid place-items-center font-bold text-lg font-display shrink-0">
                {(studentObj?.name || 'S').charAt(0).toUpperCase()}
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <h3 className="text-h5 font-bold text-ink font-display truncate">
                    {studentObj?.name}
                  </h3>
                  <Badge variant="ok" dot>
                    {studentObj?.role || 'student'}
                  </Badge>
                </div>
                <p className="text-xs text-ink-3 font-mono truncate mt-0.5">
                  {studentObj?.email || 'No email'}{' '}
                  {studentObj?.phone ? `• ${studentObj.phone}` : ''}
                </p>
                <p className="text-micro text-ink-4 font-mono mt-0.5">
                  Cohort: <span className="text-ink-2 font-semibold">{resolvedBatchName}</span> • Joined {fmtDate(studentObj?.created_at)}
                </p>
              </div>
            </div>

            {/* Primary Drawer Actions */}
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => setShowIdCardModal(true)}
                className="flex items-center gap-1.5"
              >
                <CreditCardIcon className="w-4 h-4" />
                ID Card
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={handleOpenParentDigest}
              >
                <MegaphoneIcon className="w-4 h-4" />
                Parent Digest
              </Button>
              <Button
                size="sm"
                variant="primary"
                onClick={() => setShowCertificateModal(true)}
              >
                <TrophyIcon className="w-4 h-4" />
                Issue Certificate
              </Button>
            </div>
          </div>

          {/* Section Switcher Tabs */}
          <div className="inline-flex p-1 bg-inset border border-hair rounded-full gap-1">
            {[
              { id: 'overview', label: '360° Progress Dossier' },
              { id: 'enrollments', label: `Enrollments (${profile?.paidEnrollments?.length || progress360?.batches?.length || 0})` },
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setActiveTab(t.id)}
                className={`px-4 py-1.5 rounded-full text-xs font-semibold transition-all duration-160 cursor-pointer ${
                  activeTab === t.id
                    ? 'bg-card text-ink shadow-e-pill border border-hair'
                    : 'text-ink-3 hover:text-ink'
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>

          {/* Tab Body */}
          {loading ? (
            <div className="py-12 text-center text-xs text-ink-3 font-mono">
              Loading student academic dossier...
            </div>
          ) : activeTab === 'overview' ? (
            <Student360ProgressCard userId={resolvedStudentId} />
          ) : (
            <div className="space-y-3">
              {(profile?.paidEnrollments || progress360?.batches || []).length === 0 ? (
                <div className="p-8 text-center text-xs text-ink-4 border border-hair rounded-card bg-card">
                  No active batch enrollments found for this student.
                </div>
              ) : (
                (profile?.paidEnrollments || progress360?.batches || []).map((b, idx) => (
                  <Card key={b.batch_id || b.id || idx} className="p-4">
                    <div className="flex items-center justify-between gap-3">
                      <div>
                        <p className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4">
                          Course: {b.language || 'General'}{b.level ? ` • Sub-Course: ${b.level}` : ''}
                        </p>
                        <h4 className="text-label-sm font-bold text-ink mt-0.5">
                          {b.batch_name || b.name}
                        </h4>
                        <p className="text-xs text-ink-3 mt-0.5">
                          {b.course_title || ''}
                        </p>
                      </div>
                      <div className="text-right font-mono text-xs">
                        <Badge variant={b.batch_is_active !== false ? 'ok' : 'neutral'}>
                          {b.batch_is_active !== false ? 'Active' : 'Completed'}
                        </Badge>
                        <p className="text-micro text-ink-3 mt-1 tabular-nums">
                          Enrolled: {fmtDate(b.enrolled_at || b.start_date)}
                        </p>
                      </div>
                    </div>
                  </Card>
                ))
              )}
            </div>
          )}
        </div>
      </Modal>

      {/* 1-Click Course Completion & Merit Certificate Modal */}
      <CertificateModal
        open={showCertificateModal}
        onClose={() => setShowCertificateModal(false)}
        student={{
          ...studentObj,
          batch_name: resolvedBatchName,
          course_title: resolvedCourseTitle,
        }}
        batchName={resolvedBatchName}
        courseTitle={resolvedCourseTitle}
        grade={computedGradeLabel}
        percentage={avgGrade ?? ''}
        instituteName={progress360?.institute?.name}
      />

      {/* Digital Student ID Card Modal */}
      {showIdCardModal && (
        <StudentIDCardModal
          isOpen={showIdCardModal}
          onClose={() => setShowIdCardModal(false)}
          studentId={resolvedStudentId}
          mode="single"
        />
      )}

      {/* Parent Weekly Digest Preview & Send Modal */}
      <Modal
        open={showDigestModal}
        onClose={() => setShowDigestModal(false)}
        title={`Weekly Parent Digest — ${studentObj?.name || 'Student'}`}
        subtitle="Preview weekly academic & fee summary sent to parent/guardian channels"
        size="lg"
      >
        <div className="space-y-4">
          {digestLoading ? (
            <div className="py-12 text-center text-xs text-ink-3 font-mono">
              Building weekly parent digest preview...
            </div>
          ) : (
            <>
              <div className="p-4 rounded-inner bg-inset border border-hair flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <span className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4">
                    {digestData?.week_label || 'Weekly Digest Snapshot'}
                  </span>
                  <h4 className="text-label-sm font-bold text-ink mt-0.5">
                    {digestData?.student_name || studentObj?.name} • {digestData?.batch_name || resolvedBatchName}
                  </h4>
                </div>
                <Button
                  size="sm"
                  variant="primary"
                  onClick={handleSendDigestNow}
                  disabled={sendingDigest}
                >
                  <MegaphoneIcon className="w-4 h-4" />
                  {sendingDigest ? 'Sending Digest...' : 'Send Digest Now'}
                </Button>
              </div>

              {/* 4-Pillar Digest Summary */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Card className="p-4 space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4 flex items-center gap-1.5">
                      <CalendarIcon className="w-3.5 h-3.5 text-acc" /> Attendance
                    </span>
                    <Badge variant="accent">
                      {digestData?.attendance?.rate ?? progress360?.attendance?.attendance_rate ?? 100}%
                    </Badge>
                  </div>
                  <p className="text-xl font-bold font-mono tabular-nums text-ink">
                    {digestData?.attendance?.attended ?? progress360?.attendance?.attended ?? 0}{' '}
                    <span className="text-xs font-normal text-ink-3">
                      / {digestData?.attendance?.held ?? progress360?.attendance?.total_held ?? 0} classes attended
                    </span>
                  </p>
                </Card>

                <Card className="p-4 space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4 flex items-center gap-1.5">
                      <BookIcon className="w-3.5 h-3.5 text-ok" /> Homework &amp; Tasks
                    </span>
                    <Badge variant="ok">
                      {digestData?.homework?.submitted ?? progress360?.homework?.submitted ?? 0} Submitted
                    </Badge>
                  </div>
                  <p className="text-xl font-bold font-mono tabular-nums text-ink">
                    {digestData?.homework?.submitted ?? progress360?.homework?.submitted ?? 0}{' '}
                    <span className="text-xs font-normal text-ink-3">
                      / {digestData?.homework?.assigned ?? progress360?.homework?.total_assigned ?? 0} assigned
                    </span>
                  </p>
                </Card>

                <Card className="p-4 space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4 flex items-center gap-1.5">
                      <GraduationIcon className="w-3.5 h-3.5 text-acc" /> Test &amp; Assessment Score
                    </span>
                    <Badge variant="info">Evaluation</Badge>
                  </div>
                  <p className="text-xl font-bold font-mono tabular-nums text-ink">
                    {digestData?.homework?.avg_score ?? progress360?.homework?.average_grade ?? '—'}
                    {(digestData?.homework?.avg_score ?? progress360?.homework?.average_grade) != null ? '%' : ''}
                  </p>
                </Card>

                <Card className="p-4 space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4 flex items-center gap-1.5">
                      <CashIcon className="w-3.5 h-3.5 text-warn" /> Fee Standing
                    </span>
                    <Badge
                      variant={
                        (digestData?.financials?.due_amount ?? progress360?.financials?.due_amount ?? 0) <= 0
                          ? 'ok'
                          : 'warn'
                      }
                    >
                      {(digestData?.financials?.due_amount ?? progress360?.financials?.due_amount ?? 0) <= 0
                        ? 'Clear'
                        : 'Dues Pending'}
                    </Badge>
                  </div>
                  <p className="text-xl font-bold font-mono tabular-nums text-ink">
                    {fmtINR(digestData?.financials?.paid_amount ?? progress360?.financials?.paid_amount ?? 0)}{' '}
                    <span className="text-xs font-normal text-ink-3">
                      paid • Due: {fmtINR(digestData?.financials?.due_amount ?? progress360?.financials?.due_amount ?? 0)}
                    </span>
                  </p>
                </Card>
              </div>

              {digestData?.whatsapp_text && (
                <div className="p-3.5 rounded-inner bg-inset border border-hair space-y-1">
                  <span className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4">
                    WhatsApp / Email Digest Copy
                  </span>
                  <pre className="text-xs text-ink-2 whitespace-pre-wrap font-mono leading-relaxed">
                    {digestData.whatsapp_text}
                  </pre>
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2 border-t border-hair">
                <Button size="sm" variant="secondary" onClick={() => setShowDigestModal(false)}>
                  Close
                </Button>
              </div>
            </>
          )}
        </div>
      </Modal>
    </>
  );
}
