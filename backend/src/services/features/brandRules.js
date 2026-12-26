'use strict';

/**
 * brandRules.js — PURE white-label rules. No database, no I/O.
 *
 * Hex validation + WCAG contrast, custom-CSS sanitizing (property allowlist,
 * dangerous values dropped), hostname validation, locale-string fallback.
 * Exercised by tests/whitelabel.test.cjs with plain node (no DB).
 */

const HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

const DEFAULT_TOKENS = Object.freeze({
  primary: '#2B4162',
  accent: '#2B4162',
  background: '#FFFFFF',
  surface: '#F5F0F6',
  text: '#17202F',
  muted: '#5B6679',
  border: '#E4DFE9',
  success: '#1E7E34',
  warning: '#E0A300',
  danger: '#C0392B',
});

const DEFAULT_EMAIL_THEME = Object.freeze({
  text: '#17202F',
  muted: '#5B6679',
  border: '#E4DFE9',
  bg: '#F5F0F6',
  accent: '#2B4162',
  accentDeep: '#1D2E48',
  panel: '#FAF7FB',
});

const SUPPORTED_LOCALES = Object.freeze(['en', 'es', 'fr', 'de']);

function isHexColor(value) {
  return typeof value === 'string' && HEX_RE.test(value.trim());
}

/** Normalize to lowercase #rrggbb, or null when invalid. */
function normalizeHex(value) {
  if (!isHexColor(value)) return null;
  let h = value.trim().toLowerCase();
  if (h.length === 4) h = `#${h[1]}${h[1]}${h[2]}${h[2]}${h[3]}${h[3]}`;
  return h;
}

