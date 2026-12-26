import Button from '../Button';

/**
 * The opening scene: a deep navy promise with a real classroom photograph and
 * one large platform screen layered into it. No tabs, status chrome, proof
 * chips or floating cards — the photograph explains the outcome and the
 * screen shows how it happens.
 */
export default function HeroSection({ onBookDemo }) {

  return (
    <section className="stage-surface relative w-full overflow-hidden text-stage-ink">
      <div className="relative mx-auto w-full max-w-shell px-[var(--shell-pad)] pb-[clamp(4.5rem,8vw,7rem)] pt-[clamp(3.25rem,6vw,5.5rem)]">
        <div className="grid items-center gap-14 lg:grid-cols-12 lg:gap-12">
          <div className="lg:col-span-5">
            <h1 className="font-display text-[clamp(2.55rem,4.2vw,3.85rem)] font-semibold leading-[1.02] tracking-[-0.025em] text-stage-ink">
              One platform for every learning institute.
            </h1>

            <p className="mt-7 max-w-lg text-base leading-relaxed text-stage-ink-2 sm:text-lg">
              Bring your classes, courseware, assessments and fees together.
              Give your team less to manage and more time to teach.
            </p>

            <div className="mt-9 flex flex-wrap items-center gap-4">
              <Button
                variant="inverse"
                size="lg"
                onClick={onBookDemo}
                className="btn-shine btn-rect px-6 py-3 text-sm"
              >
                Book a demo
              </Button>
              <a href="#principles" className="inline-block">
                <Button variant="stage-ghost" size="lg" className="btn-rect px-6 py-3 text-sm">
                  Explore Acadynex
                </Button>
              </a>
            </div>

          </div>

          <div className="lg:col-span-7">
            <div className="relative mx-auto max-w-[680px] lg:max-w-none">
              <div className="overflow-hidden rounded-[22px] border border-stage-hair bg-[var(--stage-2)]">
                <img
                  src="/images/education/acadynex-education-live-session-portrait-900x1125.jpg"
                  alt="An educator leading a live class"
                  fetchPriority="high"
                  loading="eager"
                  decoding="async"
                  className="aspect-[4/3] w-full object-cover object-[50%_38%] sm:aspect-[6/5]"
                />
              </div>

              <div className="relative mx-auto mt-5 w-full sm:absolute sm:-bottom-10 sm:left-0 sm:mt-0 sm:w-[66%]">
                <div className="product-frame aspect-[16/10] border-white/15">
                  <img
                    src="/images/tour/acadynex-tour-teacher-studio-1920x1200.jpg"
                    alt="Acadynex teacher studio"
                    loading="eager"
                    decoding="async"
                    className="absolute inset-0 h-full w-full object-cover object-top"
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
