import { useState } from 'react';
import Section from './Section';
import CountUpOnView from './CountUpOnView';

const METRICS = [
  { value: 150, label: 'participants per live room', note: 'One self-hosted room' },
  { value: 7, label: 'learning spheres served', note: 'One codebase' },
  { value: 0, label: 'per-seat licensing fees', note: 'Fixed infrastructure cost' },
  { value: 1, label: 'unified operating system', note: 'Classroom, courseware, ledger' },
];

const INSTITUTIONS = [
  {
    name: 'Universities',
    outcome: 'Multi-department faculty allocation, semester cohorts, attendance and digital transcripts on one record, from admission to convocation.',
    light: '/images/tour/acadynex-tour-admin-dashboard-1920x1200.jpg',
    dark: '/images/tour/acadynex-tour-admin-dashboard-dark-1920x1200.jpg',
    caption: 'Admin Hub: cohorts, faculty and fee state across the institute.',
  },
  {
    name: 'Workforce academies',
    outcome: 'Mandatory compliance tracks and role-based courseware, with certificates an employer can verify.',
    light: '/images/acadynex-h5p-light-1920x1200.jpg',
    dark: '/images/acadynex-h5p-dark-1920x1200.jpg',
    caption: 'Interactive courseware: compliance modules with graded checkpoints.',
  },
  {
    name: 'STEM and coding institutes',
    outcome: 'Live labs and interactive courseware in the same room, with project milestones and mentor review between classes.',
    light: '/images/tour/acadynex-tour-teacher-studio-1920x1200.jpg',
    dark: '/images/tour/acadynex-tour-teacher-studio-dark-1920x1200.jpg',
    caption: 'Teacher studio: the live room, register and courseware in one column.',
  },
  {
    name: 'Test preparation',
    outcome: 'Timed mocks, diagnostic scorecards and live doubt rooms between papers. The fee ledger is the access gate.',
    light: '/images/tour/acadynex-tour-cbt-exam-runner-1920x1200.jpg',
    dark: '/images/tour/acadynex-tour-cbt-exam-runner-dark-1920x1200.jpg',
    caption: 'CBT runner: timer, question palette and submission trail.',
  },
  {
    name: 'Vocational accreditation',
    outcome: 'Modular qualification pathways with portfolio evidence and hardware-bound exam sessions, so an award rests on verified identity.',
    light: '/images/tour/acadynex-tour-device-locks-1920x1200.jpg',
    dark: '/images/tour/acadynex-tour-device-locks-dark-1920x1200.jpg',
    caption: 'Device locks: every exam session bound to one verified machine.',
  },
  {
    name: 'Professional coaching',
    outcome: 'Structured sub-course pathways, live workshops and installment plans on the same learner record.',
    light: '/images/tour/acadynex-tour-student-hub-1920x1200.jpg',
    dark: '/images/tour/acadynex-tour-student-hub-dark-1920x1200.jpg',
    caption: 'Student hub: courses, classes and dues in one account.',
  },
];

/**
 * Proof and the institutions: an open metric row, then six editorial rows.
 * Selecting a row opens one outcome statement and one product crop in place.
 */
export default function OutcomesSection() {
  const [active, setActive] = useState(0);

  return (
    <Section id="outcomes">
      <div className="grid items-end gap-8 lg:grid-cols-12 lg:gap-16">
        <h2 className="font-display text-[clamp(2rem,3.6vw,3rem)] font-semibold leading-[1.08] tracking-[-0.02em] text-ink lg:col-span-7">
          Built for the institutions behind learning.
        </h2>
        <p className="text-base leading-relaxed text-ink-2 sm:text-lg lg:col-span-5">
          One platform for the people, programmes and operations that make an institute run.
        </p>
      </div>

      <div className="mt-14 grid grid-cols-2 gap-x-6 gap-y-10 sm:grid-cols-4">
        {METRICS.map((metric) => (
          <div key={metric.label}>
            <div className="font-display text-[clamp(2.4rem,3.8vw,3.3rem)] font-semibold leading-none tracking-tight text-ink">
              <CountUpOnView value={metric.value} />
            </div>
            <p className="mt-3 text-sm font-medium text-ink-2">{metric.label}</p>
            <p className="mt-1 text-xs text-ink-4">{metric.note}</p>
          </div>
        ))}
      </div>

      <div className="mt-24">
        <h3 className="font-display text-[clamp(1.5rem,2.4vw,2rem)] font-semibold tracking-[-0.015em] text-ink">
          Who Acadynex is built for
        </h3>

        <div className="mt-8 border-t border-hair">
          {INSTITUTIONS.map((institution, index) => {
            const selected = index === active;
            const panelId = `institution-panel-${index}`;
            return (
              <div key={institution.name} className="border-b border-hair">
                <button
                  type="button"
                  aria-expanded={selected}
                  aria-controls={panelId}
                  onFocus={() => setActive(index)}
                  onClick={() => setActive(index)}
                  className="group flex w-full items-center justify-between gap-6 py-6 text-left"
                >
                  <span
                    className={`font-display text-[clamp(1.35rem,2.2vw,1.85rem)] leading-snug transition-colors duration-200 ${
                      selected ? 'font-semibold text-ink' : 'font-medium text-ink-3 group-hover:text-ink-2'
                    }`}
                  >
                    {institution.name}
                  </span>
                  <span
                    aria-hidden="true"
                    className={`h-1.5 w-1.5 shrink-0 rounded-full transition-colors duration-200 ${
                      selected ? 'bg-[var(--acc)]' : 'bg-transparent'
                    }`}
                  />
                </button>

                <div id={panelId} className={`accordion-panel ${selected ? 'is-open' : ''}`}>
                  <div>
                    <div className="grid gap-6 pb-7 lg:grid-cols-12 lg:gap-12">
                      <p className="text-base leading-relaxed text-ink-2 lg:col-span-6">
                        {institution.outcome}
                      </p>
                      <div className="lg:col-span-6">
                        <div className="product-frame aspect-[16/9]">
                          <img
                            src={institution.light}
                            alt={`Acadynex for ${institution.name.toLowerCase()}`}
                            loading="lazy"
                            decoding="async"
                            className="absolute inset-0 h-full w-full object-cover object-top"
                          />
                        </div>
                        <p className="mt-2.5 text-[13px] leading-relaxed text-ink-3">
                          {institution.caption}
                        </p>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </Section>
  );
}
