import TabHub from '../components/TabHub';
import ProgressPathPage from './ProgressPathPage';
import PronunciationPage from './PronunciationPage';
import StudentCertificatesPage from './StudentCertificatesPage';
import GamificationPage from './GamificationPage';

/**
 * Student progress: learning path, pronunciation practice, certificates and
 * the gamification scoreboard are four views of "how am I doing" — one page
 * with tabs instead of four sidebar entries.
 */
export default function StudentProgressHub() {
  return (
    <TabHub
      eyebrow="PROGRESS"
      title="My progress"
      subtitle="Your learning path, pronunciation scores, certificates and points."
      defaultTab="path"
      tabs={[
        { id: 'path', label: 'Learning path', Component: ProgressPathPage },
        { id: 'pronunciation', label: 'Pronunciation', Component: PronunciationPage },
        { id: 'certificates', label: 'Certificates', Component: StudentCertificatesPage },
        { id: 'gamification', label: 'Points', Component: GamificationPage },
      ]}
    />
  );
}
