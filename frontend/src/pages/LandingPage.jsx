import { lazy, Suspense, useEffect, useState } from 'react';
import Navbar from '../components/Navbar';
import HeroSection from '../components/landing/HeroSection';
import PrinciplesSection from '../components/landing/PrinciplesSection';
import ProductExperienceSection from '../components/landing/ProductExperienceSection';
import WorkflowSection from '../components/landing/WorkflowSection';
import OwnershipSection from '../components/landing/OwnershipSection';
import OutcomesSection from '../components/landing/OutcomesSection';
import CrossPlatformSection from '../components/landing/CrossPlatformSection';
import ProgramsSection from '../components/landing/ProgramsSection';
import FaqSection from '../components/landing/FaqSection';
import FinalCta from '../components/landing/FinalCta';
import SiteFooter from '../components/landing/SiteFooter';
import { captureAttribution } from '../utils/attribution';

const DemoRequestModal = lazy(() => import('../components/DemoRequestModal'));
const LeadChatWidget = lazy(() =>
  import('../components/LeadChatWidget').then((module) => ({ default: module.LeadChatWidget }))
);

/* ============================================================================
   THE LANDING PAGE

   An editorial sequence of distinct visual chapters:

     Dark   · the institutional promise (hero)
     White  · three principles, with breathing room
     Dark   · the product film frame
     White  · the five workflows educators actually run
     Dark   · ownership and control
     White  · proof, the institutions served, adoption, programmes, FAQ
     Dark   · the closing invitation and the institutional footer

   Every change of surface is a chapter change, not a decorative stripe. The
   page shares one type register and one spacing rhythm; each chapter has its
   own composition.
   ========================================================================== */

export default function LandingPage() {
  const [showDemoModal, setShowDemoModal] = useState(false);

  useEffect(() => {
    const open = () => setShowDemoModal(true);
    window.addEventListener('openDemoModal', open);
    return () => window.removeEventListener('openDemoModal', open);
  }, []);

  useEffect(() => {
    captureAttribution();
    const prefetch = window.setTimeout(() => {
      import('../components/DemoRequestModal').catch(() => {});
    }, 2000);
    return () => window.clearTimeout(prefetch);
  }, []);

  const onBookDemo = () => setShowDemoModal(true);

  return (
    <div className="landing-stage relative min-h-dvh w-full text-ink">
      <Navbar surface="solid" demoCta showThemeToggle={false} forceLight />

      <main className="w-full">
        <HeroSection onBookDemo={onBookDemo} />
        <PrinciplesSection />
        <ProductExperienceSection />
        <WorkflowSection />
        <OwnershipSection />
        <OutcomesSection />
        <CrossPlatformSection />
        <ProgramsSection onBookDemo={onBookDemo} />
        <FaqSection />
        <FinalCta onBookDemo={onBookDemo} />
      </main>

      <SiteFooter />

      <Suspense fallback={null}>
        {showDemoModal && <DemoRequestModal onClose={() => setShowDemoModal(false)} />}
        <LeadChatWidget endpoint="/crm/chat/public" />
      </Suspense>
    </div>
  );
}
