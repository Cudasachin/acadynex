import { lazy, Suspense, useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import Section from './Section';
import SectionHeading from './SectionHeading';
import ProgramIcon from './ProgramIcon';

const ProgramModal = lazy(() => import('./ProgramModal'));

const FILTER_CLASS =
  'h-9 w-auto cursor-pointer rounded-lg border border-hair bg-transparent pl-3 pr-9 text-sm font-medium text-ink-2 transition-colors hover:border-hairS focus:outline-none focus:ring-2 focus:ring-acc/25';

/**
 * The programme directory as a table, not a marketplace: one row per
 * programme with its sub-course count and descriptor, no per-row CTA, and a
 * single configuration action beneath the list.
 */
export default function ProgramsSection({ onBookDemo }) {
  const [selectedProgram, setSelectedProgram] = useState(null);
  const [programs, setPrograms] = useState([]);
  const [loading, setLoading] = useState(true);
  const [courseFilter, setCourseFilter] = useState('all');
  const [subCourseFilter, setSubCourseFilter] = useState('all');

  useEffect(() => {
    const target = document.getElementById('programs');
    let cancelled = false;
    const load = () => {
      import('./ProgramModal').catch(() => {});
      fetch(`${import.meta.env.VITE_API_URL}/languages`)
        .then((r) => r.json())
        .then((r) => { if (!cancelled) setPrograms(r.languages || []); })
        .catch(() => { if (!cancelled) setPrograms([]); })
        .finally(() => { if (!cancelled) setLoading(false); });
    };
    if (!target || typeof IntersectionObserver === 'undefined') {
      load();
      return () => { cancelled = true; };
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        load();
      }
    }, { rootMargin: '400px 0px' });
    observer.observe(target);
    return () => { cancelled = true; observer.disconnect(); };
  }, []);

  const courseOptions = programs.map((p) => p.name).filter(Boolean);
  const subCourseOptions = [
    ...new Set(programs.flatMap((p) => (p.levels || []).map((l) => l.level || l.name).filter(Boolean))),
  ];
  const filteredPrograms = programs.filter((p) => {
    if (courseFilter !== 'all' && p.name !== courseFilter) return false;
    if (subCourseFilter !== 'all' && !(p.levels || []).some((l) => (l.level || l.name) === subCourseFilter)) return false;
    return true;
  });

  const feeRange = (prog) => {
    const prices = (prog.levels || [])
      .map((level) => Number(level.price))
      .filter((value) => Number.isFinite(value) && value > 0);
    if (!prices.length) return 'On request';
    const format = (value) => `INR ${value.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
    const min = Math.min(...prices);
    const max = Math.max(...prices);
    return min === max ? format(min) : `INR ${min.toLocaleString('en-IN', { maximumFractionDigits: 0 })} to ${max.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
  };

  return (
    <Section id="programs">
      <div className="grid items-end gap-8 lg:grid-cols-12 lg:gap-16">
        <SectionHeading
          className="lg:col-span-7"
          size="md"
          title="Programmes, configured for your institute"
        />
        <p className="text-base leading-relaxed text-ink-2 lg:col-span-5">
          Courses, sub-courses, cohorts, assessments and payment plans are shaped in one system.
          The directory below comes from the platform itself, not a static catalogue.
        </p>
      </div>

      {!loading && programs.length > 0 && (
        <div className="mt-10 flex flex-wrap items-center justify-between gap-4 border-b border-hair pb-4">
          <div className="flex flex-wrap items-center gap-3">
            <select
              aria-label="Filter by programme"
              value={courseFilter}
              onChange={(e) => setCourseFilter(e.target.value)}
              className={FILTER_CLASS}
            >
              <option value="all">All programmes</option>
              {courseOptions.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
            <select
              aria-label="Filter by sub-course"
              value={subCourseFilter}
              onChange={(e) => setSubCourseFilter(e.target.value)}
              className={FILTER_CLASS}
            >
              <option value="all">All sub-courses</option>
              {subCourseOptions.map((c) => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>
          </div>
          <p className="text-sm tabular-nums text-ink-3">
            {filteredPrograms.length} {filteredPrograms.length === 1 ? 'programme' : 'programmes'}
          </p>
        </div>
      )}

      <div className="lg:border-b lg:border-hair">
        {!loading && filteredPrograms.length > 0 && (
          <div className="hidden grid-cols-[minmax(0,1fr)_7rem_10rem_9rem_7rem_1.25rem] gap-5 px-3 py-3 text-[13px] font-medium text-ink-4 lg:grid">
            <span>Programme</span>
            <span>Sub-courses</span>
            <span>Fee plan</span>
            <span>Assessment</span>
            <span>Status</span>
            <span className="sr-only">Open</span>
          </div>
        )}

        {loading ? (
          <div className="mt-2 space-y-3">
            {Array.from({ length: 5 }).map((_, index) => (
              <div key={index} className="h-14 animate-pulse rounded-lg bg-inset" />
            ))}
          </div>
        ) : filteredPrograms.length === 0 ? (
          <p className="py-14 text-center text-sm text-ink-3">
            No programmes listed matching your filter.
          </p>
        ) : (
          filteredPrograms.map((prog) => {
            const cohorts = Number(prog.cohort_count);
            return (
              <button
                key={prog.id}
                type="button"
                onClick={() => setSelectedProgram(prog)}
                className="group -mx-3 grid w-[calc(100%+1.5rem)] grid-cols-[minmax(0,1fr)_auto] items-center gap-4 rounded-lg border-b border-hair px-3 py-4 text-left transition-colors duration-200 hover:bg-slab/80 lg:grid-cols-[minmax(0,1fr)_7rem_10rem_9rem_7rem_1.25rem] lg:gap-5 lg:border-b-0"
              >
                <span className="flex min-w-0 items-center gap-4">
                  <ProgramIcon title={prog.name} icon={prog.icon} size={20} className="text-ink-4" />
                  <span className="min-w-0">
                    <span className="block truncate text-[15px] font-medium text-ink">{prog.name}</span>
                    <span className="mt-0.5 block truncate text-sm text-ink-3">
                      {prog.description || 'Structured syllabus aligned with academic and industry standards.'}
                      {Number.isFinite(cohorts) && cohorts > 0 && (
                        <span className="text-ink-4"> · {cohorts} {cohorts === 1 ? 'cohort' : 'cohorts'}</span>
                      )}
                    </span>
                  </span>
                </span>
                <span className="hidden text-sm tabular-nums text-ink-3 lg:block">
                  {prog.levels?.length || 0}
                </span>
                <span className="hidden whitespace-nowrap text-sm tabular-nums text-ink-3 lg:block">
                  {feeRange(prog)}
                </span>
                <span className="hidden text-sm text-ink-3 lg:block">
                  {(prog.levels?.length || 0) > 0 ? 'Per sub-course' : 'Not set'}
                </span>
                <span className="hidden text-sm text-ink-3 lg:block">
                  {prog.is_published === false ? 'Draft' : 'Published'}
                </span>
                <ChevronRight
                  className="ml-auto h-4 w-4 shrink-0 text-ink-4 transition-colors group-hover:text-ink lg:ml-0"
                  aria-hidden="true"
                />
              </button>
            );
          })
        )}
      </div>

      <div className="mt-10 flex flex-wrap items-center justify-between gap-4">
        <button
          type="button"
          onClick={onBookDemo}
          className="group inline-flex cursor-pointer items-center gap-2 text-sm font-semibold text-ink transition-colors hover:text-acc"
        >
          Explore programme configuration
          <span aria-hidden="true" className="transition-transform duration-200 group-hover:translate-x-0.5">→</span>
        </button>
        <p className="text-sm text-ink-3">Need a custom programme or a multi-campus rollout?</p>
      </div>

      {selectedProgram && (
        <Suspense fallback={null}>
          <ProgramModal program={selectedProgram} onClose={() => setSelectedProgram(null)} />
        </Suspense>
      )}
    </Section>
  );
}
