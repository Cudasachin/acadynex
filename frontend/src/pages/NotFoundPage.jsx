import { useLocation, useNavigate } from 'react-router-dom';
import DashboardLayout from '../layouts/DashboardLayout';
import Card from '../components/Card';
import Button from '../components/Button';
import EmptyState from '../components/EmptyState';
import { SearchIcon } from '../components/Icon';

/**
 * In-app 404 (§C48 empty state).
 *
 * Until now the catch-all route redirected `*` to `/`, so any stale or mistyped
 * link silently dumped a *signed-in* user onto the public marketing site and
 * cost them their whole session context. Unauthenticated visitors still land on
 * the marketing page — that redirect lives in App.jsx, because it needs the
 * auth state, not this component.
 */
export default function NotFoundPage() {
  const navigate = useNavigate();
  const { pathname } = useLocation();

  return (
    <DashboardLayout>
      <div className="max-w-2xl mx-auto">
        <Card className="p-2">
          <EmptyState
            icon={SearchIcon}
            title="Page not found"
            helper={`Nothing lives at “${pathname}”. The link may be outdated or the address mistyped.`}
            action={
              <>
                <Button size="sm" onClick={() => navigate('/dashboard')}>Go to Dashboard</Button>
                <Button size="sm" variant="secondary" onClick={() => navigate(-1)}>← Back</Button>
              </>
            }
          />
        </Card>
      </div>
    </DashboardLayout>
  );
}
