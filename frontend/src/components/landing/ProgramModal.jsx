import { useEffect, useRef, useState } from 'react';
import useDialog from '../../hooks/useDialog';
import { Mail } from 'lucide-react';
import Button from '../Button';
import Badge from '../Badge';
import Card from '../Card';
import Surface from './Surface';
import Textarea from '../ui/Textarea';
import ProgramIcon from './ProgramIcon';
import toast from 'react-hot-toast';
import { buildAttribution } from '../../utils/attribution';

/** Curriculum detail for one programme, with the enquiry flow kept intact. */
export default function ProgramModal({ program, onClose }) {
  const [selectedLevel, setSelectedLevel] = useState(null);
  const [showDemoForm, setShowDemoForm] = useState(false);
  const [demoForm, setDemoForm] = useState({
    fullName: '',
    email: '',
    phone: '',
    language: '',
    current_level: '',
    preferred_timing: '',
    message: '',
  });
  const [demoSubmitting, setDemoSubmitting] = useState(false);
  const [demoDone, setDemoDone] = useState(false);

  const contentRef = useRef(null);
  useDialog({ open: !!program, onClose, contentRef });

  useEffect(() => {
    if (!program) return undefined;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = previousOverflow; };
  }, [program]);

  if (!program) return null;

  const handleWhatsAppContact = (levelObj) => {
    const message = `Hello! I would like more information regarding the ${program.name} course (${levelObj.level || levelObj.name || 'Sub-Course'}, duration: ${levelObj.duration || 'Flexible'}).`;
    const whatsappUrl = `https://wa.me/918595623713?text=${encodeURIComponent(message)}`;
    window.open(whatsappUrl, '_blank');
  };

  const handleEmailContact = (levelObj) => {
    const subject = `Inquiry: ${program.name}, ${levelObj.level || levelObj.name || 'Sub-Course'}`;
    const body = `Hello VITA-M Team,\n\nI am inquiring about the ${program.name} course (${levelObj.level || levelObj.name || 'Sub-Course'}). Please share more details regarding admissions and institutional licensing.\n\nThank you.`;
    window.location.href = `mailto:business@vita-m.com?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`;
  };

  const handleScheduleDemo = (levelObj) => {
    setSelectedLevel(levelObj);
    setDemoForm((prev) => ({
      ...prev,
      language: program.name,
      current_level: levelObj.level || levelObj.name || 'Foundation',
    }));
    setShowDemoForm(true);
  };

  const handleDemoSubmit = async (e) => {
    e.preventDefault();
    setDemoSubmitting(true);
    try {
      const response = await fetch(`${import.meta.env.VITE_API_URL}/demo-requests`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...demoForm,
          ...buildAttribution(),
        }),
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.error || 'Failed to submit request. Please try again.');
      }
      setDemoDone(true);
    } catch (err) {
      toast.error(err?.message || 'Failed to submit request. Please try again.');
    } finally {
      setDemoSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-modal flex items-center justify-center p-3 sm:p-4 backdrop-blur-xl bg-black/40"
      onClick={onClose}
    >
      <Card
        ref={contentRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="program-detail-title"
        className="max-w-4xl w-full p-5 sm:p-8 max-h-[90dvh] overflow-y-auto overscroll-contain rounded-[24px] shadow-e-float"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex justify-between items-start mb-6">
          <div className="flex items-center gap-3 sm:gap-4">
            <ProgramIcon title={program.name} icon={program.icon} size={22} className="text-acc" />
            <div>
              <div className="flex items-center gap-2">
                <h2 id="program-detail-title" className="text-h3 sm:text-2xl font-bold text-ink">{program.name}</h2>
                <Badge variant="accent" className="text-xs">{program.system || 'Accredited Course'}</Badge>
              </div>
              <p className="text-ink-3 text-xs sm:text-sm mt-1">
                {program.description || 'Comprehensive course curriculum aligned with accredited standards.'}
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="text-xl hover:bg-tile text-ink-3 hover:text-ink rounded-full w-8 h-8 flex items-center justify-center shrink-0 transition-colors"
          >
            ×
          </button>
        </div>

        {showDemoForm ? (
          <div>
            {demoDone ? (
              <div className="text-center py-8">
                <div className="w-16 h-16 bg-ok-tint text-ok-ink rounded-full flex items-center justify-center mx-auto mb-4 text-3xl font-bold">
                  ✓
                </div>
                <h3 className="text-h3 font-bold text-ink mb-2">Request Received!</h3>
                <p className="text-sm text-ink-3 mb-6 max-w-md mx-auto">
                  Our academic coordination team will connect with you shortly to schedule your demo session.
                </p>
                <Button className="w-full max-w-xs mx-auto" onClick={onClose}>Done</Button>
              </div>
            ) : (
              <>
                <div className="mb-5 p-4 bg-inset rounded-card">
                  <p className="mb-1 text-xs font-semibold text-ink-3">
                    Selected course &amp; sub-course
                  </p>
                  <p className="text-sm font-bold text-ink">
                    {program.name}: {selectedLevel?.level || selectedLevel?.name}
                  </p>
                </div>

                <form onSubmit={handleDemoSubmit} className="space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                    <div>
                      <label className="block text-xs font-bold mb-1.5 text-ink-2">Full Name *</label>
                      <input
                        required
                        value={demoForm.fullName}
                        onChange={(e) => setDemoForm({ ...demoForm, fullName: e.target.value })}
                        className="w-full px-3.5 py-2.5 rounded-inner border border-hairS bg-card text-ink text-sm focus:outline-none focus:ring-2 focus:ring-acc/30 focus:border-acc"
                        placeholder="e.g. Dr. Alex Morgan"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-bold mb-1.5 text-ink-2">Email Address *</label>
                      <input
                        required
                        type="email"
                        value={demoForm.email}
                        onChange={(e) => setDemoForm({ ...demoForm, email: e.target.value })}
                        className="w-full px-3.5 py-2.5 rounded-inner border border-hairS bg-card text-ink text-sm focus:outline-none focus:ring-2 focus:ring-acc/30 focus:border-acc"
                        placeholder="alex@institution.edu"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-bold mb-1.5 text-ink-2">Contact Phone Number *</label>
                    <input
                      required
                      type="tel"
                      value={demoForm.phone}
                      onChange={(e) => setDemoForm({ ...demoForm, phone: e.target.value })}
                      className="w-full px-3.5 py-2.5 rounded-inner border border-hairS bg-card text-ink text-sm focus:outline-none focus:ring-2 focus:ring-acc/30 focus:border-acc"
                      placeholder="+91 8595623713"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold mb-1.5 text-ink-2">Preferred Slot or Timing</label>
                    <input
                      value={demoForm.preferred_timing}
                      onChange={(e) => setDemoForm({ ...demoForm, preferred_timing: e.target.value })}
                      className="w-full px-3.5 py-2.5 rounded-inner border border-hairS bg-card text-ink text-sm focus:outline-none focus:ring-2 focus:ring-acc/30 focus:border-acc"
                      placeholder="e.g. Weekday morning or Saturday afternoon"
                    />
                  </div>
                  <div>
                    <Textarea
                      label="Institutional Notes / Scope (Optional)"
                      rows={2}
                      value={demoForm.message}
                      onChange={(e) => setDemoForm({ ...demoForm, message: e.target.value })}
                      className="w-full px-3.5 py-2.5 rounded-inner border border-hairS bg-card text-ink text-sm resize-none focus:outline-none focus:ring-2 focus:ring-acc/30 focus:border-acc"
                      placeholder="Tell us about cohort size or specific requirements..."
                    />
                  </div>
                  <Button type="submit" className="w-full" disabled={demoSubmitting}>
                    {demoSubmitting ? 'Submitting...' : 'Confirm Demo Session'}
                  </Button>
                  <button
                    type="button"
                    onClick={() => setShowDemoForm(false)}
                    className="w-full py-2 text-xs text-ink-3 hover:text-ink-2 font-semibold"
                  >
                    ← Back to Curriculum Overview
                  </button>
                </form>
              </>
            )}
          </div>
        ) : (
          <div>
            <div className="flex items-center justify-between mb-4">
              <h3 className="text-h5 font-bold text-ink">Structured Sub-Courses</h3>
              <span className="text-xs text-ink-3">{program.levels?.length || 0} Sub-Courses Available</span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              {program.levels?.map((lvl, i) => (
                <Surface key={i} className="p-4 flex flex-col justify-between">
                  <div>
                    <div className="flex items-center justify-between mb-1.5 gap-3">
                      <h4 className="font-bold text-label-sm text-ink">{lvl.level || lvl.name}</h4>
                      <span className="shrink-0 text-micro font-semibold px-2.5 py-0.5 rounded-full bg-inset text-ink-3">
                        {lvl.duration || 'Sub-Course Track'}
                      </span>
                    </div>
                    <p className="text-xs text-ink-3 mb-4 leading-relaxed">
                      {lvl.description || 'Covers essential theoretical foundations, practical problem solving, and milestone assessments.'}
                    </p>
                  </div>
                  <div className="flex gap-2 pt-3">
                    <Button size="sm" className="flex-1 text-xs" onClick={() => handleScheduleDemo(lvl)}>
                      Book Free Demo
                    </Button>
                    <button
                      onClick={() => handleEmailContact(lvl)}
                      className="px-2.5 py-1.5 text-xs rounded-inner bg-inset hover:bg-tile font-semibold text-ink-2 hover:text-ink transition-colors flex items-center gap-1"
                      title="Email VITA-M directly at business@vita-m.com"
                    >
                      <Mail className="w-3.5 h-3.5" />
                      <span>Email</span>
                    </button>
                    <button
                      onClick={() => handleWhatsAppContact(lvl)}
                      className="px-2.5 py-1.5 text-xs rounded-inner bg-inset hover:bg-tile font-semibold text-ink-2 hover:text-ink transition-colors"
                      title="WhatsApp Chat"
                    >
                      Chat
                    </button>
                  </div>
                </Surface>
              ))}
            </div>
          </div>
        )}
      </Card>
    </div>
  );
}
