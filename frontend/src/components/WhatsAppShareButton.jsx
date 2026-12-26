import Button from './Button';

/**
 * WhatsAppShareButton — sends a SUMMARY, never a file.
 *
 * Indian institutes run on WhatsApp, so "share this with the batch coordinator"
 * has to be one tap. Two rules keep this honest:
 *
 *  1. Only text goes into the link. A `wa.me` URL can carry a message, not an
 *     attachment, and putting a signed blob URL in the body would leak a
 *     student's fee record into a chat thread (and any forwarding of it).
 *     Receipts stay inside the portal; what leaves is a summary the director
 *     already chose to send.
 *  2. The message is built from the rows on screen, so the text a director
 *     previews is the text they approve. Nothing is invented.
 *
 * `text` may be a string or a function returning one — a function keeps the
 * (potentially expensive) message build off the render path.
 */

const WHATSAPP_HOST = 'https://wa.me/';

/**
 * Build a `wa.me` link for a summary.
 *
 * Not exported from this module any more: a module that exports both a
 * component and a plain function breaks React Fast Refresh for the component
 * (the rule that flagged it). It lives in utils/whatsapp.js instead.
 */
function buildWhatsAppUrl(text, phone) {
  const trimmed = String(text || '').trim();
  const digits = String(phone || '').replace(/[^\d]/g, '');
  const target = digits ? `${WHATSAPP_HOST}${digits}` : WHATSAPP_HOST;
  return `${target}/?text=${encodeURIComponent(trimmed)}`;
}

export default function WhatsAppShareButton({
  text,
  phone,
  label = 'Share on WhatsApp',
  size = 'xs',
  // No `variant` prop: the button is always the WhatsApp brand green, which is
  // the whole point of it. The prop was accepted and then ignored, so a caller
  // asking for a quiet secondary button silently got a bright green one.
  className = '',
  disabled = false,
}) {
  const message = typeof text === 'function' ? text() : text;
  const href = buildWhatsAppUrl(message, phone);
  const isEmpty = !String(message || '').trim();

  return (
    <a
      href={isEmpty ? undefined : href}
      target="_blank"
      rel="noopener noreferrer"
      aria-disabled={isEmpty || disabled}
      className={`inline-flex items-center gap-2 h-8 px-3 text-fine font-semibold rounded-full bg-[#25D366] text-white shadow-e-pill transition-all duration-[160ms] ease-soft active:scale-[0.98] cursor-pointer ${
        isEmpty || disabled ? 'opacity-50 pointer-events-none' : 'hover:brightness-95'
      } ${size === 'sm' ? 'h-9 px-4 text-label-sm' : ''} ${size === 'md' ? 'h-10 px-5 text-sm' : ''} ${className}`}
      title="Opens WhatsApp with a summary of what is on this screen"
    >
      <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M17.5 14.4c-.3-.15-1.7-.85-2-.95-.26-.1-.45-.15-.65.15-.19.3-.75.94-.92 1.13-.17.19-.34.21-.63.07-.3-.15-1.25-.46-2.38-1.47-.88-.78-1.47-1.75-1.64-2.05-.17-.3-.02-.46.13-.6.13-.13.3-.35.45-.52.15-.17.19-.3.29-.49.1-.19.05-.36-.02-.5-.07-.15-.66-1.59-.9-2.17-.24-.57-.48-.5-.66-.5h-.56c-.19 0-.5.07-.76.36-.26.29-1 .98-1 2.38s1.02 2.76 1.17 2.95c.14.19 2 3.1 4.85 4.2.68.28 1.2.44 1.62.57.7.2 1.34.18 1.85.11.56-.08 1.7-.69 1.94-1.36.24-.66.24-1.23.17-1.35-.07-.12-.26-.19-.55-.34zM12 2a10 10 0 00-8.6 15.06L2 22l5.06-1.33A10 10 0 1012 2zm0 18.3a8.3 8.3 0 01-4.22-1.15l-.3-.18-3 .79.8-2.93-.2-.31A8.3 8.3 0 1112 20.3z" />
      </svg>
      <span>{label}</span>
    </a>
  );
}
