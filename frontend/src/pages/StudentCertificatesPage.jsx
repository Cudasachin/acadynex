import PageShell from '../components/PageShell';
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import Card from '../components/Card';
import Badge from '../components/Badge';
import Button from '../components/Button';
import EmptyState from '../components/EmptyState';
import Segmented from '../components/Segmented';
import { SkeletonListPage } from '../components/Skeleton';
import { TrophyIcon } from '../components/Icon';
import { useAuthStore } from '../stores/authStore';
import api from '../services/api';
import { printElement } from '../utils/print';

export default function StudentCertificatesPage({ embedded = false } = {}) {
  const navigate = useNavigate();
  const user = useAuthStore((s) => s.user);
  const assessmentsHref = ['admin', 'sub_admin', 'teacher'].includes(user?.role) ? '/dashboard/assessments' : '/dashboard/tests';
  const [state, setState] = useState({ loading: true, certificates: [], error: null });
  const [courseFilter, setCourseFilter] = useState('all');
  const [copiedCode, setCopiedCode] = useState(null);
  const [copyErrorCode, setCopyErrorCode] = useState(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let cancelled = false;
    api.get('/certificates/my')
      .then(({ data }) => {
        if (!cancelled) setState({ loading: false, certificates: data.certificates || [], error: null });
      })
      .catch((err) => {
        if (!cancelled) {
          setState({
            loading: false,
            certificates: [],
            error: err.response?.data?.error || 'Could not load your certificates',
          });
        }
      });
    return () => { cancelled = true; };
  }, [reloadKey]);

  // Both derivations sit above the loading return, so the hook order is stable
  // whether the page is still fetching, failed, or settled.
  const courses = useMemo(() => {
    const counts = new Map();
    for (const certificate of state.certificates) {
      const name = certificate.course_title || certificate.batch_name || 'General';
      counts.set(name, (counts.get(name) || 0) + 1);
    }
    return Array.from(counts, ([name, count]) => ({ value: name, label: name, count }));
  }, [state.certificates]);

  const visibleCertificates = useMemo(() => {
    if (courseFilter === 'all') return state.certificates;
    return state.certificates.filter(
      (certificate) => (certificate.course_title || certificate.batch_name || 'General') === courseFilter
    );
  }, [state.certificates, courseFilter]);

  const retry = () => {
    setCourseFilter('all');
    setState((current) => ({ ...current, loading: true, error: null }));
    setReloadKey((key) => key + 1);
  };

  const copyCode = async (code) => {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code);
      } else {
        // Insecure-context fallback so the code is still copyable on a plain
        // HTTP deployment. No dependency is added.
        const area = document.createElement('textarea');
        area.value = code;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        document.execCommand('copy');
        document.body.removeChild(area);
      }
      setCopiedCode(code);
      setCopyErrorCode(null);
      window.setTimeout(() => {
        setCopiedCode((current) => (current === code ? null : current));
      }, 2000);
    } catch {
      setCopiedCode(null);
      setCopyErrorCode(code);
      window.setTimeout(() => {
        setCopyErrorCode((current) => (current === code ? null : current));
      }, 2500);
    }
  };

  if (state.loading) {
    return (
      <PageShell embedded={embedded}>
        <SkeletonListPage rows={4} />
      </PageShell>
    );
  }

  return (
    <PageShell embedded={embedded}>
      <div className="max-w-4xl mx-auto space-y-6">
        <div className="flex flex-col sm:flex-row sm:items-end sm:justify-between gap-4 pb-4 border-b border-hair">
          <div>
            <h1 className="text-page-title font-bold tracking-tight text-ink font-display">My certificates</h1>
            <p className="text-body-sm text-ink-3 mt-1 max-w-2xl">
              Issued certificates can be verified by anyone using their code. Printing
              them produces a standalone document.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="secondary"
              size="md"
              onClick={() => navigate(assessmentsHref)}
              className="hover:-translate-y-0.5 hover:shadow-e-pill active:translate-y-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
            >
              My assessments
            </Button>
          </div>
        </div>

        {state.error && (
          <Card>
            <EmptyState
              title="Could not load your certificates"
              helper={state.error}
              action={
                <Button variant="secondary" size="md" onClick={retry}>
                  Try again
                </Button>
              }
            />
          </Card>
        )}

        {!state.error && state.certificates.length === 0 && (
          <Card>
            <EmptyState
              icon={TrophyIcon}
              title="No certificates yet"
              helper="Certificates are issued when your teacher publishes an assessment result. Take a paper, then come back — your credential and its verification code will appear here."
              action={
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button variant="primary" size="md" onClick={() => navigate(assessmentsHref)}>
                    Go to my assessments
                  </Button>
                  <Button variant="secondary" size="md" onClick={() => navigate('/dashboard/report-cards')}>
                    View report cards
                  </Button>
                </div>
              }
            />
          </Card>
        )}

        {!state.error && state.certificates.length > 0 && (
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="max-w-full overflow-x-auto pb-0.5">
              <Segmented
                ariaLabel="Filter certificates by course"
                size="sm"
                value={courseFilter}
                onChange={setCourseFilter}
                options={[
                  { value: 'all', label: 'All courses', count: state.certificates.length },
                  ...courses,
                ]}
              />
            </div>
            <p className="text-xs text-ink-3 font-mono tabular-nums" role="status" aria-live="polite">
              {visibleCertificates.length} of {state.certificates.length} shown
            </p>
          </div>
        )}

        <p className="sr-only" role="status" aria-live="polite">
          {copiedCode
            ? `Verification code ${copiedCode} copied to clipboard`
            : copyErrorCode
              ? 'Could not copy the verification code'
              : ''}
        </p>

        {!state.error && state.certificates.length > 0 && visibleCertificates.length === 0 && (
          <Card>
            <EmptyState
              icon={TrophyIcon}
              title="No certificates in this course"
              helper="Your credentials are filed under other courses. Switch back to All courses to see them."
              action={
                <Button variant="secondary" size="md" onClick={() => setCourseFilter('all')}>
                  Show all courses
                </Button>
              }
            />
          </Card>
        )}

        <div className="space-y-3.5">
          {visibleCertificates.map((certificate) => {
            const verifyHref = `/verify/${certificate.code}`;
            const copyState = copiedCode === certificate.code
              ? 'copied'
              : copyErrorCode === certificate.code
                ? 'failed'
                : 'idle';
            return (
              <section
                key={certificate.code}
                className="group relative rounded-card border border-hair bg-card shadow-e-card p-4 sm:p-5 transition-all duration-200 ease-soft hover:-translate-y-0.5 hover:shadow-e-pill focus-within:-translate-y-0.5 focus-within:shadow-e-pill active:translate-y-0"
              >
                <a
                  href={verifyHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`Open the public verification page for certificate ${certificate.code}: ${certificate.title}`}
                  className="absolute inset-0 rounded-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
                />
                <div id={`cert-${certificate.code}`} className="space-y-3">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0">
                      <h2 className="text-base font-bold text-ink break-words transition-colors group-hover:text-acc-ink">{certificate.title}</h2>
                      <p className="text-xs text-ink-3 mt-1 break-words">
                        {certificate.institute_name || 'Acadynex'} · {certificate.batch_name || 'Batch'}
                      </p>
                    </div>
                    <Badge variant={certificate.status === 'valid' ? 'ok' : 'bad'}>
                      {certificate.status === 'valid' ? 'Valid' : 'Revoked'}
                    </Badge>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                    <div className="min-w-0">
                      <p className="text-ink-4 uppercase tracking-wider font-bold text-micro">Awarded to</p>
                      <p className="text-ink font-semibold mt-0.5 break-words">{certificate.recipient_name}</p>
                    </div>
                    <div className="min-w-0">
                      <p className="text-ink-4 uppercase tracking-wider font-bold text-micro">Score</p>
                      <p className="text-ink font-semibold mt-0.5">
                        {certificate.score !== null ? `${certificate.score}/${certificate.max_score} (${certificate.percentage}%)` : '—'}
                      </p>
                    </div>
                    <div className="min-w-0">
                      <p className="text-ink-4 uppercase tracking-wider font-bold text-micro">Code</p>
                      <p className="font-mono text-ink font-semibold mt-0.5 break-all">{certificate.code}</p>
                      <p className="text-micro text-ink-4 mt-0.5 break-all">
                        {typeof window !== 'undefined' ? `${window.location.origin}/verify/${certificate.code}` : `/verify/${certificate.code}`}
                      </p>
                    </div>
                  </div>
                </div>
                <div className="relative z-card-inner flex flex-col gap-2 mt-4 sm:flex-row sm:flex-wrap">
                  <Button
                    size="md"
                    variant="secondary"
                    onClick={() => printElement(`cert-${certificate.code}`, { title: certificate.title })}
                    className="hover:-translate-y-0.5 hover:shadow-e-pill active:translate-y-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
                  >
                    Print / Save PDF
                  </Button>
                  <Button
                    size="md"
                    variant="secondary"
                    onClick={() => copyCode(certificate.code)}
                    aria-label={`Copy verification code ${certificate.code}`}
                    className="hover:-translate-y-0.5 hover:shadow-e-pill active:translate-y-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40"
                  >
                    {copyState === 'copied' ? 'Code copied' : copyState === 'failed' ? 'Copy failed' : 'Copy code'}
                  </Button>
                  <a
                    href={verifyHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    aria-label={`Open public verification for ${certificate.code} in a new tab`}
                    className="inline-flex min-h-10 items-center justify-center rounded-full border border-hairS bg-card px-4 text-sm font-semibold text-ink-2 transition-all duration-200 ease-soft hover:-translate-y-0.5 hover:bg-inset hover:text-ink hover:shadow-e-pill focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-acc/40 active:translate-y-0 active:scale-[0.98]"
                  >
                    Public verification ↗
                  </a>
                </div>
              </section>
            );
          })}
        </div>
      </div>
    </PageShell>
  );
}
