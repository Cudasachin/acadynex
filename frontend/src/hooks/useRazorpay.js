import { useCallback, useEffect, useRef, useState } from 'react';
import toast from 'react-hot-toast';

// ─── Single Razorpay checkout hook ───────────────────────────────────────────
// Three call sites used to own their own copy of this flow (CoursesPage,
// StudentPaymentsPage, FeeInstallmentSchedule) and all three had drifted:
//   · the schedule themed the sheet emerald (#10B981), the others cobalt;
//   · StudentPaymentsPage had no `payment.failed` handler at all, so a declined
//     card left the Pay button spinning forever;
//   · only two of the three wired `modal.ondismiss`;
//   · each re-attached its own onload/onerror to the same <script> tag, so when
//     two payment surfaces mounted together only the last one could see a
//     load failure.
// One implementation now; the pages pass their own order/verify endpoints in.

const CHECKOUT_SRC = 'https://checkout.razorpay.com/v1/checkout.js';
const SCRIPT_ID = 'razorpay-script';

// Module scope, not component state — this is the whole trick behind "inject the
// script exactly once". Every mount shares one settled promise.
let sdkPromise = null;

function loadCheckoutSdk() {
  if (typeof window !== 'undefined' && window.Razorpay) return Promise.resolve(true);
  if (typeof document === 'undefined') return Promise.resolve(false);

  if (!sdkPromise) {
    sdkPromise = new Promise((resolve) => {
      const existing = document.getElementById(SCRIPT_ID);
      const script = existing || document.createElement('script');
      if (!existing) {
        script.id = SCRIPT_ID;
        script.src = CHECKOUT_SRC;
        document.body.appendChild(script);
      }
      script.addEventListener('load', () => resolve(true));
      script.addEventListener('error', () => {
        // Drop the cached result and the dead tag so the next click can retry.
        sdkPromise = null;
        script.remove();
        resolve(false);
      });
    });
  }
  return sdkPromise;
}

// §3.3 accent lives in a CSS var so it can track dark mode. Razorpay needs a
// literal colour, so resolve the token at click time instead of hard-coding a
// hex that silently rots the next time the token moves.
function themeColor() {
  const raw = getComputedStyle(document.documentElement).getPropertyValue('--acc').trim();
  return raw || '#2B4162';
}

/**
 * @returns {{ pay: (cfg: object) => Promise<boolean>, paying: boolean }}
 *
 * `pay` resolves `true` only once the payment has been verified server-side.
 * Every other terminal outcome — declined, dismissed, order/verify error, SDK
 * unavailable — resolves `false`. Await it to clear per-row spinner state.
 *
 * cfg:
 *   createOrder  async () => { key_id, order_id, amount, currency?, description? }
 *   verify       async (response) => any   — server-side signature check
 *   onVerified   (result, response) => void — success side effects (refresh, close)
 *   prefill      { name, email, contact }
 *   merchant     checkout header name (default 'Acadynex')
 *   description  fallback when the order response omits one
 *   messages     { verifying, success, failed, unavailable, error }
 *                `success` may be a string or (result) => string
 */
export function useRazorpay() {
  const [paying, setPaying] = useState(false);
  const live = useRef(true);
  useEffect(() => () => { live.current = false; }, []);

  const pay = useCallback(async (cfg) => {
    const {
      createOrder,
      verify,
      onVerified,
      prefill,
      merchant = 'Acadynex',
      description,
      messages = {},
    } = cfg;

    let resolveDone;
    const done = new Promise((r) => { resolveDone = r; });
    let settled = false;
    // Razorpay can fire `ondismiss` *after* a successful payment closes the
    // modal, so the first terminal outcome wins and later ones are ignored —
    // otherwise a paid student sees "Payment successful!" then "cancelled".
    const settle = (value) => {
      if (settled) return value;
      settled = true;
      if (live.current) setPaying(false);
      resolveDone(value);
      return value;
    };

    setPaying(true);

    const text = (m, fallback) =>
      (typeof m === 'function' ? m() : m) ?? fallback;

    let verifyingId;
    const fail = (message) => {
      if (verifyingId) {
        toast.error(message, { id: verifyingId });
        verifyingId = undefined;
      } else {
        toast.error(message);
      }
      return settle(false);
    };

    try {
      if (!(await loadCheckoutSdk())) {
        return fail(text(messages.unavailable, 'Payment gateway failed to load. Check your connection and retry.'));
      }

      let order;
      try {
        order = await createOrder();
        if (!order?.order_id || !order?.key_id) throw new Error('Incomplete order');
      } catch (err) {
        return fail(err?.response?.data?.error
          || text(messages.error, 'Could not start the payment. Please try again.'));
      }

      const runVerify = async (response) => {
        verifyingId = toast.loading(text(messages.verifying, 'Verifying transaction…'));
        try {
          const result = await verify(response);
          const success = typeof messages.success === 'function'
            ? messages.success(result)
            : messages.success;
          if (success === null) {
            toast.dismiss(verifyingId);
          } else {
            toast.success(success || 'Payment successful!', { id: verifyingId });
          }
          verifyingId = undefined;
          onVerified?.(result, response);
          settle(true);
        } catch (err) {
          fail(err?.response?.data?.error
            || text(messages.error, 'Payment could not be verified. If money left your account, contact us.'));
        }
      };

      const razorpay = new window.Razorpay({
        key: order.key_id,
        amount: order.amount,
        currency: order.currency || 'INR',
        order_id: order.order_id,
        name: merchant,
        description: order.description || description,
        prefill: {
          name: prefill?.name || '',
          email: prefill?.email || '',
          contact: prefill?.contact || '',
        },
        theme: { color: themeColor() },
        handler: runVerify,
        modal: {
          ondismiss: () => fail(
            text(messages.failed, 'Payment was cancelled before it completed.'),
          ),
        },
      });

      razorpay.on('payment.failed', (resp) => fail(
        resp?.error?.description
        || text(messages.failed, 'Payment was declined. No money was deducted.'),
      ));

      razorpay.open();
      return done;
    } catch (err) {
      return fail(err?.response?.data?.error || text(messages.error, 'Payment could not be started.'));
    }
  }, []);

  return { pay, paying };
}

export default useRazorpay;
