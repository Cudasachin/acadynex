import { useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import Badge from '../components/Badge';
import Button from '../components/Button';
import Modal from '../components/Modal';
import StatBand from '../components/StatBand';
import EmptyState from '../components/EmptyState';
import { SkeletonListPage } from '../components/Skeleton';
import { CalendarIcon, TargetIcon, NoteIcon, GraduationIcon, ClockFilledIcon, ChevronDownIcon, UsersIcon } from '../components/Icon';
import api from '../services/api';

function fmtDate(d) {
  if (!d) return '—';
  return new Date(d).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true
  }) + ' IST';
}

// ─── Info Modal — shows live internal notes for all demo students in a batch ──
function BatchInfoModal({ batch, onClose }) {
  const [students, setStudents] = useState(batch.demo_students || []);
  const [loading, setLoading] = useState(false);

  // Re-fetch fresh notes from the API so admin updates are always current
  useEffect(() => {
    const fetchFreshNotes = async () => {
      setLoading(true);
      try {
        const res = await api.get('/demo-requests/teacher-demo-batches');
        const fresh = (res.data.demoBatches || []).find(b => b.id === batch.id);
        if (fresh) setStudents(fresh.demo_students || []);
      } catch {
        // fall back to prop data
      } finally {
        setLoading(false);
      }
    };
    fetchFreshNotes();
  }, [batch.id]);

  return (
    <Modal
      open={true}
      onClose={onClose}
      title={batch.name}
      subtitle={[batch.language && `Course: ${batch.language}`, batch.level && `Sub-Course: ${batch.level}`].filter(Boolean).join(' • ') || 'Demo Batch'}
      size="md"
      footer={
        <div className="pt-3 border-t border-hair">
          <Button className="w-full" onClick={onClose}>Close</Button>
        </div>
      }
    >
      <div className="space-y-4 text-left">
        {loading ? (
          <div className="py-6 text-ink-4 text-label-sm">Loading latest notes…</div>
        ) : students.length === 0 ? (
          <div className="py-6 text-ink-4 text-label-sm">No demo students in this batch yet.</div>
        ) : students.map((s, idx) => (
          <div key={s.id || idx} className="p-4 rounded-inner border border-hair bg-inset space-y-2 text-left">
            <div className="flex items-center gap-2 flex-wrap">
              <p className="text-body-sm font-semibold text-ink">{s.full_name}</p>
              {s.language && <Badge variant="accent">Course: {s.language}</Badge>}
              {s.current_level && <Badge variant="neutral">Sub-Course: {s.current_level}</Badge>}
              {s.status && (
                <Badge variant={s.status === 'demo_taken' ? 'ok' : s.status === 'scheduled' ? 'warn' : 'neutral'}>
                  {s.status === 'demo_taken' ? 'Demo Taken' : s.status === 'scheduled' ? 'Scheduled' : s.status}
                </Badge>
              )}
            </div>
            {s.scheduled_at && (
              <p className="text-fine text-acc-ink font-semibold flex items-center gap-1.5"><CalendarIcon className="w-3.5 h-3.5" /> {fmtDate(s.scheduled_at)}</p>
            )}
            {s.preferred_timing && (
              <p className="text-fine text-ink-2 flex items-center gap-1.5"><ClockFilledIcon className="w-3.5 h-3.5" /> Preferred: {s.preferred_timing}</p>
            )}
            {s.message && (
              <p className="text-fine text-ink-2 flex items-center gap-1.5"><TargetIcon className="w-3.5 h-3.5" /> Goal: {s.message}</p>
            )}
            {s.notes ? (
              <div className="p-3 bg-warn-tint border border-warn/20 rounded-inner">
                <p className="text-micro font-mono font-medium text-warn-ink uppercase tracking-[0.12em] mb-1 flex items-center gap-1.5"><NoteIcon className="w-3 h-3" /> Internal Notes (Admin)</p>
                <p className="text-fine text-warn-ink whitespace-pre-line">{s.notes}</p>
              </div>
            ) : (
              <p className="text-fine text-ink-4 italic">No internal notes added yet.</p>
            )}
          </div>
        ))}
      </div>
    </Modal>
  );
}

