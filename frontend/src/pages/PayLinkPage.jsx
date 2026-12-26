import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import api from '../services/api';
import { LogoFull } from '../components/Logo';

/**
 * PayLinkPage — the public page behind a shareable payment link.
 *
 * It is deliberately outside the dashboard and needs no account: the person who
 * pays is usually a parent. The token is the only credential, and it exposes
 * nothing beyond the student's name, the cohort, the amount and the expiry.
 *
 * The money is booked by the same Razorpay webhook path as every other online
 * payment; this page only opens Checkout and, after success, asks the server to
 * confirm synchronously so the payer is not left waiting on a delivery.
 */

function loadCheckout() {
  if (window.Razorpay) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const existing = document.querySelector('script[data-razorpay-checkout]');
    if (existing) {
      existing.addEventListener('load', () => resolve());
      existing.addEventListener('error', () => reject(new Error('Could not load the payment gateway')));
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.async = true;
    script.setAttribute('data-razorpay-checkout', 'true');
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Could not load the payment gateway'));
    document.body.appendChild(script);
  });
}

const money = (value) => '₹' + Number(value || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export default function PayLinkPage() {
  const { token } = useParams();
  const [state, setState] = useState('loading');
  const [data, setData] = useState(null);
  const [paying, setPaying] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(() => api.get('/pay/' + token)
    .then((res) => {
      setData(res.data);
      setState(res.data.status === 'paid' ? 'paid' : res.data.status === 'active' ? 'ready' : res.data.status);
    })
    .catch((err) => {
      setError(err.response?.data?.error || 'This payment link could not be loaded.');
      setState('error');
    }), [token]);

  useEffect(() => { load(); }, [load]);

  const pay = async () => {
    setPaying(true);
    setError('');
    try {
      const orderRes = await api.post('/pay/' + token + '/order');
      const order = orderRes.data;
      await loadCheckout();

      const checkout = new window.Razorpay({
        key: order.key_id,
        order_id: order.order_id,
        amount: order.amount,
        currency: order.currency,
        name: order.institute_name,
        description: data.batch_name ? 'Fee payment · ' + data.batch_name : 'Fee payment',
        prefill: order.prefill,
        theme: { color: '#2B4162' },
        handler: async (response) => {
          try {
            await api.post('/pay/' + token + '/verify', response);
            setState('paid');
            setPaying(false);
          } catch (verifyErr) {
            const message = verifyErr.response?.data?.error
              || 'The payment was made. Confirmation is taking a moment — the office will see it automatically.';
            setError(message);
            setState('pending_confirmation');
            setPaying(false);
          }
        },
        modal: {
          ondismiss: () => setPaying(false),
        },
      });

      checkout.on('payment.failed', (response) => {
        setError(response?.error?.description || 'The payment did not go through. Nothing has been charged.');
        setPaying(false);
      });

      checkout.open();
    } catch (err) {
      setError(err.response?.data?.error || err.message || 'Could not start the payment.');
      setPaying(false);
    }
  };

  return (
    <div className="page-field min-h-dvh w-full px-4 py-10 sm:py-16">
      <div className="mx-auto w-full max-w-lg">
        <div className="mb-6 flex justify-center">
          <LogoFull className="h-8 w-auto" title={data?.institute_name || 'Acadynex'} />
        </div>

        <div className="surface p-6 sm:p-8">
          {state === 'loading' && (
            <div className="space-y-3">
              <div className="h-5 w-40 animate-pulse rounded bg-tile" />
              <div className="h-10 w-full animate-pulse rounded-inner bg-tile/70" />
              <div className="h-24 w-full animate-pulse rounded-inner bg-tile/70" />
            </div>
          )}

          {state === 'error' && (
            <div className="text-center">
              <h1 className="text-h5 font-semibold text-ink">Payment link unavailable</h1>
              <p className="mt-2 text-label-sm text-ink-3">{error}</p>
              <p className="mt-4 text-fine text-ink-4">
                Ask the institute for a new link. Payment links expire so that an old one can never be paid twice.
              </p>
            </div>
          )}

          {state === 'expired' && (
            <div className="text-center">
              <h1 className="text-h5 font-semibold text-ink">This link has expired</h1>
              <p className="mt-2 text-label-sm text-ink-3">
                Ask the institute to send a fresh payment link. No money has been charged.
              </p>
            </div>
          )}

          {state === 'cancelled' && (
            <div className="text-center">
              <h1 className="text-h5 font-semibold text-ink">This link was cancelled</h1>
              <p className="mt-2 text-label-sm text-ink-3">
                The institute withdrew this link. Ask the office if a payment is still due.
              </p>
            </div>
          )}

          {state === 'paid' && (
            <div className="text-center">
              <div className="mx-auto mb-3 grid h-12 w-12 place-items-center rounded-full bg-ok-tint text-ok-ink">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="h-6 w-6" aria-hidden="true">
                  <path strokeLinecap="round" strokeLinejoin="round" d="M4.5 12.75l6 6 9-13.5" />
                </svg>
              </div>
              <h1 className="text-h5 font-semibold text-ink">Payment complete</h1>
              <p className="mt-2 text-label-sm text-ink-3">
                {data?.student_name ? 'We have recorded the payment for ' + data.student_name + '.' : 'We have recorded the payment.'}
              </p>
              <p className="mt-4 text-fine text-ink-4">
                The receipt is available from the institute. You can close this page.
              </p>
            </div>
          )}

          {state === 'pending_confirmation' && (
            <div className="text-center">
              <h1 className="text-h5 font-semibold text-ink">Payment received</h1>
              <p className="mt-2 text-label-sm text-ink-3">{error}</p>
              <button
                type="button"
                onClick={load}
                className="mt-5 inline-flex h-10 items-center justify-center rounded-full bg-acc px-5 text-label-sm font-semibold text-on-acc transition-colors hover:bg-acc-ink"
              >
                Check again
              </button>
            </div>
          )}

          {state === 'ready' && data && (
            <>
              <p className="text-micro font-mono uppercase tracking-[0.12em] text-ink-4">Payment request</p>
              <h1 className="mt-1 text-h4 font-semibold text-ink">{data.institute_name}</h1>
              <p className="mt-1 text-label-sm text-ink-3">
                {data.batch_name ? data.batch_name + ' · ' : ''}{data.student_name}
              </p>

              <dl className="mt-5 space-y-2 rounded-inner bg-inset p-4">
                <div className="flex items-baseline justify-between gap-3">
                  <dt className="text-fine text-ink-3">Fee</dt>
                  <dd className="font-mono text-label-sm tabular-nums text-ink">{money(data.quote.base_amount)}</dd>
                </div>
                {Number(data.quote.convenience_fee) > 0 && (
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-fine text-ink-3">Platform charge ({data.quote.charge_rate_percent}%)</dt>
                    <dd className="font-mono text-label-sm tabular-nums text-ink">{money(data.quote.convenience_fee)}</dd>
                  </div>
                )}
                {Number(data.quote.gst_on_fee) > 0 && (
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-fine text-ink-3">GST on charge ({data.quote.gst_percent}%)</dt>
                    <dd className="font-mono text-label-sm tabular-nums text-ink">{money(data.quote.gst_on_fee)}</dd>
                  </div>
                )}
                <div className="flex items-baseline justify-between gap-3 border-t border-hair pt-2">
                  <dt className="text-label-sm font-semibold text-ink">Total payable</dt>
                  <dd className="font-mono text-body-lg font-semibold tabular-nums text-ink">{money(data.quote.total_payable)}</dd>
                </div>
              </dl>

              {data.note && (
                <p className="mt-3 text-fine text-ink-3">{data.note}</p>
              )}

              {error && (
                <p className="mt-3 rounded-ctrl bg-bad-tint px-3 py-2 text-fine text-bad-ink">{error}</p>
              )}

              <button
                type="button"
                onClick={pay}
                disabled={paying || !data.online_payment_available}
                className="mt-5 inline-flex h-11 w-full items-center justify-center rounded-full bg-acc px-5 text-body-sm font-semibold text-on-acc transition-colors hover:bg-acc-ink disabled:cursor-not-allowed disabled:opacity-60"
              >
                {paying ? 'Opening the payment window…' : 'Pay ' + money(data.quote.total_payable)}
              </button>

              {!data.online_payment_available && (
                <p className="mt-3 text-center text-fine text-ink-3">
                  Online payment is not enabled for this institute. Please pay at the office.
                </p>
              )}

              <p className="mt-4 text-center text-micro text-ink-4">
                Link expires {new Date(data.expires_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}
                {' · '}Secured by Razorpay
              </p>
            </>
          )}
        </div>

        <p className="mt-6 text-center text-micro text-ink-4">
          If you were not expecting this request, contact the institute before paying.
        </p>
      </div>
    </div>
  );
}
