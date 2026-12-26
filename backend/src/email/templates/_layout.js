/**
 * _layout.js — the shared table-based shell every lifecycle template renders into.
 *
 * Inline styles only and one outer table: Gmail/Outlook strip <style> blocks in
 * some modes and Outlook refuses flexbox, so the conservative markup is the one
 * that survives. Text part is built from the same blocks so the multipart
 * alternative always exists (a text/html-only message scores worse on reputation
 * filters and breaks "plain text" recipients).
 */

'use strict';

// ── Acadynex email theme ────────────────────────────────────────────────────
// The brand typeface is Neulis Sans, which is licensed and not bundled, so
// the mail stack falls through to the platform's own sans — the same
// approach the web app takes (see frontend/src/index.css).
const SANS = '"Neulis Sans",-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif';
const COLOR = {
  // Acadynex Navy #2B4162 drives the brand elements; the neutrals are
  // navy-tinted so a receipt reads as the same product as the app.
  text: '#17202F',
  muted: '#5B6679',
  border: '#E4DFE9',
  bg: '#F5F0F6',        // Acadynex Light — the page field
  accent: '#2B4162',    // Acadynex Navy
  accentDeep: '#1D2E48', // Navy accent ink
  panel: '#FAF7FB',      // brand slab
};

// The lockup ships as a 3136x725 PNG — exactly 2x the 1567.99x362.55 viewBox
// (Brand_design/_build-acadynex-lockup.cjs). Mail clients need a raster with
// explicit dimensions and an absolute URL — SVG is stripped by Gmail/Outlook,
// so the PNG in the web app's /brand/ directory is the one asset every
// template shares.
const LOGO_RATIO = 362.55 / 1567.99;

function esc(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function inr(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return String(value === null || value === undefined ? '' : value);
  return `₹${n.toLocaleString('en-IN', { minimumFractionDigits: n % 1 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`;
}

function formatWhen(value) {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', hour12: true,
  }).format(d) + ' IST';
}

function formatDay(value) {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', year: 'numeric',
  }).format(d);
}

// ── HTML blocks ──────────────────────────────────────────────────────────────

function p(text, extra = '') {
  return `<p style="margin:0 0 14px;font-family:${SANS};font-size:16px;line-height:1.55;color:${COLOR.text};${extra}">${text}</p>`;
}

function strong(text) {
  return `<strong style="font-weight:600;">${esc(text)}</strong>`;
}

/** Key/value panel — credentials, payment summaries, attempt details. */
function kv(rows) {
  const cells = rows
    .filter((r) => r && r.value !== null && r.value !== undefined && String(r.value) !== '')
    .map((r) => `
      <tr>
        <td style="padding:8px 12px;border-bottom:1px solid ${COLOR.border};font-family:${SANS};font-size:14px;color:${COLOR.muted};white-space:nowrap;vertical-align:top;">${esc(r.label)}</td>
        <td style="padding:8px 12px;border-bottom:1px solid ${COLOR.border};font-family:${SANS};font-size:15px;color:${COLOR.text};font-weight:600;word-break:break-word;">${r.raw ? r.value : esc(r.value)}</td>
      </tr>`).join('');
  if (!cells) return '';
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px;background:${COLOR.panel};border:1px solid ${COLOR.border};border-radius:8px;">${cells}</table>`;
}

function link(url, label) {
  return `<a href="${esc(url)}" style="color:${COLOR.accent};text-decoration:underline;font-weight:600;">${esc(label)}</a>`;
}

