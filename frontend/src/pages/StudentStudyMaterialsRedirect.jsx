import { useEffect, useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import Button from '../components/Button';
import EmptyState from '../components/EmptyState';
import { DocumentIcon } from '../components/Icon';
import api from '../services/api';
import { useAuthStore } from '../stores/authStore';

export default function StudentStudyMaterialsRedirect() {
  const navigate = useNavigate();
  const location = useLocation();
  const user = useAuthStore(s => s.user);
  const [notFound, setNotFound] = useState(false);

  useEffect(() => {
    if (!user?.id) return;
    api.get(`/batches/student/${user.id}/batches`)
      .then(res => {
        const batches = res.data.batches || [];
        if (batches.length > 0) {
          // Keep ?material=<id> so a chat deep link survives this redirect.
          navigate(`/dashboard/batches/${batches[0].id}/materials${location.search}`, { replace: true });
        } else {
          setNotFound(true);
        }
      })
      .catch(() => setNotFound(true));
  // The redirect resolves once per signed-in user.
  }, [user?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (notFound) {
    return (
      <DashboardLayout>
        <div className="max-w-7xl mx-auto space-y-6">
          <Card className="p-8">
            <EmptyState
              icon={DocumentIcon}
              title="No enrolled cohorts yet"
              helper="Study materials and lecture slides become accessible once you enroll in a course or cohort."
              action={<Button size="sm" onClick={() => navigate('/dashboard/courses')}>Browse Academic Catalog</Button>}
            />
          </Card>
        </div>
      </DashboardLayout>
    );
  }

  // Show a brief loading state while redirecting
  return (
    <DashboardLayout>
      <div className="max-w-7xl mx-auto flex items-center justify-center min-h-[40vh]">
        <p className="text-ink-3 text-xs font-mono uppercase tracking-wider animate-pulse">
          Routing to active cohort study materials…
        </p>
      </div>
    </DashboardLayout>
  );
}
