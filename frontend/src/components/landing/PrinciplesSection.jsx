import { useEffect, useRef, useState } from 'react';
import Section from './Section';
import SectionHeading from './SectionHeading';

const PRINCIPLES = [
  {
    title: 'Institution-owned infrastructure',
    copy: 'Self-hosted on your own server. Student records, recordings, assessments and ledgers stay on infrastructure you control.',
    symbol: (
      <svg viewBox="0 0 48 48" className="h-11 w-11" fill="none" aria-hidden="true">
        <path d="M8 20.5 24 9l16 11.5V40a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V20.5Z" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
        <path d="M18 41V28h12v13" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
        <circle cx="36.5" cy="12.5" r="3" fill="var(--acc)" />
      </svg>
    ),
  },
  {
    title: 'Learning that works across every screen',
    copy: 'Faculty and learners move between desktop, tablet and the native mobile apps on the same account. There is no client software to install.',
    symbol: (
      <svg viewBox="0 0 48 48" className="h-11 w-11" fill="none" aria-hidden="true">
        <rect x="5" y="9" width="26" height="18" rx="2" stroke="currentColor" strokeWidth="2" />
        <path d="M9 33h18M18 27v6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        <rect x="30" y="17" width="13" height="22" rx="2" stroke="currentColor" strokeWidth="2" />
        <circle cx="36.5" cy="34.5" r="1.4" fill="var(--acc)" />
      </svg>
    ),
  },
  {
    title: 'Operations that stay connected',
    copy: 'A cohort, a live room, an assessment and a fee ledger share one record, so nothing is reconciled between systems.',
    symbol: (
      <svg viewBox="0 0 48 48" className="h-11 w-11" fill="none" aria-hidden="true">
        <circle cx="13" cy="15" r="5" stroke="currentColor" strokeWidth="2" />
        <circle cx="35" cy="15" r="5" stroke="currentColor" strokeWidth="2" />
        <circle cx="24" cy="35" r="5" stroke="currentColor" strokeWidth="2" />
        <path d="M17.5 17.8 20 31.5M30.5 17.8 28 31.5M18 15h12" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        <circle cx="24" cy="35" r="1.6" fill="var(--acc)" />
      </svg>
    ),
  },
];

/** White breathing room: three substantial principles, no metadata or icon chips. */
export default function PrinciplesSection() {
  const cardsRef = useRef(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        setVisible(true);
        observer.disconnect();
      }
    }, { threshold: 0.15 });
    observer.observe(cardsRef.current);
    return () => observer.disconnect();
  }, []);

  return (
    <Section id="principles" className="pb-[var(--section-y)]">
      <div className="grid items-end gap-8 lg:grid-cols-12 lg:gap-16">
        <SectionHeading
          className="lg:col-span-7"
          size="lg"
          title="What Acadynex does differently."
        />
        <p className="text-base leading-relaxed text-ink-2 sm:text-lg lg:col-span-5">
          One connected platform. Infrastructure you control. Learning experiences people can
          rely on.
        </p>
      </div>

      <div ref={cardsRef} className={`mt-14 grid gap-6 lg:grid-cols-3 ${visible ? 'principles-in-view' : ''}`}>
        {PRINCIPLES.map((principle, index) => (
          <article
            key={principle.title}
            style={{ '--principle-delay': `${index * 140}ms` }}
      className="principle-card flex flex-col rounded-[22px] border border-hair bg-card p-8 shadow-[0_2px_4px_rgba(23,32,47,0.04),0_30px_60px_-40px_rgba(23,32,47,0.22)] sm:p-9"
          >
            <span className="text-ink">{principle.symbol}</span>
            <h3 className="mt-8 font-display text-[21px] font-semibold leading-snug tracking-[-0.01em] text-ink">
              {principle.title}
            </h3>
            <p className="mt-3 text-[15px] leading-relaxed text-ink-2">{principle.copy}</p>
          </article>
        ))}
      </div>
    </Section>
  );
}
