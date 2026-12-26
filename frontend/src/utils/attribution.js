/**
 * attribution.js — where a lead came from.
 *
 * WHY THIS EXISTS
 * ---------------------------------------------------------------------------
 * The admissions CRM could count leads but never say which channel produced
 * them. Every ad platform an institute runs hands out UTM parameters, and
 * every one of them was being thrown away at the form — so the institute
 * could see "47 enquiries this month" and nothing about which of its four
 * campaigns was working.
 *
 * The capture has to happen where it cannot be lost, which is the LANDING
 * PAGE, not the form. A visitor arrives from an ad, lands, browses for two
 * minutes, and only then opens the "Book a demo" modal. If the parameters are
 * read when the form is submitted, the query string is long gone. So the
 * parameters are captured once on arrival and kept in sessionStorage, which
 * survives the navigation and dies with the browser tab.
 *
 * sessionStorage and not localStorage: a lead's attribution is a fact about
 * THIS visit, and a stale campaign from last month must never be attached to
 * today's enquiry.
 *
 * WHAT IT DOESN'T DO
 * ---------------------------------------------------------------------------
 * It never sends the full URL, the query string or any PII to the server. Only
 * the five standard UTM parameters, the referrer and the landing path are
 * sent — which is what a lead-attribution field is for.
 */

const UTM_KEYS = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content'];

const STORAGE_KEY = 'acadynex.lead_attribution';
const SEEN_KEY = 'acadynex.attribution_captured';

const MAX_FIELD = 500;

/** Read the current query string safely (works in a browser and in jsdom). */
function currentSearch() {
  if (typeof window === 'undefined') return '';
  try {
    return window.location?.search || '';
  } catch {
    return '';
  }
}

function currentPath() {
  if (typeof window === 'undefined') return null;
  try {
    return window.location?.pathname || null;
  } catch {
    return null;
  }
}

function currentReferrer() {
  if (typeof document === 'undefined') return null;
  try {
    return document.referrer || null;
  } catch {
    return null;
  }
}

function safeStorage() {
  if (typeof window === 'undefined') return null;
  try {
    return window.sessionStorage;
  } catch {
    // Safari private mode and some embedded WebViews throw on access.
    return null;
  }
}

/**
 * Capture the attribution of the CURRENT visit. Called once, on landing.
 *
 * Idempotent: the first call of a visit wins, so a visitor who arrives on a
 * landing page with UTM parameters and then browses to another page (which
 * also calls this) keeps the ORIGINAL campaign, not the last one.
 */
export function captureAttribution() {
  const store = safeStorage();
  if (!store) return null;

  // Already captured for this visit — do not overwrite with a later page's
  // (usually empty) query string.
  try {
    if (store.getItem(SEEN_KEY)) {
      return readStoredAttribution();
    }
  } catch {
    /* storage unavailable — fall through and try to capture anyway */
  }

  let params;
  try {
    params = new URLSearchParams(currentSearch());
  } catch {
    params = new URLSearchParams('');
  }

  const found = {};
  for (const key of UTM_KEYS) {
    const v = (params.get(key) || '').trim();
    if (v) found[key] = v.slice(0, 120);
  }

  const ref = currentReferrer();
  const payload = {
    ...found,
    referrer: ref ? ref.slice(0, MAX_FIELD) : null,
    landing_page: currentPath(),
    captured_at: new Date().toISOString(),
  };

  try {
    store.setItem(STORAGE_KEY, JSON.stringify(payload));
    store.setItem(SEEN_KEY, '1');
  } catch {
    /* quota or private mode — attribution is best-effort */
  }

  return payload;
}

/** Read the attribution captured for this visit, if any. */
export function readStoredAttribution() {
  const store = safeStorage();
  if (!store) return null;
  try {
    const raw = store.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * The attribution payload to send with a lead.
 *
 * @param {object} [overrides] — e.g. `{ source: 'walk_in' }` for a lead
 *        entered by staff at the front desk, which has no campaign at all.
 * @returns {object} a flat, whitelisted object safe to put in a request body
 */
export function buildAttribution(overrides = {}) {
  const stored = readStoredAttribution() || {};

  const out = {
    source: 'website',
    utm_source: null,
    utm_medium: null,
    utm_campaign: null,
    utm_term: null,
    utm_content: null,
    referrer: null,
    landing_page: null,
  };

  for (const key of UTM_KEYS) {
    if (stored[key]) out[key] = String(stored[key]).slice(0, 120);
  }
  if (stored.referrer) out.referrer = String(stored.referrer).slice(0, MAX_FIELD);
  if (stored.landing_page) out.landing_page = String(stored.landing_page).slice(0, MAX_FIELD);

  // An explicit override wins — that is how a manually-entered walk-in lead
  // gets source='walk_in' instead of the campaign the receptionist happened
  // to have open in another tab.
  for (const [k, v] of Object.entries(overrides || {})) {
    if (v === undefined || v === null) continue;
    if (k === 'source' || UTM_KEYS.includes(k) || k === 'referrer' || k === 'landing_page') {
      out[k] = String(v).slice(0, k === 'source' ? 32 : MAX_FIELD);
    }
  }

  return out;
}

/**
 * Infer a coarse source from the referrer when the visitor came from a link
 * we did not tag (an untracked WhatsApp message, a shared post).
 *
 * Only used as a fallback — an explicit UTM source always wins.
 */
export function inferSourceFromReferrer(referrer) {
  if (!referrer) return null;
  let host = '';
  try {
    host = new URL(referrer).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!host) return null;

  if (/(^|\.)whatsapp\.com$|(^|\.)wa\.me$/.test(host)) return 'whatsapp';
  if (/(^|\.)facebook\.com$|(^|\.)fb\.com$|(^|\.)instagram\.com$|(^|\.)linkedin\.com$|(^|\.)twitter\.com$|(^|\.)x\.com$/.test(host)) {
    return 'social';
  }
  if (/(^|\.)google\./.test(host)) return 'campaign';
  return null;
}

/** The source values the backend accepts. Kept in step with migration 025. */
export const LEAD_SOURCES = [
  { value: 'website', label: 'Website' },
  { value: 'walk_in', label: 'Walk-in' },
  { value: 'phone', label: 'Phone enquiry' },
  { value: 'referral', label: 'Referral' },
  { value: 'whatsapp', label: 'WhatsApp' },
  { value: 'social', label: 'Social media' },
  { value: 'partner', label: 'Channel partner' },
  { value: 'campaign', label: 'Campaign / ad' },
  { value: 'other', label: 'Other' },
];

export function leadSourceLabel(value) {
  const hit = LEAD_SOURCES.find((s) => s.value === value);
  return hit ? hit.label : 'Other';
}
