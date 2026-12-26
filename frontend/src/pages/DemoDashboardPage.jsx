import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import EmptyState from '../components/EmptyState';
import Button from '../components/Button';
import Modal from '../components/Modal';
import { ChatIcon, CalendarIcon, UsersIcon } from '../components/Icon';
import { SkeletonDashboard } from '../components/Skeleton';
import api from '../services/api';
import { useBatchChatUnread } from '../hooks/useBatchChatUnread';

export default function DemoDashboardPage() {
  const [dashboardData, setDashboardData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [showFeedback, setShowFeedback] = useState(false);
  const [showClassConfirm, setShowClassConfirm] = useState(false);
  const [feedback, setFeedback] = useState({ rating: '', ready_to_join: '', need_different_teacher: '', notes: '' });
  const [feedbackSubmitted, setFeedbackSubmitted] = useState(false);
  const navigate = useNavigate();

  const demoBatchId = dashboardData?.batch?.id;
  const { unreadMap, markSeen } = useBatchChatUnread(demoBatchId ? [demoBatchId] : []);
  const unreadCount = demoBatchId ? unreadMap[demoBatchId] || 0 : 0;

  /** Pure loader — no state, so the effect can await it behind a guard. */
  async function loadDashboard() {
    const response = await api.get('/demo-requests/demo-dashboard');
    return response.data;
  }

  useEffect(() => {
    let cancelled = false;
    loadDashboard()
      .then((payload) => { if (!cancelled) setDashboardData(payload); })
      .catch((error) => {
        if (cancelled) return;
        toast.error('Failed to load demo portal');
        if (error.response?.status === 403 || error.response?.status === 404) {
          navigate('/dashboard');
        }
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [navigate]);

  const handleSubmitFeedback = async () => {
    if (!feedback.rating) return toast.error('Please rate your demo experience');
    try {
      await api.post('/demo-requests/feedback', feedback).catch(() => {});
      localStorage.setItem('demo_feedback_submitted', '1');
      setFeedbackSubmitted(true);
      toast.success('Thank you for your feedback!');
      setTimeout(() => setShowFeedback(false), 1500);
    } catch {
      setShowFeedback(false);
    }
  };

  if (loading) {
    return (
      <DashboardLayout>
        <div className="max-w-7xl mx-auto space-y-6">
          <SkeletonDashboard />
        </div>
      </DashboardLayout>
    );
  }

  const batch = dashboardData?.batch;
  const liveClasses = dashboardData?.liveClasses || [];

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        {/* Header (§4.7 rhythm) */}
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">
              Demo Experience Portal
            </p>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">Welcome, {dashboardData?.user?.name || 'Student'}</h1>
            <p className="text-body-sm text-ink-3 mt-1">Explore our live classrooms and interactive learning environment</p>
          </div>
          <Button size="sm" variant="secondary" onClick={() => setShowClassConfirm(true)}>
            Submit Trial Feedback
          </Button>
        </div>

        {/* Main Grid */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
          <div className="lg:col-span-8 space-y-4">
            <h2 className="text-label-sm font-semibold text-ink">Assigned Demo Cohort</h2>
            {batch ? (
              <Card className="p-4 space-y-3">
                <div className="flex items-start justify-between">
                  <div>
                    <h3 className="font-semibold text-label-sm text-ink">{batch.name}</h3>
                    <p className="text-xs text-ink-3 mt-0.5">
                      Course: {batch.language || 'General'}{batch.level ? ` • Sub-Course: ${batch.level}` : ''}
                    </p>
                  </div>
                  <span className="text-micro font-semibold px-2.5 py-0.5 rounded-full bg-acc-tint text-acc-ink border border-acc-hair font-mono">
                    Trial Cohort
                  </span>
                </div>
                <div className="flex gap-2 pt-2 border-t border-hair">
                  <Button size="xs" className="flex-1" onClick={() => navigate('/dashboard/classes')}>
                    Live Classroom
                  </Button>
                  <Button size="xs" variant="secondary" onClick={() => { markSeen(batch.id); navigate(`/dashboard/batches/${batch.id}/chat`); }}>
                    <span className="flex items-center gap-1.5"><ChatIcon className="w-4 h-4" /> Cohort Chat</span> {unreadCount > 0 && <span className={`ml-1 text-micro bg-bad text-on-bad px-1.5 rounded-full font-mono`}>{unreadCount}</span>}
                  </Button>
                </div>
              </Card>
            ) : (
              <Card>
                <EmptyState
                  icon={UsersIcon}
                  title="Demo batch being scheduled"
                  helper="Your trial demo batch is being scheduled. Please check back shortly."
                />
              </Card>
            )}

            {/* Scheduled Classes */}
            <h2 className="text-label-sm font-semibold text-ink pt-2">Trial Sessions</h2>
            {liveClasses.length === 0 ? (
              <Card>
                <EmptyState
                  icon={CalendarIcon}
                  title="No trial classes scheduled"
                  helper="No trial classes scheduled right now."
                />
              </Card>
            ) : (
              <div className="space-y-2.5">
                {liveClasses.map(cls => (
                  <Card key={cls.id} className="p-3.5 flex items-center justify-between">
                    <div>
                      <h4 className="font-semibold text-fine sm:text-sm text-ink">{cls.title}</h4>
                      <p className="text-micro text-ink-3 font-mono">{new Date(cls.scheduled_at).toLocaleString('en-IN')}</p>
                    </div>
                    <Button size="xs" onClick={() => navigate('/dashboard/classes')}>
                      Join Class
                    </Button>
                  </Card>
                ))}
              </div>
            )}
          </div>

          <div className="lg:col-span-4 space-y-4">
            <Card title="Next Steps" sub="Enrollment details">
              <p className="text-xs text-ink-2 mt-2 leading-relaxed">
                Ready to commit to regular learning? Contact our academic advisors to enroll into a full batch.
              </p>
              <a
                href="https://wa.me/918595623713?text=Hi%2C%20I%20enjoyed%20my%20demo%20class%20and%20want%20to%20enroll%20in%20a%20full%20batch."
                target="_blank"
                rel="noopener noreferrer"
                className={`mt-3 block text-center py-2.5 px-3 bg-ok hover:bg-ok-ink text-on-ok rounded-ctrl font-semibold text-xs shadow-e-pill transition-colors duration-[120ms]`}
              >
                Enroll in Regular Batch
              </a>
            </Card>
          </div>
        </div>

        {/* Confirmation Submodal */}
        <Modal
          open={showClassConfirm}
          onClose={() => setShowClassConfirm(false)}
          title="Demo Status Confirmation"
          size="sm"
        >
          <div className="text-center space-y-3">
            <p className="text-xs text-ink-2">Have you attended your scheduled demo class session?</p>
            <div className="flex gap-2 pt-2">
              <Button size="xs" className="flex-1" onClick={() => { setShowClassConfirm(false); setShowFeedback(true); }}>
                Yes, I Attended
              </Button>
              <Button size="xs" variant="secondary" className="flex-1" onClick={() => setShowClassConfirm(false)}>
                Not Yet
              </Button>
            </div>
          </div>
        </Modal>

        {/* Feedback Modal */}
        <Modal
          open={showFeedback}
          onClose={() => setShowFeedback(false)}
          title="Trial Experience Feedback"
          size="sm"
        >
          {!feedbackSubmitted ? (
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-semibold mb-1 text-ink-2">Rate your experience</label>
                <div className="grid grid-cols-4 gap-1.5">
                  {[
                    { val: 'excellent', label: 'Excellent' },
                    { val: 'good', label: 'Good' },
                    { val: 'average', label: 'Average' },
                    { val: 'poor', label: 'Poor' },
                  ].map(opt => (
                    <button
                      key={opt.val}
                      type="button"
                      onClick={() => setFeedback({ ...feedback, rating: opt.val })}
                      className={`p-2 rounded-inner text-micro font-semibold border cursor-pointer ${
 feedback.rating === opt.val
 ? 'border-acc bg-acc-tint text-acc-ink font-bold'
 : 'border-hairS text-ink-2'
 }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-semibold mb-1 text-ink-2">Additional Comments</label>
                <textarea
                  rows="3"
                  value={feedback.notes}
                  onChange={e => setFeedback({ ...feedback, notes: e.target.value })}
                  placeholder="Share details regarding the teaching pace and content..."
                  className="w-full px-3 py-2 rounded-inner border border-hairS bg-card text-ink text-xs focus:outline-none focus:ring-2 focus:ring-acc/30 focus:border-acc resize-none"
                />
              </div>

              <div className="flex gap-2 pt-2">
                <Button size="sm" className="flex-1" onClick={handleSubmitFeedback}>
                  Submit Feedback
                </Button>
                <Button size="sm" variant="secondary" className="flex-1" onClick={() => setShowFeedback(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          ) : (
            <div className="text-center py-4 space-y-2">
              <p className="text-xs font-bold text-ok-ink">Feedback Submitted!</p>
              <p className="text-micro text-ink-3">Thank you for sharing your experience.</p>
            </div>
          )}
        </Modal>
      </div>
    </DashboardLayout>
  );
}
