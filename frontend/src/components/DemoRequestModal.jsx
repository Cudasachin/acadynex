import { useEffect, useRef, useState } from 'react';
import { Lock, CheckCircle } from 'lucide-react';
import Button from './Button';
import Card from './Card';
import Select from './ui/Select';
import Textarea from './ui/Textarea';
import Alert from './ui/Alert';
import { NoteIcon } from './Icon';
import useDialog from '../hooks/useDialog';
import { buildAttribution } from '../utils/attribution';

/**
 * DemoRequestModal
 *
 * Props:
 *  onClose          — close handler
 *  prefillLanguage  — course name to pre-fill (e.g. "Data Science")
 *  prefillLevel     — sub-course name to pre-fill (e.g. "Foundation")
 *  batchId          — when provided, course/sub-course are locked to this batch
 */
export default function DemoRequestModal({
  onClose,
  prefillLanguage = '',
  prefillLevel = '',
  batchId = null,
}) {
  const isLocked = !!batchId;

  const [formData, setFormData] = useState({
    fullName: '',
    email: '',
    phone: '',
    language: prefillLanguage,
    current_level: '',
    preferred_timing: '',
    message: '',
  });
  const [loading, setLoading] = useState(false);
  const [success, setSuccess] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  // The failure used to arrive as `alert()`: a browser chrome box that blocks
  // the main thread, cannot be styled, and disappears the moment it is
  // dismissed — so the seven answers already typed were all that was left to
  // go on. It is now an inline message next to the form that still holds them.
  const [formError, setFormError] = useState('');
  const contentRef = useRef(null);

  useDialog({ open: true, onClose, contentRef });

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previousOverflow; };
  }, []);

  const handleInputChange = (e) => {
    const { name, value } = e.target;
    setFormData(prev => ({ ...prev, [name]: value }));
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    setLoading(true);

    try {
      const payload = {
        ...formData,
        language: prefillLanguage || formData.language,
        ...(batchId ? { batch_id: batchId } : {}),
        // Where this enquiry came from. Captured on arrival (not on submit),
        // so the campaign survives the visitor browsing before they open this
        // modal. See utils/attribution.js.
        ...buildAttribution(),
      };

      const response = await fetch(`${import.meta.env.VITE_API_URL}/demo-requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Failed to submit demo request');
      setSuccess(true);
    } catch (error) {
      setFormError(error.message || 'We could not send your request. Please try again.');
    } finally {
      setLoading(false);
      setSubmitting(false);
    }
  };

  const modalTitle = isLocked && prefillLanguage
    ? `Request Demo — ${prefillLanguage}${prefillLevel ? ` (${prefillLevel})` : ''}`
    : 'Book a Free Demo';

  return (
    <div className="fixed inset-0 z-modal flex items-center justify-center p-3 sm:p-4 bg-black/40 backdrop-blur-xl">
      <div
        ref={contentRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="demo-request-title"
        className="max-h-[90dvh] w-full max-w-2xl overflow-y-auto overscroll-contain rounded-[24px] border border-hair bg-card p-5 shadow-e-float sm:p-8"
      >
        {!success ? (
          <>
            <div className="mb-6 flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="eyebrow mb-1">Trial Access</p>
                <h2 id="demo-request-title" className="truncate text-h3 font-bold text-ink">
                  {modalTitle}
                </h2>
                <p className="mt-1 text-body-sm text-ink-3">
                  Experience our live interactive classes with a complimentary trial session
                </p>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="Close"
                className="grid h-9 w-9 shrink-0 cursor-pointer place-items-center rounded-ctrl text-ink-4 transition-colors duration-120 ease-soft hover:bg-inset hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-acc"
              >
                <svg className="h-4 w-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <path strokeLinecap="round" d="M6 18 18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            {formError && (
              <Alert tone="bad" className="mb-5">
                {formError}
              </Alert>
            )}

            {isLocked && (prefillLanguage || prefillLevel) && (
              <div className="mb-5 p-4 bg-slab border border-hair rounded-card">
                <p className="text-micro font-bold text-acc uppercase tracking-widest font-mono mb-2">
                  Target Course
                </p>
                <div className="flex flex-wrap gap-4">
                  {prefillLanguage && (
                    <div>
                      <p className="text-micro text-ink-3 font-medium uppercase font-mono">Course</p>
                      <p className="text-sm font-bold text-ink">{prefillLanguage}</p>
                    </div>
                  )}
                  {prefillLevel && (
                    <div>
                      <p className="text-micro text-ink-3 font-medium uppercase font-mono">Sub-Course</p>
                      <p className="text-sm font-bold text-ink">{prefillLevel}</p>
                    </div>
                  )}
                </div>
                <p className="text-micro text-ink-3 mt-2.5 font-mono flex items-center gap-1.5">
                  <Lock className="w-3 h-3 text-ink-4 shrink-0" />
                  <span>Course and sub-course are locked for this curriculum inquiry.</span>
                </p>
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-semibold mb-1 text-ink-2">
                    Full Name <span className="text-bad">*</span>
                  </label>
                  <input
                    type="text"
                    name="fullName"
                    value={formData.fullName}
                    onChange={handleInputChange}
                    placeholder="Jane Doe"
                    required
                    className="w-full h-9 px-3 rounded-ctrl border border-hair text-sm bg-card text-ink focus:outline-none focus:border-acc focus:ring-1 focus:ring-acc"
                  />
                </div>
                <div>
                  <label className="block text-xs font-semibold mb-1 text-ink-2">
                    Email Address <span className="text-bad">*</span>
                  </label>
                  <input
                    type="email"
                    name="email"
                    value={formData.email}
                    onChange={handleInputChange}
                    placeholder="jane@example.com"
                    required
                    className="w-full h-9 px-3 rounded-ctrl border border-hair text-sm bg-card text-ink focus:outline-none focus:border-acc focus:ring-1 focus:ring-acc"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold mb-1 text-ink-2">
                  Phone / WhatsApp <span className="text-bad">*</span>
                </label>
                <input
                  type="tel"
                  name="phone"
                  value={formData.phone}
                  onChange={handleInputChange}
                  placeholder="+91 98765 43210"
                  required
                  className="w-full h-9 px-3 rounded-ctrl border border-hair text-sm bg-card text-ink focus:outline-none focus:border-acc focus:ring-1 focus:ring-acc"
                />
              </div>

              {!isLocked && (
                <div>
                  <label className="block text-xs font-semibold mb-1 text-ink-2">
                    Course <span className="text-bad">*</span>
                  </label>
                  <input
                    type="text"
                    name="language"
                    value={formData.language}
                    onChange={handleInputChange}
                    required
                    placeholder="Select a course (e.g., Data Science, JEE Physics, Full-Stack Dev, Commerce)"
                    className="w-full h-9 px-3 rounded-ctrl border border-hair text-sm bg-card text-ink focus:outline-none focus:border-acc focus:ring-1 focus:ring-acc"
                  />
                </div>
              )}

              <div>
                <Select
                  name="current_level"
                  label="Sub-Course / Current Track"
                  size="sm"
                  value={formData.current_level}
                  onChange={handleInputChange}
                  options={[
                    { value: '', label: 'Select a sub-course / track' },
                    'Foundation / Beginner',
                    'Intermediate / Core',
                    'Advanced / Target',
                    'Not sure yet — need guidance',
                  ]}
                />
              </div>

              <div>
                <label className="block text-xs font-semibold mb-1 text-ink-2">Preferred Class Timing</label>
                <input
                  type="text"
                  name="preferred_timing"
                  value={formData.preferred_timing}
                  onChange={handleInputChange}
                  placeholder="e.g., Weekday evenings 7-9 PM IST, or Saturday mornings..."
                  className="w-full h-9 px-3 rounded-ctrl border border-hair text-sm bg-card text-ink focus:outline-none focus:border-acc focus:ring-1 focus:ring-acc"
                />
              </div>

              <div>
                <Textarea
                  name="message"
                  label="Learning Goal (Optional)"
                  value={formData.message}
                  onChange={handleInputChange}
                  rows={2}
                  placeholder="e.g., Exam preparation, skill certification, career advancement, academic mastery..."
                />
              </div>

              <div className="bg-slab p-4 rounded-card border border-hair">
                <p className="text-xs text-ink font-bold mb-1.5 flex items-center gap-1.5 font-mono">
                  <NoteIcon className="w-3.5 h-3.5 text-acc" /> Next Steps
                </p>
                <ul className="text-xs text-ink-3 space-y-1 list-disc list-inside">
                  <li>Our academic counselor will contact you within 24 hours</li>
                  <li>We'll schedule your personalized demo session with an expert tutor</li>
                  <li>You'll get an interactive trial access link and curriculum materials</li>
                </ul>
              </div>

              <div className="flex gap-3 pt-2">
                <Button type="submit" className="flex-1" disabled={loading || submitting}>
                  {loading ? 'Submitting...' : 'Submit Demo Request'}
                </Button>
                <Button
                  variant="secondary"
                  className="flex-1"
                  onClick={onClose}
                >
                  Cancel
                </Button>
              </div>

              <div className="text-center pt-2 border-t border-hair">
                <p className="text-micro text-ink-3">
                  Help &amp; Inquiries:{' '}
                  <a href="mailto:business@vita-m.com?subject=Direct%20Acadynex%20Inquiry" className="text-acc hover:underline font-semibold">
                    business@vita-m.com
                  </a>
                  {' '}·{' '}
                  <a href="tel:+918595623713" className="text-ink-2 hover:underline font-semibold">
                    +91 8595623713
                  </a>
                  {' '}·{' '}
                  <a href="https://wa.me/918595623713?text=Hi%2C%20I%20would%20like%20a%20Acadynex%20demo." target="_blank" rel="noopener noreferrer" className="text-ok hover:underline font-semibold">
                    WhatsApp
                  </a>
                  {' '}·{' '}
                  <a href="https://vita-m.com" target="_blank" rel="noopener noreferrer" className="text-ink-2 hover:underline font-medium">
                    vita-m.com →
                  </a>
                </p>
              </div>
            </form>
          </>
        ) : (
          <div className="text-center py-8">
            <div className="w-14 h-14 bg-ok-tint text-ok rounded-full flex items-center justify-center mx-auto mb-4">
              <CheckCircle className="w-8 h-8 text-ok" />
            </div>
            <h3 className="text-h4 font-bold text-ink mb-1.5 font-display">Trial Request Submitted!</h3>
            <p className="text-xs text-ink-3 max-w-sm mx-auto mb-6">
              Thank you for your interest! Our academic admissions team will review your inquiry and reach out within 24 hours.
            </p>
            <Button onClick={onClose} className="w-full sm:w-auto">Done</Button>
          </div>
        )}
      </div>
    </div>
  );
}
