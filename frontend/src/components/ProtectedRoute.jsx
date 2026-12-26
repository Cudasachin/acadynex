import { Navigate, useLocation } from 'react-router-dom';
import { useAuthStore } from '../stores/authStore';
import AcadynexLoader from './AcadynexLoader';

export default function ProtectedRoute({ children, allowedRoles, requiredPermission }) {
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const user = useAuthStore((state) => state.user);
  const _hasHydrated = useAuthStore((state) => state._hasHydrated);
  const location = useLocation();
  
  if (!_hasHydrated) {
    // `min-h-screen` is 100vh, which on a phone is taller than the visible
    // viewport, so this screen scrolled; and a bare spinner with no live
    // region meant a screen reader said nothing at all while the session
    // resolved.
    return (
      <div className="flex min-h-dvh items-center justify-center bg-canvas">
        <AcadynexLoader size="lg" label="Checking your session…" />
      </div>
    );
  }

  if (!isAuthenticated) {
    // Mail links (fee reminders, receipts) point straight at a protected page.
    // Carry the intended destination through the login gate so a signed-out
    // recipient lands where the email promised, not on a generic dashboard.
    const target = location.pathname + location.search;
    const query = target && target !== '/' ? `?redirect=${encodeURIComponent(target)}` : '';
    return <Navigate to={`/login${query}`} replace />;
  }
  
  if (allowedRoles) {
    const userRole = user?.role ? user.role.toLowerCase() : '';
    // sub_admin inherits admin permissions
    const effectiveRole = userRole === 'sub_admin' ? 'admin' : userRole;
    const normalizedRoles = allowedRoles.map(r => r.toLowerCase());
    
    if (!normalizedRoles.includes(userRole) && !normalizedRoles.includes(effectiveRole)) {
      return <Navigate to="/dashboard" replace />;
    }
  }

  // Permission check for sub_admin. The backend fails closed for a null
  // permission payload; the UI must not advertise pages whose API calls will
  // be refused.
  if (requiredPermission && user?.role === 'sub_admin') {
    const perms = user?.permissions;
    if (!perms) return <Navigate to="/dashboard" replace />;

    // The backend and usePermissions() both treat { all: true } as the explicit
    // full-access grant; the route guard must agree with the sidebar and API.
    if (perms.all === true) return children;

    const val = perms[requiredPermission];
    // missing/false/null => no access
    if (val === null || val === undefined || val === false) {
      return <Navigate to="/dashboard" replace />;
    }
    // legacy boolean true => full access
    if (val === true) return children;
    // new object => allow if read=true (read-only still loads pages)
    if (typeof val === 'object') {
      // Announcements is an access/no-access toggle; treat either read or write as access
      if (requiredPermission === 'announcements') {
        if (val.read === true || val.write === true) return children;
        return <Navigate to="/dashboard" replace />;
      }
      if (val.read === true) return children;
      return <Navigate to="/dashboard" replace />;
    }
  }
  
  return children;
}