function button(url, label) {
  if (!url) return '';
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:4px 0 20px;">
  <tr><td align="center">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
      <td align="center" bgcolor="${COLOR.accent}" style="border-radius:8px;">
        <a href="${esc(url)}" target="_blank" rel="noopener" style="display:inline-block;padding:14px 32px;font-family:${SANS};font-size:15px;font-weight:600;letter-spacing:.2px;color:#ffffff;text-decoration:none;border-radius:8px;mso-padding-alt:0;">${esc(label)}</a>
      </td>
    </tr></table>
  </td></tr></table>`;
}

function note(text) {
  return `<p style="margin:0 0 16px;padding:10px 12px;background:#fff8e6;border-left:3px solid #e0a300;font-family:${SANS};font-size:14px;line-height:1.5;color:#5c4700;">${esc(text)}</p>`;
}

function signOff(ctx, team) {
  const support = [];
  if (ctx.support.email) support.push(`<a href="mailto:${esc(ctx.support.email)}" style="color:${COLOR.accent};text-decoration:underline;">${esc(ctx.support.email)}</a>`);
  if (ctx.support.phone) support.push(esc(ctx.support.phone));
  return `<div style="font-family:${SANS};font-size:15px;line-height:1.6;color:${COLOR.text};">
  <p style="margin:0 0 4px;font-family:${SANS};font-size:15px;color:${COLOR.text};">Warm regards,</p>
  <p style="margin:0;font-family:${SANS};font-size:15px;font-weight:600;color:${COLOR.text};">${esc(team)}${ctx.institute.name ? ` | ${esc(ctx.institute.name)}` : ''}</p>
  ${support.length ? `<p style="margin:8px 0 0;font-family:${SANS};font-size:13px;color:${COLOR.muted};">Questions? ${support.join(' &middot; ')}</p>` : ''}
</div>`;
}

function footerHtml(ctx) {
  const lines = [];
  if (ctx.institute.name) lines.push(esc(ctx.institute.name));
  if (ctx.institute.address) lines.push(esc(ctx.institute.address));
  if (ctx.institute.gstin) lines.push(`GSTIN ${esc(ctx.institute.gstin)}`);
  const unsubscribe = ctx.hasUnsubscribe
    ? `<a href="${esc(ctx.unsubscribeUrl)}" style="color:${COLOR.accent};text-decoration:underline;">Manage email preferences</a>`
    : '';
  return `<div style="font-family:${SANS};font-size:12px;line-height:1.65;color:${COLOR.muted};">
  <p style="margin:0 0 6px;font-family:${SANS};font-size:13px;font-weight:700;letter-spacing:.3px;color:${COLOR.accent};">${esc(ctx.portalName || 'Acadynex')}</p>
  ${lines.join('<br>')}
  ${unsubscribe ? `<br>${unsubscribe}` : ''}
  <p style="margin:10px 0 0;font-family:${SANS};font-size:11px;line-height:1.6;color:#8A93A5;">You are receiving this because you have an account at ${esc(ctx.portalName || 'Acadynex')}. This mailbox is not monitored for replies.</p>
  </div>`;
}

/**
 * shell — brand header + heading + body blocks (already-rendered HTML) + footer.
 * `blocks` is an array of strings; falsy entries are dropped so a template can
 * pass optional sections without branching.
 *
 * The header is a navy band carrying the light wordmark raster: it is the one
 * place a mail can look like the product without depending on client CSS.
 * Everything below it stays conservative table markup with inline styles.
 */
function shell({ ctx, preheader, title, blocks = [], cta = null }) {
  const body = blocks.filter(Boolean).join('\n');
  const ctaHtml = cta && cta.url ? button(cta.url, cta.label) : '';
  const logoUrl = ctx.baseUrl ? `${ctx.baseUrl}/brand/acadynex-lockup-light.png` : '';
  const logoW = 210;
  const logoH = Math.round(logoW * LOGO_RATIO);
  const brand = logoUrl
    ? `<img src="${esc(logoUrl)}" width="${logoW}" height="${logoH}" alt="${esc(ctx.portalName || 'Acadynex')}" style="display:block;border:0;outline:none;text-decoration:none;-ms-interpolation-mode:bicubic;">`
    : `<span style="font-family:${SANS};font-size:22px;font-weight:700;letter-spacing:.4px;color:#ffffff;">${esc(ctx.portalName || 'Acadynex')}</span>`;
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light only">
<meta name="supported-color-schemes" content="light only">
<title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:${COLOR.bg};">
<span style="display:none;font-size:1px;color:${COLOR.bg};line-height:1;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;">${esc(preheader || title)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:${COLOR.bg};">
<tr><td align="center" style="padding:28px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;border:1px solid ${COLOR.border};border-radius:12px;overflow:hidden;">
<tr><td align="center" bgcolor="${COLOR.accent}" style="background:${COLOR.accent};padding:26px 28px;border-radius:12px 12px 0 0;">${brand}</td></tr>
<tr><td bgcolor="#ffffff" style="background:#ffffff;padding:26px 30px 0;">
  <p style="margin:0 0 6px;font-family:${SANS};font-size:11px;font-weight:700;letter-spacing:1.4px;text-transform:uppercase;color:${COLOR.muted};">${esc(ctx.portalName || 'Acadynex')}</p>
  <h1 style="margin:0;font-family:${SANS};font-size:24px;line-height:1.25;font-weight:700;letter-spacing:-.2px;color:${COLOR.text};">${esc(title)}</h1>
</td></tr>
<tr><td bgcolor="#ffffff" style="background:#ffffff;padding:18px 30px 10px;">${body}${ctaHtml}</td></tr>
<tr><td bgcolor="${COLOR.panel}" style="background:${COLOR.panel};padding:18px 30px 22px;border-top:1px solid ${COLOR.border};">${footerHtml(ctx)}</td></tr>
</table>
<p style="margin:14px 0 0;font-family:${SANS};font-size:11px;color:#9AA2B1;">&copy; ${new Date().getFullYear()} ${esc(ctx.institute.name || ctx.portalName || 'Acadynex')}</p>
</td></tr></table>
</body></html>`;
}

// ── Text blocks ──────────────────────────────────────────────────────────────

function kvText(rows) {
  return rows
    .filter((r) => r && r.value !== null && r.value !== undefined && String(r.value) !== '')
    .map((r) => `  ${r.label}: ${r.value}`);
}

function textShell({ ctx, title, paragraphs = [], rows = [], cta = null, signOffTeam }) {
  const out = [title, ''];
  for (const para of paragraphs.filter(Boolean)) out.push(para, '');
  const kvLines = kvText(rows);
  if (kvLines.length) { out.push(...kvLines, ''); }
  if (cta && cta.url) { out.push(`${cta.label}: ${cta.url}`, ''); }
  if (signOffTeam) {
    out.push('Warm regards,', `${signOffTeam}${ctx.institute.name ? ` | ${ctx.institute.name}` : ''}`, '');
  }
  const footer = [];
  if (ctx.institute.name) footer.push(ctx.institute.name);
  if (ctx.institute.address) footer.push(ctx.institute.address);
  if (ctx.institute.gstin) footer.push(`GSTIN ${ctx.institute.gstin}`);
  if (ctx.support.email) footer.push(`Support: ${ctx.support.email}`);
  if (ctx.hasUnsubscribe) footer.push(`Manage email preferences: ${ctx.unsubscribeUrl}`);
  if (footer.length) out.push('---', ...footer, '');
  return out.join('\n').replace(/[ \t]+\n/g, '\n');
}

module.exports = {
  esc,
  inr,
  formatWhen,
  formatDay,
  p,
  strong,
  kv,
  kvText,
  link,
  button,
  note,
  signOff,
  shell,
  textShell,
};
