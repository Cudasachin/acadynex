import TabHub from '../components/TabHub';
import TeacherAssignmentsPage from './TeacherAssignmentsPage';
import TeacherStudyMaterials from './TeacherStudyMaterials';
import TeacherH5PManagement from './TeacherH5PManagement';

/**
 * Teacher coursework: assignments, study materials and interactive (H5P)
 * content are the three things a teacher publishes to a batch. They shared a
 * sidebar row each; now they are three tabs of the same job.
 */
export default function TeacherCourseworkHub() {
  return (
    <TabHub
      eyebrow="COURSEWORK"
      title="Coursework"
      subtitle="What your batches receive: assignments, study materials and interactive content."
      defaultTab="assignments"
      tabs={[
        { id: 'assignments', label: 'Assignments', Component: TeacherAssignmentsPage },
        { id: 'materials', label: 'Study materials', Component: TeacherStudyMaterials },
        { id: 'h5p', label: 'Interactive (H5P)', Component: TeacherH5PManagement },
      ]}
    />
  );
}
