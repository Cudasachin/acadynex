import { useState, useEffect } from 'react';
import Modal from './Modal';
import Button from './Button';
import Badge from './Badge';
import { PrinterIcon, TrophyIcon, CheckCircleIcon, GraduationIcon } from './Icon';
import api from '../services/api';
import { printElement } from '../utils/print';

/**
 * CertificateModal — 1-Click Course Completion & Merit Certificate Generator
 * Soft Precision v3.0 printable A4 landscape merit & completion certificate.
 */
export default function CertificateModal({
  open: openProp,
  isOpen,
  onClose,
  student,
  batchName,
  courseTitle,
  grade,
  percentage,
  instituteName,
}) {
  const open = openProp !== undefined ? openProp : isOpen;
  const [branding, setBranding] = useState(null);
  const [courseOverride, setCourseOverride] = useState(null);
  const [gradeOverride, setGradeOverride] = useState(null);
  const [percentageOverride, setPercentageOverride] = useState(null);
  const [issuedCode, setIssuedCode] = useState(null);
  const [issuing, setIssuing] = useState(false);

  const customCourse =
    courseOverride !== null
      ? courseOverride
      : courseTitle || batchName || student?.course_title || student?.batch_name || 'Advanced Academic Program';
  const customGrade =
    gradeOverride !== null ? gradeOverride : grade || 'A+ (Distinction)';
  const customPercentage =
    percentageOverride !== null ? percentageOverride : percentage ?? '';

  useEffect(() => {
    if (!open) return;
    api.get('/admin/branding')
      .then((res) => setBranding(res.data?.branding || res.data))
      .catch(() => {});
  }, [open]);

  if (!open) return null;

  const resolvedInstitute =
    branding?.institute_name ||
    instituteName ||
    'Acadynex';
  const resolvedTagline =
    branding?.institute_tagline ||
    'Excellence in Coaching & Interactive Learning';

  const currentYear = new Date().getFullYear();
  const studentId = student?.id ?? student?.user_id ?? null;
  const studentName = student?.name || student?.student_name || 'Student Name';
  const rollNumber =
    student?.roll_number ||
    (studentId !== null ? `ED-${currentYear}-${String(studentId).padStart(5, '0')}` : '—');
  const verificationCode = issuedCode || student?.certificate_code || 'PREVIEW-ONLY';
  const issueDate = new Date().toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  });
  const cohortLabel = batchName || student?.batch_name || 'Academic Cohort';
  const programLabel =
    customCourse || courseTitle || student?.course_title || cohortLabel;

  const handleIssueOfficial = async () => {
    if (!studentId || issuing) return;
    setIssuing(true);
    try {
      const res = await api.post('/certificates/manual', {
        student_id: studentId,
        batch_id: student?.batch_id || null,
        title: programLabel,
        course_title: programLabel,
        batch_name: cohortLabel,
        grade: customGrade,
        percentage: customPercentage,
      });
      if (res.data?.certificate?.code) {
        setIssuedCode(res.data.certificate.code);
      }
    } catch {
      // Surface cleanly if denied/unconfigured without inventing a code
    } finally {
      setIssuing(false);
    }
  };

  const handlePrint = () => {
    printElement('printable-certificate', { title: 'Certificate' });
  };

  const handleWhatsAppShare = () => {
    const msg = [
      `🎓 *${resolvedInstitute} — Certificate of Merit & Completion*`,
      ``,
      `Congratulations *${studentName}* (Roll: ${rollNumber}) on successfully completing *${programLabel}*!`,
      customGrade ? `🏅 Merit Standing: *${customGrade}*` : null,
      customPercentage !== '' ? `📊 Composite Score: *${customPercentage}%*` : null,
      `🔐 Verification ID: \`${verificationCode}\``,
      `📅 Issued on: ${issueDate}`,
    ]
      .filter(Boolean)
      .join('\n');

    const rawPhone = (student?.phone || '').replace(/\D/g, '');
    const normalizedPhone =
      rawPhone.length === 10 ? `91${rawPhone}` : rawPhone;
    const url = normalizedPhone
      ? `https://wa.me/${normalizedPhone}?text=${encodeURIComponent(msg)}`
      : `https://wa.me/?text=${encodeURIComponent(msg)}`;
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Course Completion & Merit Certificate"
      subtitle="Official verifiable academic credential — print or save as A4 Landscape PDF"
      size="xl"
    >
      <div className="space-y-5">
        {/* Print-specific A4 landscape rules */}
        <style
          dangerouslySetInnerHTML={{
            __html: `
              @media print {
                @page { size: A4 landscape; margin: 10mm; }
                body * { visibility: hidden !important; }
                #printable-certificate, #printable-certificate * {
                  visibility: visible !important;
                }
                #printable-certificate {
                  position: fixed !important;
                  inset: 0 !important;
                  width: 100% !important;
                  height: auto !important;
                  margin: 0 !important;
                  box-shadow: none !important;
                  -webkit-print-color-adjust: exact !important;
                  print-color-adjust: exact !important;
                }
                .no-print { display: none !important; }
              }
            `,
          }}
        />

        {/* Quick Customization & Action Bar */}
        <div className="no-print flex flex-col lg:flex-row lg:items-end justify-between gap-3 p-4 rounded-inner bg-inset border border-hair">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 flex-1">
            <div>
              <label className="block text-micro font-mono uppercase tracking-[0.12em] text-ink-4 mb-1">
                Program / Course Title
              </label>
              <input
                type="text"
                value={customCourse}
                onChange={(e) => setCourseOverride(e.target.value)}
                className="w-full h-9 px-3 rounded-ctrl border border-hair bg-card text-ink text-xs focus:outline-none focus:border-acc"
                placeholder="Course or Cohort Title"
              />
            </div>
            <div>
              <label className="block text-micro font-mono uppercase tracking-[0.12em] text-ink-4 mb-1">
                Merit Citation / Grade
              </label>
              <input
                type="text"
                value={customGrade}
                onChange={(e) => setGradeOverride(e.target.value)}
                className="w-full h-9 px-3 rounded-ctrl border border-hair bg-card text-ink text-xs focus:outline-none focus:border-acc"
                placeholder="e.g. A+ (Distinction)"
              />
            </div>
            <div>
              <label className="block text-micro font-mono uppercase tracking-[0.12em] text-ink-4 mb-1">
                Composite Score (%)
              </label>
              <input
                type="text"
                value={customPercentage}
                onChange={(e) => setPercentageOverride(e.target.value)}
                className="w-full h-9 px-3 rounded-ctrl border border-hair bg-card text-ink text-xs font-mono tabular-nums focus:outline-none focus:border-acc"
                placeholder="Optional e.g. 94.5"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {studentId && !issuedCode && (
              <Button size="sm" variant="secondary" onClick={handleIssueOfficial} loading={issuing}>
                Mint Verifiable Code
              </Button>
            )}
            <Button size="sm" variant="secondary" onClick={handleWhatsAppShare}>
              Share on WhatsApp
            </Button>
            <Button size="sm" variant="primary" onClick={handlePrint}>
              <PrinterIcon className="w-4 h-4" />
              Print / Save as PDF
            </Button>
          </div>
        </div>

        {/* Printable A4 Landscape Certificate Card */}
        <div
          id="printable-certificate"
          className="relative rounded-card bg-card text-ink p-3 sm:p-5 border-2 border-acc/40 shadow-e-card"
        >
          {/* Inner decorative double border */}
          <div className="relative rounded-inner border border-hairS p-6 sm:p-10 bg-gradient-to-br from-card via-slab/60 to-acc-tint/20 overflow-hidden">
            {/* Corner ornamental accents */}
            <div className="w-6 h-6 border-t-2 border-l-2 border-acc absolute top-3 left-3 pointer-events-none" />
            <div className="w-6 h-6 border-t-2 border-r-2 border-acc absolute top-3 right-3 pointer-events-none" />
            <div className="w-6 h-6 border-b-2 border-l-2 border-acc absolute bottom-3 left-3 pointer-events-none" />
            <div className="w-6 h-6 border-b-2 border-r-2 border-acc absolute bottom-3 right-3 pointer-events-none" />

            {/* Top Crest & Institute Identity */}
            <div className="flex flex-col items-center text-center space-y-2">
              <div className="w-12 h-12 rounded-inner bg-acc-tint text-acc border border-acc-hair grid place-items-center shadow-e-card">
                <GraduationIcon className="w-6 h-6" />
              </div>
              <p className="text-micro font-mono uppercase tracking-[0.2em] text-acc font-semibold">
                {resolvedInstitute}
              </p>
              <p className="text-xs text-ink-3">{resolvedTagline}</p>

              <div className="pt-2">
                <span className="inline-flex items-center gap-2 px-4 py-1 rounded-full bg-acc-tint border border-acc-hair text-acc-ink font-mono text-micro uppercase tracking-[0.18em] font-semibold">
                  <TrophyIcon className="w-3.5 h-3.5" />
                  CERTIFICATE OF MERIT &amp; COMPLETION
                </span>
              </div>
            </div>

            {/* Recipient Presentation */}
            <div className="my-7 text-center space-y-3">
              <p className="text-xs uppercase tracking-[0.12em] text-ink-3 font-mono">
                This is proudly presented to
              </p>
              <h2 className="text-h2 sm:text-4xl font-bold text-ink font-display tracking-tight border-b border-hairS pb-2 max-w-xl mx-auto">
                {studentName}
              </h2>
              <p className="text-xs font-mono text-ink-3 tabular-nums">
                Roll Number: <strong className="text-ink">{rollNumber}</strong>
                {cohortLabel ? (
                  <>
                    {' '}• Cohort: <strong className="text-ink">{cohortLabel}</strong>
                  </>
                ) : null}
              </p>
              <p className="text-sm text-ink-2 max-w-2xl mx-auto leading-relaxed pt-1">
                for successfully completing the prescribed academic curriculum, live interactive instruction, and rigorous assessments in
              </p>
              <p className="text-lg sm:text-xl font-bold text-acc font-display">
                {programLabel}
              </p>
            </div>

            {/* Merit / Score Pill Strip */}
            <div className="flex flex-wrap items-center justify-center gap-3 my-5">
              {customGrade && (
                <div className="px-4 py-2 rounded-inner bg-card border border-hair shadow-e-card text-center">
                  <span className="block text-micro font-mono uppercase tracking-[0.12em] text-ink-4">
                    Merit Standing
                  </span>
                  <span className="text-sm font-bold text-ink font-display">
                    {customGrade}
                  </span>
                </div>
              )}
              {customPercentage !== '' && (
                <div className="px-4 py-2 rounded-inner bg-card border border-hair shadow-e-card text-center">
                  <span className="block text-micro font-mono uppercase tracking-[0.12em] text-ink-4">
                    Composite Score
                  </span>
                  <span className="text-sm font-bold text-ok-ink font-mono tabular-nums">
                    {customPercentage}%
                  </span>
                </div>
              )}
              <div className="px-4 py-2 rounded-inner bg-card border border-hair shadow-e-card text-center">
                <span className="block text-micro font-mono uppercase tracking-[0.12em] text-ink-4">
                  Credential Status
                </span>
                {issuedCode || student?.certificate_code ? (
                  <span className="inline-flex items-center gap-1 text-xs font-semibold text-ok-ink">
                    <CheckCircleIcon className="w-3.5 h-3.5" /> Verified Official
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-xs font-semibold text-warn-ink">
                    Draft Preview
                  </span>
                )}
              </div>
            </div>

            {/* Footer Signatures & Verification Metadata */}
            <div className="pt-8 mt-6 border-t border-hair grid grid-cols-1 sm:grid-cols-3 gap-6 items-end text-center">
              <div className="space-y-1">
                <div className="h-8 border-b border-hairS w-44 mx-auto flex items-end justify-center pb-1">
                  <span className="font-display italic text-xs text-ink-2">
                    Academic Desk
                  </span>
                </div>
                <p className="text-xs font-semibold text-ink">Academic Director</p>
                <p className="text-micro text-ink-4 font-mono">{resolvedInstitute}</p>
              </div>

              <div className="space-y-1">
                <Badge variant="accent" className="font-mono tabular-nums">
                  {verificationCode}
                </Badge>
                <p className="text-micro font-mono text-ink-3 tabular-nums">
                  Issued: {issueDate}
                </p>
              </div>

              <div className="space-y-1">
                <div className="h-8 border-b border-hairS w-44 mx-auto flex items-end justify-center pb-1">
                  <span className="font-display italic text-xs text-ink-2">
                    Examination Cell
                  </span>
                </div>
                <p className="text-xs font-semibold text-ink">
                  Controller of Examinations
                </p>
                <p className="text-micro text-ink-4 font-mono">
                  Seal &amp; Verification Registry
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Modal>
  );
}
