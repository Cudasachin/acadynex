import Section from './Section';
import SectionHeading from './SectionHeading';
import Reveal from './Reveal';
import FaqAccordion from './FaqAccordion';

const FAQS = [
  {
    q: 'Can we self-host and keep every student record on our own server?',
    a: 'Yes. The stack runs on your VPS with PostgreSQL, object storage and your own domain. Student records, recordings, invoices and analytics never leave infrastructure you control.',
  },
  {
    q: 'What happens to our existing student and fee records?',
    a: 'The importers accept CSV and XLSX for students, batches and opening balances. Historical receipts remain downloadable, and the ledger reconciles against the imported opening state.',
  },
  {
    q: 'How do live classes work without per-minute fees?',
    a: 'Acadynex runs its own WebRTC SFU and recorder inside your deployment. A room supports up to 150 participants, so cost is fixed infrastructure rather than a per-seat or per-minute bill.',
  },
  {
    q: 'Do students and faculty need to install anything?',
    a: 'No. The classroom, CBT runner, courseware and ledger run in the browser on desktop, tablet and phone. Native Android and iOS apps connect to the same API when a home-screen app is preferred.',
  },
  {
    q: 'How does fee enforcement actually work?',
    a: 'The fee ledger is the access source of truth. Grace periods are configurable, receipts and GST invoices are generated automatically, and overdue accounts hit a classroom gate rather than a manual follow-up list.',
  },
  {
    q: 'Can we use our own domain, logo and colours?',
    a: 'Yes. Custom domains, branded email, your logo and an accent palette are configured per institute, and a verification flow proves domain ownership before it goes live.',
  },
];

/** Calm, dense answers: a short heading on the left, plain rows on the right. */
export default function FaqSection() {
  return (
    <Section id="faq" className="pb-[var(--section-y)]">
      <div className="grid gap-10 lg:grid-cols-12 lg:gap-16">
        <div className="lg:col-span-4">
          <SectionHeading
            size="md"
            title="Questions institutes ask before switching"
          />
          <div className="mt-6 flex flex-col gap-2">
            <a
              href="mailto:business@vita-m.com?subject=Acadynex%20Migration%20Question"
              className="group inline-flex items-center gap-2 text-sm font-semibold text-ink transition-colors hover:text-acc"
            >
              Talk to the team
              <span aria-hidden="true" className="transition-transform duration-200 group-hover:translate-x-0.5">→</span>
            </a>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-3">
              <a href="mailto:business@vita-m.com" className="hover:text-ink transition-colors">business@vita-m.com</a>
              <span>·</span>
              <a href="tel:+918595623713" className="hover:text-ink transition-colors">+91 8595623713</a>
              <span>·</span>
              <a href="https://wa.me/918595623713?text=Hi%2C%20I%20have%20a%20question%20about%20Acadynex." target="_blank" rel="noopener noreferrer" className="text-ok font-medium hover:underline">WhatsApp</a>
            </div>
          </div>
        </div>
        <div className="lg:col-span-8">
          <Reveal>
            <FaqAccordion items={FAQS} />
          </Reveal>
        </div>
      </div>
    </Section>
  );
}
