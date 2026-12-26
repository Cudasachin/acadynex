import { Link } from 'react-router-dom';
import Section from './Section';
import SectionHeading from './SectionHeading';

const FACTS = [
  {
    title: 'Works across web, tablet, and mobile',
    desc: 'The same account in the browser and in the native iOS and Android apps.',
  },
  {
    title: 'Adapts to real bandwidth conditions',
    desc: 'Video steps down on congested networks without dropping the voice channel.',
  },
  {
    title: 'Keeps the learner account secure across devices',
    desc: 'Role, cohort and device policy resolved from one identity record.',
  },
];

/**
 * Adoption — a grounded device ecosystem rather than screenshots floating in
 * a text column. Every screen follows the active theme; support for web, iOS
 * and Android is stated in the copy, not stamped on a badge.
 */
export default function CrossPlatformSection() {

  return (
    <Section id="benefits">
      <div className="grid items-center gap-10 lg:grid-cols-12 lg:gap-16">
        <figure className="lg:col-span-7">
          <div className="overflow-hidden rounded-2xl">
            <img
              src="/images/education/acadynex-education-students-collaborating-1600x1067.jpg"
              alt="Students studying together on campus"
              loading="lazy"
              decoding="async"
              className="aspect-[3/2] w-full object-cover"
            />
          </div>
          <figcaption className="mt-3 text-sm text-ink-3">
            Between sessions and in class, one account follows the learner.
          </figcaption>
        </figure>

        <div className="lg:col-span-5">
          <SectionHeading
            size="lg"
            title="The whole institute, on every screen"
            lede="Faculty and students sign in from a desktop browser, a tablet in class, or the iOS and Android apps. One account, one record, and no client software to install."
          />

          <ul className="mt-8 border-t border-hair">
            {FACTS.map((fact) => (
              <li key={fact.title} className="border-b border-hair py-4">
                <p className="text-[15px] font-semibold text-ink">{fact.title}</p>
                <p className="mt-1.5 text-sm leading-relaxed text-ink-3">{fact.desc}</p>
              </li>
            ))}
          </ul>

          <Link
            to="/login"
            className="group mt-7 inline-flex items-center gap-2 text-sm font-semibold text-ink transition-colors hover:text-acc"
          >
            Open the platform
            <span aria-hidden="true" className="transition-transform duration-200 group-hover:translate-x-0.5">→</span>
          </Link>
        </div>
      </div>

      <div className="mt-16 flex flex-col gap-8 sm:flex-row sm:items-end sm:justify-center sm:gap-6 lg:mt-20 lg:gap-10">
        <div className="w-full sm:w-[58%]">
          <div className="product-frame aspect-[16/10]">
            <img
              src="/images/tour/acadynex-tour-student-hub-1920x1200.jpg"
              alt="Acadynex student hub on a desktop browser"
              loading="lazy"
              decoding="async"
              className="absolute inset-0 h-full w-full object-cover object-top"
            />
          </div>
        </div>

        <div className="flex w-full items-end gap-6 sm:w-[38%] lg:w-[36%]">
          <div className="device-tablet w-[62%] rounded-[20px] border border-hair bg-card p-1.5 shadow-[0_18px_44px_-28px_rgba(23,32,47,0.30)]">
            <div className="aspect-[834/950] overflow-hidden rounded-[14px] bg-inset">
              <img
                src="/images/devices/acadynex-tablet-courses-portrait-light-700x797.jpg"
                alt="Acadynex course roadmap on a tablet"
                loading="lazy"
                decoding="async"
                className="h-full w-full object-cover object-top"
              />
            </div>
          </div>

          <div className="device-phone w-[32%] rounded-[22px] border border-hair bg-card p-1 shadow-[0_18px_44px_-28px_rgba(23,32,47,0.30)]">
            <div className="aspect-[390/844] overflow-hidden rounded-[17px] bg-inset">
              <img
                src="/images/devices/acadynex-mobile-assessments-light-480x1039.jpg"
                alt="Acadynex assessments on a phone"
                loading="lazy"
                decoding="async"
                className="h-full w-full object-cover object-top"
              />
            </div>
          </div>
        </div>
      </div>

      <p className="mt-6 text-sm leading-relaxed text-ink-3">
        Desktop workspace, tablet learning view and a phone assessment task: the same account,
        signed in three places.
      </p>
    </Section>
  );
}
