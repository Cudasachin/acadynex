import { useState } from 'react';
import Section from './Section';
import SectionHeading from './SectionHeading';

const WORKFLOWS = [
  {
    title: 'Teaching and live classrooms',
    copy: 'Timetable, attendance and the live room sit together. Faculty start a 150-seat class, share the board, take the register and publish the recording.',
    light: '/images/tour/acadynex-tour-teacher-studio-1920x1200.jpg',
    dark: '/images/tour/acadynex-tour-teacher-studio-dark-1920x1200.jpg',
    caption: "Teacher studio: today's sessions, attendance and classroom tools.",
  },
  {
    title: 'Interactive learning and assessment',
    copy: "H5P checkpoints, branching scenarios and timed CBT papers grade themselves and write straight into the learner's record.",
    light: '/images/acadynex-h5p-light-1920x1200.jpg',
    dark: '/images/acadynex-h5p-dark-1920x1200.jpg',
    caption: 'Interactive courseware: attempts and scores land in the gradebook.',
  },
  {
    title: 'Institute operations',
    copy: 'Cohorts, faculty, collections and device state on one console, with the fee ledger as the source of access.',
    light: '/images/tour/acadynex-tour-admin-dashboard-1920x1200.jpg',
    dark: '/images/tour/acadynex-tour-admin-dashboard-dark-1920x1200.jpg',
    caption: 'Admin Hub: the operating record for the whole institute.',
  },
  {
    title: 'Academic integrity',
    copy: 'Every session is bound to one verified machine, so a shared login cannot stand in for a learner.',
    light: '/images/tour/acadynex-tour-device-locks-1920x1200.jpg',
    dark: '/images/tour/acadynex-tour-device-locks-dark-1920x1200.jpg',
    caption: 'Device locks: one verified machine per active session.',
  },
  {
    title: 'Learner and parent access',
    copy: 'Courses, live classes, dues and progress on any screen, with the same account in the browser and the native iOS and Android apps.',
    light: '/images/tour/acadynex-tour-student-hub-1920x1200.jpg',
    dark: '/images/tour/acadynex-tour-student-hub-dark-1920x1200.jpg',
    caption: 'Student hub: courses, classes and dues in one account.',
  },
];

/**
 * The white workflow chapter: one large product screen on the left and one
 * quiet vertical list on the right. The selected workflow opens in place and
 * swaps the screen — no tabs above the screenshot, no cards around options.
 */
export default function WorkflowSection() {
  const [active, setActive] = useState(0);
  const current = WORKFLOWS[active];

  return (
    <Section id="workflows" className="pb-[var(--section-y)]">
      <div className="grid items-end gap-8 lg:grid-cols-12 lg:gap-16">
        <SectionHeading
          className="lg:col-span-7"
          size="lg"
          title="Built around the work educators actually do."
        />
        <p className="text-base leading-relaxed text-ink-2 lg:col-span-5">
          Select a workflow to see how it runs inside the platform.
        </p>
      </div>

      <div className="mt-12 grid gap-10 lg:grid-cols-12 lg:gap-14">
        <div className="order-2 lg:order-1 lg:col-span-7">
          <div className="product-frame aspect-[16/10]">
            {WORKFLOWS.map((workflow, index) => (
              <img
                key={workflow.title}
                src={workflow.light}
                alt={`Acadynex ${workflow.title}`}
                loading="lazy"
                decoding="async"
                className={`absolute inset-0 h-full w-full object-cover object-top transition-[opacity,transform] duration-500 ease-soft ${
                  index === active ? 'opacity-100 scale-100' : 'opacity-0 scale-[1.015]'
                }`}
              />
            ))}
          </div>
          <p className="mt-3.5 text-sm leading-relaxed text-ink-3" aria-live="polite">
            {current.caption}
          </p>
        </div>

        <div className="order-1 lg:order-2 lg:col-span-5">
          <div className="border-t border-hair">
            {WORKFLOWS.map((workflow, index) => {
              const selected = index === active;
              const panelId = `workflow-panel-${index}`;
              return (
                <div key={workflow.title} className="border-b border-hair">
                  <button
                    type="button"
                    aria-expanded={selected}
                    aria-controls={panelId}
                    onFocus={() => setActive(index)}
                    onClick={() => setActive(index)}
                    className="relative flex w-full items-start justify-between gap-6 py-5 pl-5 pr-1 text-left"
                  >
                    <span
                      aria-hidden="true"
                      className={`absolute bottom-4 left-0 top-4 w-[2px] transition-colors duration-200 ${
                        selected ? 'bg-[var(--acc)]' : 'bg-transparent'
                      }`}
                    />
                    <span
                      className={`text-[19px] leading-snug transition-colors duration-200 ${
                        selected ? 'font-semibold text-ink' : 'font-medium text-ink-3'
                      }`}
                    >
                      {workflow.title}
                    </span>
                  </button>

                  <div id={panelId} className={`accordion-panel ${selected ? 'is-open' : ''}`}>
                    <div>
                      <p className="pb-5 pl-5 pr-6 text-sm leading-relaxed text-ink-2">
                        {workflow.copy}
                      </p>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </Section>
  );
}
