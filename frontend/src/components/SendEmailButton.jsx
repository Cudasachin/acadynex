import { useState } from 'react';
import toast from 'react-hot-toast';
import api from '../services/api';
import Button from './Button';
import { MailIcon } from './Icon';

/**
 * SendEmailButton — the one-click mail action for rosters, profile modals,
 * batch headers, payroll and payments.
 *
 * One click sends a complete branded email through the product's mail engine
 * (outbox + Brevo): the backend resolves recipients and fills the template, so
 * there is no compose step and no address ever leaves the server. `template`
 * picks a lifecycle mail (the payments surface uses the fee reminder); the
 * default is a notice from the institute.
 *
 * Batch sends are the only bulk action, so they ask once before fanning out.
 */
export default function SendEmailButton({
  userId,
  batchId,
  template,
  data,
  label = 'Email',
  title = 'Send an email in one click',
  size = 'xs',
  variant = 'secondary',
  className = '',
  iconOnly = false,
}) {
  const [busy, setBusy] = useState(false);

  const send = async () => {
    if (busy) return;
    if (batchId && !window.confirm('Send this email to every active student in the batch?')) return;
    setBusy(true);
    try {
      const res = await api.post('/comms/direct-email', {
        ...(userId ? { userId } : {}),
        ...(batchId ? { batchId } : {}),
        ...(template ? { template } : {}),
        ...(data ? { data } : {}),
      });
      const { sent = 0, failed = 0, suppressed = 0 } = res.data || {};
      if (failed > 0) {
        toast.error(`Email failed for ${failed} recipient${failed === 1 ? '' : 's'}.`);
      } else if (sent === 0 && suppressed > 0) {
        toast(`Recipient has turned this mail category off — nothing sent.`, { icon: 'ℹ️' });
      } else {
        toast.success(`Email sent to ${sent} recipient${sent === 1 ? '' : 's'}.`);
      }
    } catch (err) {
      toast.error(err?.response?.data?.error || 'Could not send the email.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Button
      size={size}
      variant={variant}
      className={className}
      onClick={send}
      disabled={busy}
      title={title}
      aria-label={title}
    >
      <MailIcon className="h-3.5 w-3.5" aria-hidden="true" />
      {!iconOnly && (busy ? 'Sending…' : label)}
    </Button>
  );
}
