import { useEffect, useState } from 'react';
import { useParams, Link } from 'react-router-dom';
import api from '../services/api';
import { printElement } from '../utils/print';

function formatDate(value) {
  if (!value) return '';
  return new Date(value).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
}

/**
 * Public certificate verification. No login, no student email/phone, no
 * enrollment data — only what is printed on the certificate.
 */
export default function CertificateVerifyPage() {
  const { code } = useParams();
  const [state, setState] = useState({ loading: true, valid: false, certificate: null, error: null });

  useEffect(() => {
    let cancelled = false;
    api.get(`/certificates/verify/${encodeURIComponent(code)}`)
      .then(({ data }) => {
        if (!cancelled) setState({ loading: false, valid: data.valid, certificate: data.certificate, error: null });
      })
      .catch((err) => {
        if (!cancelled) {
          setState({
            loading: false,
            valid: false,
            certificate: null,
            error: err.response?.status === 404 ? 'No certificate matches this code.' : 'The verification service is unavailable.',
          });
        }
      });
    return () => { cancelled = true; };
  }, [code]);

  return (
    <div className="min-h-dvh bg-canvas text-ink flex flex-col">
      <header className="border-b border-hair bg-card">
        <div className="max-w-3xl mx-auto px-5 py-4 flex items-center justify-between gap-3">
          <Link to="/" className="text-sm font-black tracking-tight text-ink">ACADYNEX</Link>
          <Link to="/login" className="text-xs font-semibold text-acc hover:text-acc-ink">Sign in</Link>
        </div>
      </header>

      <main className="flex-1 w-full max-w-3xl mx-auto p-5 sm:p-8">
        <p className="text-fine uppercase tracking-[0.12em] text-ink-4 font-mono mb-3">Certificate verification</p>
        <h1 className="text-h3 font-bold tracking-tight text-ink mb-4">Verify a credential</h1>
        <p className="text-sm text-ink-3 mb-6 max-w-xl">
          This page confirms that a certificate was issued by the institute named
          below. The code is the only lookup key; no personal contact data is
          published here.
        </p>

        {state.loading && (
          <div className="rounded-card border border-hair bg-card p-6 text-sm text-ink-3">Checking the record…</div>
        )}

        {!state.loading && state.error && (
          <div className="rounded-card border border-bad-hair bg-bad-tint p-6">
            <p className="text-sm font-semibold text-bad-ink">{state.error}</p>
            <p className="text-xs text-ink-3 mt-2">Check the code on the certificate, including the hyphens, and try again.</p>
          </div>
        )}

        {!state.loading && state.certificate && (
          <>
            <div
              id="verified-certificate"
              className="rounded-card border-2 border-acc/30 bg-card p-6 sm:p-10 shadow-e-card"
            >
              <div className="flex items-start justify-between gap-4 border-b border-hair pb-5 mb-6">
                <div>
                  <p className="text-fine uppercase tracking-[0.18em] text-acc-ink font-mono">Certificate</p>
                  <h2 className="text-h4 font-bold text-ink mt-1">{state.certificate.title}</h2>
                  <p className="text-xs text-ink-3 mt-1">{state.certificate.institute_name || 'Acadynex'}</p>
                </div>
                <span
                  className={`text-micro font-bold uppercase tracking-wider px-2.5 py-1 rounded-full ${
                    state.valid ? 'bg-ok-tint text-ok-ink' : 'bg-bad-tint text-bad-ink'
                  }`}
                >
                  {state.valid ? 'Valid' : 'Revoked'}
                </span>
              </div>

              <p className="text-xs uppercase tracking-wider text-ink-4 font-bold">Awarded to</p>
              <p className="text-h2 font-black text-ink mt-1 mb-5 break-words">{state.certificate.recipient_name}</p>

              {/* Two columns of label/value at 375px is a mono verification
                  code and a long batch name fighting for 170px each. */}
              <dl className="grid grid-cols-1 gap-4 text-fine sm:grid-cols-2">
                <div className="min-w-0">
                  <dt className="text-ink-4 uppercase tracking-wider font-bold">Batch</dt>
                  <dd className="mt-0.5 min-w-0 truncate text-ink font-semibold">{state.certificate.batch_name || '—'}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-ink-4 uppercase tracking-wider font-bold">Issued</dt>
                  <dd className="mt-0.5 min-w-0 truncate text-ink font-semibold">{formatDate(state.certificate.issued_at)}</dd>
                </div>
                <div>
                  <dt className="text-ink-4 uppercase tracking-wider font-bold">Score</dt>
                  <dd className="text-ink font-semibold mt-0.5">
                    {state.certificate.score !== null
                      ? `${state.certificate.score} / ${state.certificate.max_score} (${state.certificate.percentage}%)`
                      : '—'}
                  </dd>
                </div>
                <div>
                  <dt className="text-ink-4 uppercase tracking-wider font-bold">Verification code</dt>
                  <dd className="font-mono text-ink font-semibold mt-0.5">{state.certificate.code}</dd>
                </div>
              </dl>

              <p className="mt-5 text-micro font-mono text-ink-4 break-all">
                Verify at {typeof window !== 'undefined' ? `${window.location.origin}/verify/${state.certificate.code}` : `/verify/${state.certificate.code}`}
              </p>

              {state.certificate.status === 'revoked' && (
                <p className="mt-5 text-xs text-bad font-semibold">
                  This certificate was revoked{state.certificate.revoked_at ? ` on ${formatDate(state.certificate.revoked_at)}` : ''}.
                </p>
              )}
            </div>

            <div className="flex justify-end gap-2 mt-4">
              <button
                type="button"
                onClick={() => printElement('verified-certificate', { title: 'Verified certificate' })}
                className="px-4 py-2 rounded-ctrl bg-primary text-on-acc text-xs font-semibold hover:opacity-90"
              >
                Print / Save PDF
              </button>
            </div>
          </>
        )}
      </main>
    </div>
  );
}
