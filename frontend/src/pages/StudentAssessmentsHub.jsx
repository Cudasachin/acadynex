import TabHub from '../components/TabHub';
import StudentTestsPage from './StudentTestsPage';
import ExamSimulatorPage from './ExamSimulatorPage';
import ProctorDashboardPage from './ProctorDashboardPage';

/**
 * Student assessments: the test list, the practice simulator and the integrity
 * record of one's own attempts used to be three sidebar entries. They are one
 * page for a student ("what am I sitting, what can I practise, what was
 * flagged"), so they are one hub.
 */
export default function StudentAssessmentsHub() {
  return (
    <TabHub
      eyebrow="ASSESSMENTS"
      title="Tests"
      subtitle="Sit your papers, practise with the simulator, and review proctoring flags on your attempts."
      defaultTab="tests"
      tabs={[
        { id: 'tests', label: 'My tests', Component: StudentTestsPage },
        { id: 'simulator', label: 'Simulator', Component: ExamSimulatorPage },
        { id: 'proctor', label: 'Proctoring', Component: ProctorDashboardPage },
      ]}
    />
  );
}