// ─── Student Notes Card ───────────────────────────────────────────────────────
function StudentNoteCard({ student }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <div className="p-3 rounded-inner border border-hair bg-inset text-left">
      <div className="flex items-center justify-between gap-2">
        <div className="flex-1 min-w-0">
          <p className="text-label-sm font-semibold text-ink truncate">{student.full_name}</p>
          <p className="text-fine text-ink-3 truncate">{student.email}</p>
          <div className="flex flex-wrap gap-1.5 mt-1.5">
            {student.language && <Badge variant="accent">Course: {student.language}</Badge>}
            {student.current_level && <Badge variant="neutral">Sub-Course: {student.current_level}</Badge>}
            {student.status && (
              <Badge variant={student.status === 'demo_taken' ? 'ok' : student.status === 'scheduled' ? 'warn' : 'neutral'}>
                {student.status === 'demo_taken' ? 'Demo Taken' : student.status === 'scheduled' ? 'Scheduled' : student.status}
              </Badge>
            )}
          </div>
        </div>
        {student.notes && (
          <Button size="xs" variant="secondary" className="shrink-0" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
            <NoteIcon className="w-3.5 h-3.5" /> Notes
            <ChevronDownIcon className={`w-3 h-3 transition-transform duration-[160ms] ease-soft ${expanded ? 'rotate-180' : ''}`} />
          </Button>
        )}
      </div>

      {student.scheduled_at && (
        <div className="mt-2 text-fine text-acc-ink font-semibold flex items-center gap-1.5">
          <CalendarIcon className="w-3.5 h-3.5" /> {fmtDate(student.scheduled_at)}
        </div>
      )}

      {student.preferred_timing && (
        <div className="mt-1 text-fine text-ink-2 flex items-center gap-1.5">
          <ClockFilledIcon className="w-3.5 h-3.5" /> Preferred: {student.preferred_timing}
        </div>
      )}

      {student.message && (
        <div className="mt-1 text-fine text-ink-2 flex items-center gap-1.5">
          <TargetIcon className="w-3.5 h-3.5" /> Goal: {student.message}
        </div>
      )}

      {expanded && student.notes && (
        <div className="mt-2 p-2.5 bg-warn-tint border border-warn/20 rounded-inner">
          <p className="text-micro font-mono font-medium text-warn-ink uppercase tracking-[0.12em] mb-1">Internal Notes (Admin)</p>
          <p className="text-fine text-warn-ink whitespace-pre-line">{student.notes}</p>
        </div>
      )}
    </div>
  );
}

