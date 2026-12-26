import Section from './Section';

/**
 * The product film frame: a dark chapter carrying one large screen with no
 * competing controls. The screen is the scene; the heading is the only copy.
 */
export default function ProductExperienceSection({ videoSrc }) {

  return (
    <Section tone="stage">
      <div className="mx-auto max-w-3xl text-center">
        <h2 className="font-display text-[clamp(2rem,3.8vw,3.2rem)] font-semibold leading-[1.05] tracking-[-0.025em] text-stage-ink">
          See the institute in motion.
        </h2>
        <p className="mx-auto mt-5 max-w-xl text-base leading-relaxed text-stage-ink-2 sm:text-lg">
          A live classroom, its courseware and its ledger. One week, one record.
        </p>
      </div>

      <figure className="mt-12">
        <div className="product-frame mx-auto aspect-[16/10] w-full max-w-[1180px] border-white/15 shadow-[0_2px_6px_rgba(0,0,0,0.25),0_50px_110px_-50px_rgba(0,0,0,0.7)]">
          {videoSrc ? (
            <video
              controls
              playsInline
              preload="none"
              poster="/images/tour/acadynex-tour-admin-dashboard-1920x1200.jpg"
              src={videoSrc}
              aria-label="Acadynex product walkthrough"
              className="absolute inset-0 h-full w-full object-contain"
            />
          ) : (
            <img
              src="/images/tour/acadynex-tour-admin-dashboard-1920x1200.jpg"
              alt="Acadynex admin operations hub"
              loading="lazy"
              decoding="async"
              className="absolute inset-0 h-full w-full object-cover object-top"
            />
          )}
        </div>
        <figcaption className="mt-4 text-center text-sm text-stage-ink-3">
          {videoSrc ? 'A closer look at the everyday work inside Acadynex.' : 'Admin Hub: cohorts, collections and device state in one console.'}
        </figcaption>
      </figure>
    </Section>
  );
}
