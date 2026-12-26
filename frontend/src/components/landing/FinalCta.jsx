import Button from '../Button';
import Section from './Section';

/**
 * The closing invitation: one deep navy field, one statement, navy architectural
 * rings, and two actions. No proof chips, no second hero.
 */
export default function FinalCta({ onBookDemo }) {
  return (
    <Section id="start" tone="stage" className="overflow-hidden">
      <span
        aria-hidden="true"
        className="pointer-events-none absolute -right-24 -top-40 h-[460px] w-[460px] rounded-full border-[60px] border-[rgba(169,191,226,0.16)]"
      />
      <span
        aria-hidden="true"
        className="pointer-events-none absolute -bottom-44 -left-28 h-[420px] w-[420px] rounded-full border-[52px] border-[rgba(255,255,255,0.06)]"
      />

      <div className="relative mx-auto max-w-3xl text-center">
        <h2 className="font-display text-[clamp(2.1rem,4vw,3.5rem)] font-semibold leading-[1.06] tracking-[-0.025em] text-stage-ink">
          Give your institute one system to grow on.
        </h2>
        <p className="mx-auto mt-6 max-w-xl text-base leading-relaxed text-stage-ink-2 sm:text-lg">
          Bring teaching, learning, assessments, and operations into one platform you control.
        </p>
        <div className="mt-9 flex flex-wrap items-center justify-center gap-4">
          <Button
            variant="inverse"
            size="lg"
            onClick={onBookDemo}
            className="btn-shine btn-rect px-6 py-3 text-sm"
          >
            Book a demo
          </Button>
          <a href="mailto:business@vita-m.com?subject=Acadynex%20Platform%20Inquiry" className="inline-block">
            <Button variant="stage-ghost" size="lg" className="btn-rect px-6 py-3 text-sm">
              Talk to the team
            </Button>
          </a>
          <a
            href="https://wa.me/918595623713?text=Hi%2C%20I%20want%20to%20discuss%20Acadynex%20for%20our%20institute."
            target="_blank"
            rel="noopener noreferrer"
            className="inline-block"
          >
            <Button variant="stage-ghost" size="lg" className="btn-rect px-6 py-3 text-sm">
              WhatsApp +91 8595623713
            </Button>
          </a>
        </div>
        <p className="mt-5 text-xs text-stage-ink-2">
          Help &amp; Support:{' '}
          <a href="mailto:business@vita-m.com" className="underline underline-offset-4 hover:text-stage-ink">business@vita-m.com</a>
          {' '}·{' '}
          <a href="tel:+918595623713" className="underline underline-offset-4 hover:text-stage-ink">+91 8595623713</a>
        </p>
      </div>
    </Section>
  );
}