/** Relative luminance per WCAG 2.x (0..1). Returns null for invalid input. */
function luminance(hex) {
  const h = normalizeHex(hex);
  if (!h) return null;
  const ch = [1, 3, 5].map((i) => {
    const c = parseInt(h.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2];
}

/** WCAG contrast ratio (1..21). Returns null when either color is invalid. */
function contrastRatio(fg, bg) {
  const l1 = luminance(fg);
  const l2 = luminance(bg);
  if (l1 === null || l2 === null) return null;
  const [hi, lo] = l1 >= l2 ? [l1, l2] : [l2, l1];
  return Math.round(((hi + 0.05) / (lo + 0.05)) * 100) / 100;
}

/** WCAG AA: 4.5:1 normal text, 3:1 large text. False on invalid input. */
function meetsWcagAA(fg, bg, large = false) {
  const r = contrastRatio(fg, bg);
  if (r === null) return false;
  return r >= (large ? 3 : 4.5);
}

/** Validate a brand-tokens object. Contrast pairs are AA-checked, not warned. */
function validateTokens(tokens) {
  const errors = [];
  if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) {
    return { tokens: null, errors: ['tokens must be an object'] };
  }
  const out = {};
  for (const [key, raw] of Object.entries(tokens)) {
    if (!Object.prototype.hasOwnProperty.call(DEFAULT_TOKENS, key)) {
      errors.push(`unknown token: ${key}`);
      continue;
    }
    const hex = normalizeHex(raw);
    if (!hex) errors.push(`invalid hex for token ${key}`);
    else out[key] = hex;
  }
  const merged = { ...DEFAULT_TOKENS, ...out };
  const pairs = [['text', 'surface'], ['text', 'background'], ['muted', 'surface']];
  for (const [fg, bg] of pairs) {
    const ratio = contrastRatio(merged[fg], merged[bg]);
    if (ratio !== null && ratio < 4.5) {
      errors.push(`contrast ${fg}-on-${bg} is ${ratio}:1, needs 4.5:1 (WCAG AA)`);
    }
  }
  return { tokens: errors.length ? null : { ...out }, errors };
}

// ── Custom CSS sanitizer ──────────────────────────────────────────────────────
// Allowlisted properties only; whole declaration dropped otherwise. Values are
// rejected (declaration dropped) when they carry url()/expression/@import,
// javascript:/vbscript:, IE behaviors, or any angle bracket (style breakout).

const CSS_ALLOWED_PROPS = new Set([
  'color', 'background-color', 'border-color', 'border-top-color',
  'border-right-color', 'border-bottom-color', 'border-left-color',
  'font-family', 'font-size', 'font-weight', 'font-style', 'line-height',
  'letter-spacing', 'text-align', 'text-decoration', 'text-transform',
  'border', 'border-width', 'border-style', 'border-radius',
  'padding', 'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
  'margin', 'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
  'width', 'max-width', 'min-width', 'height', 'max-height', 'min-height',
  'display', 'gap', 'opacity',
]);

const CSS_BAD_VALUE_RES = [
  /url\s*\(/i,
  /expression\s*\(/i,
  /javascript\s*:/i,
  /vbscript\s*:/i,
  /behavior\s*:/i,
  /-moz-binding/i,
  /@import/i,
  /[<>]/,
];

const CSS_SAFE_SELECTOR_RE = /^[\w\s\-.,#:>+~*[\]="'|()]+$/;

function isSafeCssValue(value) {
  if (typeof value !== 'string' || value.length > 2000) return false;
  return !CSS_BAD_VALUE_RES.some((re) => re.test(value));
}

function isSafeSelector(selector) {
  if (typeof selector !== 'string' || !selector || selector.length > 300) return false;
  if (selector.trim().startsWith('@')) {
    // Only @media(...) survives, and only when its prelude is clean.
    const m = selector.trim().match(/^@media\s+([\s\S]+)$/i);
    return !!m && isSafeCssValue(m[1]);
  }
  return CSS_SAFE_SELECTOR_RE.test(selector) && isSafeCssValue(selector);
}

function sanitizeCustomCss(input, opts = {}) {
  const removed = [];
  if (input === null || input === undefined || input === '') {
    return { css: '', removed, ok: true };
  }
  if (typeof input !== 'string') return { css: '', removed: ['non-string-css'], ok: false };
  const maxLen = Number(opts.maxLen) > 0 ? Math.trunc(Number(opts.maxLen)) : 8000;
  const src = input.slice(0, maxLen).replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  for (const block of src.split('}')) {
    if (!block.trim()) continue;
    const brace = block.indexOf('{');
    let selector = '';
    let body = block;
    if (brace !== -1) {
      selector = block.slice(0, brace).trim();
      body = block.slice(brace + 1);
      if (!isSafeSelector(selector)) {
        removed.push((selector || '@rule').slice(0, 60));
        continue;
      }
    }
    const decls = [];
    for (const part of String(body).split(';')) {
      if (!part.trim()) continue;
      const m = part.match(/^\s*([a-zA-Z-]+)\s*:\s*([\s\S]+?)\s*$/);
      if (!m) {
        removed.push(part.trim().slice(0, 60));
        continue;
      }
      const prop = m[1].toLowerCase();
      const val = m[2].trim();
      if (!CSS_ALLOWED_PROPS.has(prop)) {
        removed.push(prop);
        continue;
      }
      if (!isSafeCssValue(val)) {
        removed.push(`${prop}:…`);
        continue;
      }
      decls.push(`${prop}:${val}`);
    }
    if (!decls.length) continue;
    out.push(selector ? `${selector}{${decls.join(';')}}` : decls.join(';'));
  }
  const css = out.join('').slice(0, maxLen);
  return { css, removed, ok: removed.length === 0 };
}

// ── Hostname / domain validation ──────────────────────────────────────────────

const HOST_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function normalizeDomain(raw) {
  if (typeof raw !== 'string') return { domain: null, error: 'domain must be a string' };
  let d = raw.trim().toLowerCase();
  d = d.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split('/')[0].split('?')[0].split('#')[0];
  d = d.replace(/:\d+$/, '').replace(/\.$/, '');
  if (!d || d.length > 253) return { domain: null, error: 'domain is empty or too long' };
  const labels = d.split('.');
  if (labels.length < 2) return { domain: null, error: 'domain needs at least one dot (e.g. app.acme.school)' };
  for (const label of labels) {
    if (!HOST_LABEL_RE.test(label)) return { domain: null, error: `bad hostname label: ${label}` };
  }
  if (!/[a-z]/.test(labels[labels.length - 1])) {
    return { domain: null, error: 'top-level domain must contain a letter' };
  }
  return { domain: d, error: null };
}

function isValidHostname(raw) {
  return normalizeDomain(raw).error === null;
}

// ── Locale-string fallback ────────────────────────────────────────────────────
// Localized content is `{ en: '…', es: '…' }` or a plain string. Missing locale
// falls back to `fallback` (default en), then to the first string present.

function pickLocaleString(value, locale, fallback = 'en') {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return '';
  const want = String(locale || '').toLowerCase();
  const fb = String(fallback || 'en').toLowerCase();
  if (typeof value[want] === 'string' && value[want] !== '') return value[want];
  if (typeof value[fb] === 'string' && value[fb] !== '') return value[fb];
  for (const v of Object.values(value)) {
    if (typeof v === 'string' && v !== '') return v;
  }
  return '';
}

module.exports = {
  DEFAULT_TOKENS,
  DEFAULT_EMAIL_THEME,
  SUPPORTED_LOCALES,
  CSS_ALLOWED_PROPS,
  isHexColor,
  normalizeHex,
  luminance,
  contrastRatio,
  meetsWcagAA,
  validateTokens,
  isSafeCssValue,
  isSafeSelector,
  sanitizeCustomCss,
  normalizeDomain,
  isValidHostname,
  pickLocaleString,
};