export default function TeacherDemoBatchesPage() {
  const navigate = useNavigate();
  const [demoBatches, setDemoBatches] = useState([]);
  const [loading, setLoading] = useState(true);
  const [expandedBatch, setExpandedBatch] = useState(null);
  const [infoModalBatch, setInfoModalBatch] = useState(null);

  /** Pure loader — no state, so the effect can await it behind a guard. */
  async function loadDemoBatches() {
    const res = await api.get('/demo-requests/teacher-demo-batches');
    return res.data.demoBatches || [];
  }

  useEffect(() => {
    let cancelled = false;
    loadDemoBatches()
      .then((list) => { if (!cancelled) setDemoBatches(list); })
      .catch(() => { if (!cancelled) toast.error('Failed to load demo batches'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  if (loading) return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        <SkeletonListPage rows={4} />
      </div>
    </DashboardLayout>
  );

  const allDemoStudents = demoBatches.flatMap(b => b.demo_students || []);
  const totalTrialStudents = demoBatches.reduce(
    (sum, b) => sum + (Number(b.student_count) || (b.demo_students || []).length || 0),
    0
  );
  const upcomingDemos = allDemoStudents.filter(s => s.status === 'scheduled').length;
  const completedDemos = allDemoStudents.filter(s => s.status === 'demo_taken').length;
  const kpiStats = [
    { label: 'Demo Batches', value: demoBatches.length },
    { label: 'Trial Students', value: totalTrialStudents, tone: 'text-acc' },
    { label: 'Upcoming Demos', value: upcomingDemos, tone: 'text-warn' },
    { label: 'Completed Demos', value: completedDemos, tone: 'text-ok' },
  ];

  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <p className="text-micro uppercase tracking-[0.12em] text-ink-4 font-mono mb-1">
              Trial Cohorts
            </p>
            <h1 className="text-page-title font-bold text-ink tracking-tight font-display">
              Demo Batches
            </h1>
            <p className="text-body-sm text-ink-3 mt-1">
              Your assigned demo sessions, trial student roster, and internal evaluation notes
            </p>
          </div>
        </div>

        <StatBand stats={kpiStats} items={kpiStats} />

        {demoBatches.length === 0 ? (
          <Card>
            <EmptyState
              icon={GraduationIcon}
              title="No demo batches assigned"
              helper="Admin will assign demo batches when students request demos."
            />
          </Card>
        ) : (
          <div className="space-y-4">
            {demoBatches.map((batch) => {
              const students = batch.demo_students || [];
              const isExpanded = expandedBatch === batch.id;
              const stats = [
                { label: 'Students', value: batch.student_count || 0 },
                { label: 'Demo Requests', value: batch.demo_request_count || 0 },
                { label: 'Start', value: batch.start_date ? new Date(batch.start_date).toLocaleDateString() : '—' },
              ];
              return (
                <section key={batch.id} className="bg-card rounded-card border border-hair shadow-e-card overflow-hidden text-left">
                  <div className="flex flex-wrap items-start justify-between gap-4 px-6 pt-5 pb-4">
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="w-7 h-7 rounded-chip bg-acc-tint text-acc flex items-center justify-center shrink-0">
                        <GraduationIcon className="w-4 h-4" />
                      </span>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <h3 className="text-h5 font-semibold text-ink truncate">{batch.name}</h3>
                          <Badge variant="warn">Demo</Badge>
                          {batch.language && <Badge variant="accent">Course: {batch.language}</Badge>}
                          {batch.level && <Badge>Sub-Course: {batch.level}</Badge>}
                        </div>
                        {batch.start_date && (
                          <p className="text-label-sm text-ink-3 mt-0.5">Starts {new Date(batch.start_date).toLocaleDateString()}</p>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 flex-wrap shrink-0">
                      <Button size="sm" onClick={() => setInfoModalBatch(batch)}>
                        View Batch
                      </Button>
                      <Button size="sm" variant="secondary" onClick={() => navigate(`/dashboard/classes?batch=${batch.id}`)}>
                        Classes
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setInfoModalBatch(batch)}>
                        <NoteIcon className="w-4 h-4" /> Info
                      </Button>
                      {students.length > 0 && (
                        <Button
                          size="sm"
                          variant="secondary"
                          aria-expanded={isExpanded}
                          onClick={() => setExpandedBatch(isExpanded ? null : batch.id)}
                        >
                          <UsersIcon className="w-4 h-4" /> {students.length}
                          <ChevronDownIcon className={`w-4 h-4 transition-transform duration-[160ms] ease-soft ${isExpanded ? 'rotate-180' : ''}`} />
                        </Button>
                      )}
                    </div>
                  </div>

                  {/* Three across on a phone is nine characters per cell: the
                      band stacks on small screens instead of crushing the
                      date and the counts. */}
                  <div className="grid grid-cols-1 divide-y divide-hair border-t border-hair sm:grid-cols-3 sm:divide-x sm:divide-y-0">
                    {stats.map((s) => (
                      <div key={s.label} className="px-5 py-4 min-w-0">
                        <p className="text-micro font-medium uppercase tracking-[0.12em] text-ink-4 font-mono truncate">{s.label}</p>
                        <p className="mt-1.5 text-stat font-bold leading-none tabular-nums font-mono text-ink">{s.value}</p>
                      </div>
                    ))}
                  </div>

                  {isExpanded && students.length > 0 && (
                    <div className="px-6 py-5 border-t border-hair">
                      <p className="text-micro font-medium uppercase tracking-[0.12em] text-ink-4 font-mono mb-3">
                        Demo Students & Internal Notes
                      </p>
                      <div className="space-y-2">
                        {students.map((s, idx) => (
                          <StudentNoteCard key={s.id || idx} student={s} />
                        ))}
                      </div>
                    </div>
                  )}
                </section>
              );
            })}
          </div>
        )}

      {infoModalBatch && (
        <BatchInfoModal batch={infoModalBatch} onClose={() => setInfoModalBatch(null)} />
      )}
      </div>
    </DashboardLayout>
  );
}
