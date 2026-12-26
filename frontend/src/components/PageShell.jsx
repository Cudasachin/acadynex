import DashboardLayout from '../layouts/DashboardLayout';

/**
 * PageShell — lets a page render either as a full route (with the dashboard
 * shell) or embedded inside another page's tabs (no second shell).
 *
 * Hub pages (Finance, Assessments) render their children with
 * `embedded` so the shell mounts once, from the hub's own route.
 */
export default function PageShell({ embedded = false, children }) {
  if (embedded) return children;
  return <DashboardLayout>{children}</DashboardLayout>;
}
