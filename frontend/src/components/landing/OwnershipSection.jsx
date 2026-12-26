import Button from '../Button';
import Section from './Section';

const POINTS = [
  { title: 'Self-hosted deployment', copy: 'Your server, your domain, your student data.' },
  { title: 'Fixed infrastructure cost', copy: 'No per-seat pricing as cohorts grow.' },
  { title: 'Single-device integrity', copy: 'One verified machine per active session.' },
  { title: 'One connected system', copy: 'Classroom, courseware and fee ledger on one record.' },
];

/**
 * The dark ownership callout: one broad statement inside a wide panel, with
 * a restrained lightened-navy ring in the background. No feature grid.
 */
export default function OwnershipSection() {
  return (
    <Section>
      <div className="relative overflow-hidden rounded-[28px] border border-stage-hair bg-[var(--stage-2)] px-7 py-12 sm:px-12 sm:py-16 lg:px-16">
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -right-28 -top-36 h-[420px] w-[420px] rounded-full border-[54px] border-[rgba(169,191,226,0.16)]"
        />
        <span
          aria-hidden="true"
          className="pointer-events-none absolute -bottom-40 -left-24 h-[360px] w-[360px] rounded-full border-[44px] border-[rgba(255,255,255,0.06)]"
        />

        <div className="relative grid gap-12 lg:grid-cols-12 lg:gap-16">
          <div className="lg:col-span-7">
            <h2 className="font-display text-[clamp(2rem,3.6vw,3.1rem)] font-semibold leading-[1.05] tracking-[-0.025em] text-stage-ink">
              Own the platform.
              <br />
              Keep the control.
            </h2>
            <p className="mt-6 max-w-xl text-base leading-relaxed text-stage-ink-2 sm:text-lg">
              Your infrastructure, your student data, and one system that runs the whole
              institute. No per-seat pricing, and no other vendor in the middle.
            </p>
            <a
              href="mailto:business@vita-m.com?subject=Acadynex%20Ownership%20Conversation"
              className="mt-8 inline-block"
            >
              <Button variant="stage-ghost" size="lg" className="btn-rect px-6 py-3 text-sm">
                Talk to the team
              </Button>
            </a>
          </div>

          <ul className="lg:col-span-5">
            {POINTS.map((point) => (
              <li key={point.title} className="border-t border-stage-hair py-4 last:border-b">
                <p className="text-[15px] font-semibold text-stage-ink">{point.title}</p>
                <p className="mt-1 text-sm leading-relaxed text-stage-ink-2">{point.copy}</p>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </Section>
  );
}
