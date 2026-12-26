import { useState, useEffect, useCallback } from 'react';
import toast from 'react-hot-toast';
import {
  Search, Download, Printer, Lightbulb, ChevronLeft, ChevronRight,
} from 'lucide-react';
import api from '../services/api';
import Card from './Card';
import Button from './Button';
import Badge from './Badge';
import Modal from './Modal';
import Field from './ui/Field';
import RadioGroup from './ui/Radio';
import { fieldClass } from './ui/control';
import LoadingSpinner from './LoadingSpinner';
import PrintSheet from './print/PrintSheet';
import { MiniBar } from './data/micro';
import { printElement } from '../utils/print';

const OVERRIDE_OPTIONS = [
  { value: 'present', label: 'Present', dotClass: 'bg-ok' },
  { value: 'late', label: 'Late', dotClass: 'bg-warn' },
  { value: 'absent', label: 'Absent', dotClass: 'bg-bad' },
];

export default function AttendanceRegister({ batchId, batchName, canEdit = false }) {
  const [currentMonth, setCurrentMonth] = useState(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  });
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [overrideModal, setOverrideModal] = useState(null); // { student, classItem, record }
  const [overrideStatus, setOverrideStatus] = useState('present');
  const [overrideNotes, setOverrideNotes] = useState('');
  const [updating, setUpdating] = useState(false);

  // Pure loader — no state. The effect awaits it behind a cancellation guard,
  // so it never sets state synchronously and never writes state after the
  // register has been replaced.
  const loadRegister = useCallback(async (month) => {
    const res = await api.get(`/batches/${batchId}/attendance-register?month=${month}`);
    return res.data;
  }, [batchId]);

  useEffect(() => {
    let cancelled = false;
    loadRegister(currentMonth)
      .then((payload) => { if (!cancelled) setData(payload); })
      .catch((err) => {
        if (cancelled) return;
        console.error('Fetch register error:', err);
        toast.error('Failed to load the attendance register');
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [loadRegister, currentMonth]);

  const fetchRegister = async (month) => {
    setLoading(true);
    try {
      const res = await api.get(`/batches/${batchId}/attendance-register?month=${month}`);
      setData(res.data);
    } catch (err) {
      console.error('Failed to load attendance register:', err);
      toast.error('Failed to load attendance register');
    } finally {
      setLoading(false);
    }
  };

  const changeMonth = (delta) => {
    const [y, m] = currentMonth.split('-').map(Number);
    const date = new Date(y, m - 1 + delta, 1);
    const nextMonth = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
    setCurrentMonth(nextMonth);
  };

  const monthLabel = () => {
    const [y, m] = currentMonth.split('-').map(Number);
    const d = new Date(y, m - 1, 1);
    return d.toLocaleString('en-IN', { month: 'long', year: 'numeric' });
  };

  const handleOverrideSubmit = async (e) => {
    e.preventDefault();
    if (!overrideModal) return;
    setUpdating(true);
    try {
      await api.post(`/batches/${batchId}/classes/${overrideModal.classItem.id}/attendance-override`, {
        student_id: overrideModal.student.id,
        status: overrideStatus,
        notes: overrideNotes
      });
      toast.success('Attendance updated successfully');
      setOverrideModal(null);
      fetchRegister(currentMonth);
    } catch (err) {
      toast.error(err.response?.data?.error || 'Failed to update attendance');
    } finally {
      setUpdating(false);
    }
  };

  const exportToExcel = () => {
    if (!data || !data.students || data.students.length === 0) {
      return toast.error('No attendance data available to export');
    }

    const headers = [
      'Student Name',
      'Email',
      'Phone',
      ...data.classes.map(c => `"${new Date(c.scheduled_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' })} - ${c.title.replace(/"/g, '""')}"`),
      'Present Count',
      'Late Count',
      'Absent Count',
      'Total Classes',
      'Attendance Rate (%)'
    ];

    const rows = data.students.map(s => {
      const classCols = data.classes.map(c => {
        const r = s.records[c.id];
        if (!r) return 'N/A';
        if (r.status === 'present') return 'Present';
        if (r.status === 'late') return `Late (${r.duration_minutes || ''}m)`;
        if (r.status === 'absent') return 'Absent';
        if (r.status === 'scheduled') return 'Scheduled';
        return r.label || '—';
      });

      return [
        `"${s.name.replace(/"/g, '""')}"`,
        `"${s.email}"`,
        `"${s.phone || ''}"`,
        ...classCols,
        s.present_count,
        s.late_count,
        s.absent_count,
        s.total_applicable,
        `"${s.attendance_percentage}%"`
      ].join(',');
    });

    const csvContent = '\uFEFF' + [headers.join(','), ...rows].join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    link.setAttribute('download', `Attendance_${batchName || 'Batch'}_${currentMonth}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    toast.success('Attendance register exported to CSV');
  };

  const handlePrint = () => {
    printElement('attendance-register-sheet', {
      title: `Attendance register — ${batchName || 'Batch'}`,
    });
  };

  // Opens the same override modal for a cell. Kept as one function so the
  // pointer and keyboard paths can never drift apart.
  const openOverride = (student, classItem, record) => {
    setOverrideModal({ student, classItem, record });
    setOverrideStatus(record.status === 'absent' ? 'present' : record.status);
    setOverrideNotes(record.notes || '');
  };

  const filteredStudents = data?.students?.filter(s => {
    if (!search) return true;
    const q = search.toLowerCase();
    return s.name?.toLowerCase().includes(q) || s.email?.toLowerCase().includes(q) || s.phone?.includes(q);
  }) || [];

  return (
    <div className="space-y-4">
      {/* Action Bar & Month Navigator — month first, secondary actions below on phones */}
      <div className="flex flex-col gap-3 rounded-inner border border-hair bg-card p-3 sm:flex-row sm:items-center sm:justify-between sm:p-4 print:hidden">
        <div className="flex min-w-0 items-center gap-1.5">
          <Button size="xs" variant="secondary" className="h-10 sm:h-8" onClick={() => changeMonth(-1)}>
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" /> Prev
          </Button>
          <div className="min-w-0 flex-1 rounded-ctrl bg-inset px-2 py-2 text-center text-xs font-bold font-mono text-ink sm:min-w-[150px] sm:flex-none sm:py-1.5">
            <span className="block truncate">{monthLabel()}</span>
          </div>
          <Button size="xs" variant="secondary" className="h-10 sm:h-8" onClick={() => changeMonth(1)}>
            Next <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 flex-1 sm:flex-none">
            <input
              type="text"
              placeholder="Filter student..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label="Filter student"
              className={`${fieldClass({ size: 'sm' })} h-10 pl-8 pr-3 sm:h-8 sm:w-44`}
            />
            <span className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-4">
              <Search className="h-3.5 w-3.5" aria-hidden="true" />
            </span>
          </div>

          <Button size="xs" variant="secondary" className="h-10 flex-1 sm:h-8 sm:flex-none flex items-center gap-1.5" onClick={exportToExcel}>
            <Download className="w-3.5 h-3.5" aria-hidden="true" /> Export Excel
          </Button>

          <Button size="xs" variant="primary" className="h-10 flex-1 sm:h-8 sm:flex-none flex items-center gap-1.5" onClick={handlePrint} disabled={loading || !data}>
            <Printer className="w-3.5 h-3.5" aria-hidden="true" /> Print Ledger
          </Button>
        </div>
      </div>

      <PrintSheet
        id="attendance-register-sheet"
        title="Attendance Register"
        subtitle={`${batchName || 'Batch'} · ${monthLabel()}`}
        meta={data ? [
          { label: 'Batch', value: batchName || 'Batch' },
          { label: 'Month', value: monthLabel() },
          { label: 'Classes held', value: `${data.summary.total_classes_held} / ${data.classes.length}` },
          { label: 'Average attendance', value: `${data.summary.average_attendance}%` },
        ] : []}
        footerNote="Green = present, yellow = late, red = absent, white = upcoming."
        contentClassName="space-y-4"
      >
      {/* Monthly KPI Summary Band */}
      {data && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          <Card className="p-3 border-l-4 border-l-primary">
            <p className="text-micro uppercase font-bold text-ink-4 tracking-wider">Classes Held</p>
            <p className="text-xl font-bold font-mono text-ink mt-0.5">{data.summary.total_classes_held} <span className="text-xs text-ink-3 font-normal">/ {data.classes.length}</span></p>
          </Card>
          <Card className="p-3 border-l-4 border-l-ok">
            <p className="text-micro uppercase font-bold text-ok tracking-wider">Avg Attendance</p>
            <p className="text-xl font-bold font-mono text-ok-ink mt-0.5">{data.summary.average_attendance}%</p>
          </Card>
          <Card className="p-3 border-l-4 border-l-warn">
            <p className="text-micro uppercase font-bold text-warn tracking-wider">Enrolled Students</p>
            <p className="text-xl font-bold font-mono text-ink mt-0.5">{data.students.length}</p>
          </Card>
          <Card className="p-3 border-l-4 border-l-lilac">
            <p className="text-micro uppercase font-bold text-lilac-ink tracking-wider">Perfect Attendance</p>
            <p className="text-xl font-bold font-mono text-ink mt-0.5">
              {data.students.filter(s => s.attendance_percentage === 100 && s.total_applicable > 0).length}
            </p>
          </Card>
        </div>
      )}

      {/* Attendance Register Ledger Grid — the grid scrolls inside this card,
          never the page. The student column and the header stay pinned, and
          each row carries its own P/L/A summary under the name. */}
      <Card className="overflow-hidden border border-hair shadow-e-card" padded={false}>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-hair bg-slab px-3 py-2.5 text-micro text-ink-3 print:hidden sm:gap-x-4">
          <span className="w-full font-mono text-micro font-bold uppercase tracking-[0.12em] text-ink-4">
            Legend
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="grid h-4 w-4 shrink-0 place-items-center rounded-seg bg-ok-tint text-micro font-bold text-ok-ink">P</span>
            Present
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="grid h-4 w-4 place-items-center rounded-seg bg-warn-tint text-micro font-bold text-warn-ink">L</span>
            Late (&gt;10 min)
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="grid h-4 w-4 place-items-center rounded-seg bg-bad-tint text-micro font-bold text-bad-ink">A</span>
            Absent
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="grid h-4 w-4 place-items-center rounded-seg border border-dashed border-hairS bg-card text-micro font-bold text-ink-4">·</span>
            Upcoming
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="grid h-4 w-4 place-items-center text-micro text-ink-4">—</span>
            Enrolled later
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="h-1 w-5 shrink-0 overflow-hidden rounded-full bg-inset" aria-hidden="true">
              <span className="block h-full w-2/3 rounded-full bg-ok" />
            </span>
            Attendance rate
          </span>
          {!canEdit && (
            <span className="w-full text-micro italic text-ink-4">
              Read-only view — ask your batch admin to correct a mark.
            </span>
          )}
          {canEdit && (
            <span className="w-full text-micro italic text-ink-4 sm:ml-auto sm:w-auto flex items-center gap-1">
              <Lightbulb className="w-3.5 h-3.5 text-warn shrink-0" aria-hidden="true" /> Tip: Click any P / L / A cell to adjust or override it.
            </span>
          )}
        </div>

        {loading ? (
          <LoadingSpinner message="Loading monthly attendance ledger…" minHeight={420} />
        ) : !data || data.classes.length === 0 ? (
          <div className="py-16 text-center text-xs text-ink-4">
            No live classes were scheduled for {monthLabel()} in this cohort.
          </div>
        ) : (
          <div className="max-h-[45dvh] overflow-auto overscroll-contain">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr>
                  <th className="sticky top-0 z-sticky hidden border-b border-hair bg-slab px-2 py-2 text-center text-micro font-mono font-bold uppercase tracking-wider text-ink-4 sm:table-cell">
                    #
                  </th>
                  <th className="sticky left-0 top-0 z-sticky w-[150px] min-w-[150px] max-w-[150px] border-b border-r border-hair bg-slab px-3 py-2 text-left font-mono text-micro font-bold uppercase tracking-[0.12em] text-ink">
                    Student
                  </th>
                  {data.classes.map((cls) => {
                    const d = new Date(cls.scheduled_at);
                    return (
                      <th
                        key={cls.id}
                        title={`${cls.title}\n${d.toLocaleString('en-IN')}`}
                        className="sticky top-0 z-sticky min-w-[40px] cursor-help border-b border-l border-hair bg-slab px-1 py-2 text-center font-bold text-ink"
                      >
                        <div className="font-mono text-micro leading-none">{d.getDate()}</div>
                        <div className="mt-0.5 font-mono text-micro uppercase tracking-tighter text-ink-4">
                          {d.toLocaleString('en-IN', { weekday: 'narrow' })}
                        </div>
                      </th>
                    );
                  })}
                  <th className="sticky top-0 z-sticky min-w-[44px] border-b border-l border-hair bg-slab px-1 py-2 text-center font-mono text-micro font-bold uppercase text-ink-4" title="Present">P</th>
                  <th className="sticky top-0 z-sticky min-w-[44px] border-b border-l border-hair bg-slab px-1 py-2 text-center font-mono text-micro font-bold uppercase text-ink-4" title="Late">L</th>
                  <th className="sticky top-0 z-sticky min-w-[44px] border-b border-l border-hair bg-slab px-1 py-2 text-center font-mono text-micro font-bold uppercase text-ink-4" title="Absent">A</th>
                  <th className="sticky top-0 z-sticky min-w-[72px] border-b border-l border-hair bg-slab px-2 py-2 text-center font-mono text-micro font-bold uppercase text-ink-4" title="Attendance rate">Rate</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-hair bg-card">
                {filteredStudents.length === 0 ? (
                  <tr>
                    <td colSpan={data.classes.length + 6} className="py-8 text-center text-ink-4">
                      No matching students found
                    </td>
                  </tr>
                ) : (
                  filteredStudents.map((student, sIdx) => {
                    const rate = student.attendance_percentage;
                    const rateBadgeVariant = rate >= 85 ? 'ok' : rate >= 70 ? 'warn' : 'bad';

                    return (
                      <tr key={student.id} className="group transition-colors hover:bg-slab/60">
                        <td className="hidden px-2 py-2 text-center font-mono text-micro text-ink-4 sm:table-cell">{sIdx + 1}</td>
                        <td className="sticky left-0 z-card-inner border-r border-hair bg-card px-3 py-2 align-middle group-hover:bg-slab">
                          <p className="max-w-[126px] truncate text-xs font-semibold text-ink sm:max-w-[180px]">{student.name}</p>
                          <p className="max-w-[126px] truncate text-micro font-normal text-ink-4 sm:max-w-[180px]">{student.email}</p>
                          {/* Rate as a bar, not only as digits: a 100% row and a
                              40% row must not look the same once a teacher
                              scrolls past twenty names. Mint is the attendance
                              category tone (see data/tones.js); the pass/fail
                              judgement stays on the Rate badge. */}
                          <div className="mt-1.5 flex items-center gap-1.5">
                            <span className="min-w-0 flex-1">
                              <MiniBar value={rate} max={100} />
                            </span>
                            <span className="shrink-0 font-mono text-micro font-bold tabular-nums text-ink-2">{rate}%</span>
                          </div>
                          <p className="mt-1 flex items-center gap-1.5 font-mono text-micro tabular-nums">
                            <span className="font-bold text-ok-ink">{student.present_count}P</span>
                            <span className="text-warn-ink">{student.late_count}L</span>
                            <span className="text-bad-ink">{student.absent_count}A</span>
                            <span className="text-ink-4">·</span>
                            <span className="text-ink-3">{student.present_count}/{student.total_applicable} held</span>
                          </p>
                        </td>

                        {data.classes.map((cls) => {
                          const r = student.records[cls.id];
                          let mark = '—';
                          let cellTone = 'text-ink-4';
                          let title = 'Not applicable';

                          if (r) {
                            if (r.status === 'present') {
                              mark = 'P';
                              cellTone = 'bg-ok-tint text-ok-ink';
                              title = r.duration_minutes ? `Present • Duration: ${r.duration_minutes}m` : 'Present';
                            } else if (r.status === 'late') {
                              mark = 'L';
                              cellTone = 'bg-warn-tint text-warn-ink';
                              title = r.duration_minutes ? `Late • Duration: ${r.duration_minutes}m` : 'Late';
                            } else if (r.status === 'absent') {
                              mark = 'A';
                              cellTone = 'bg-bad-tint text-bad-ink';
                              title = 'Absent';
                            } else if (r.status === 'scheduled') {
                              mark = '·';
                              cellTone = 'border border-dashed border-hairS bg-card text-ink-4';
                              title = 'Scheduled / Upcoming';
                            } else {
                              mark = '—';
                              title = 'Not applicable';
                            }
                          }

                          const interactive = canEdit && r && r.status !== 'na';
                          const cellClass = `mx-auto my-1 flex h-10 min-w-[40px] w-full items-center justify-center rounded-seg text-micro font-bold ${cellTone}`;

                          return (
                            <td
                              key={cls.id}
                              title={title}
                              className="select-none border-l border-hair p-0 text-center align-middle"
                            >
                              {interactive ? (
                                <button
                                  type="button"
                                  onClick={() => openOverride(student, cls, r)}
                                  className={`${cellClass} cursor-pointer hover:opacity-75 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-acc/50`}
                                  aria-label={`${student.name} — ${title}. Edit attendance.`}
                                >
                                  {mark}
                                </button>
                              ) : (
                                <span className={cellClass}>{mark}</span>
                              )}
                            </td>
                          );
                        })}

                        <td className="border-l border-hair px-1 py-2 text-center font-mono font-bold text-ok-ink">
                          {student.present_count}
                        </td>
                        <td className="border-l border-hair px-1 py-2 text-center font-mono font-bold text-warn-ink">
                          {student.late_count}
                        </td>
                        <td className="border-l border-hair px-1 py-2 text-center font-mono font-bold text-bad-ink">
                          {student.absent_count}
                        </td>
                        <td className="border-l border-hair px-2 py-2 text-center">
                          <Badge variant={rateBadgeVariant}>
                            {student.attendance_percentage}%
                          </Badge>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      </PrintSheet>

      {/* Manual Override — the one dialog surface, so Escape, the focus trap,
          the scroll lock and the discard prompt come from Modal rather than
          from a second copy of them written here. */}
      <Modal
        open={Boolean(overrideModal)}
        onClose={() => setOverrideModal(null)}
        size="sm"
        title="Update attendance record"
        subtitle={
          overrideModal
            ? `${overrideModal.student.name} · ${overrideModal.classItem.title}`
            : undefined
        }
      >
        {overrideModal && (
          <form onSubmit={handleOverrideSubmit} className="space-y-4">
            <RadioGroup
              label="Status"
              name="attendance-override-status"
              value={overrideStatus}
              onChange={setOverrideStatus}
              options={OVERRIDE_OPTIONS.map((opt) => ({
                value: opt.value,
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <span className={`h-2 w-2 shrink-0 rounded-full ${opt.dotClass}`} aria-hidden="true" />
                    {opt.label}
                  </span>
                ),
              }))}
            />

            <Field htmlFor="attendance-override-notes" label="Notes / Reason (Optional)">
              <input
                id="attendance-override-notes"
                type="text"
                value={overrideNotes}
                onChange={(e) => setOverrideNotes(e.target.value)}
                placeholder="e.g. Joined by phone, excused leave"
                className={fieldClass({ size: 'md' })}
              />
            </Field>

            <div className="flex gap-2 pt-1">
              <Button size="sm" type="submit" disabled={updating} className="flex-1">
                {updating ? 'Saving...' : 'Save Record'}
              </Button>
              <Button size="sm" type="button" variant="secondary" onClick={() => setOverrideModal(null)}>
                Cancel
              </Button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
}
