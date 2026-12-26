/**
 * whitelabel.test.cjs — WHITE-LABEL pure rules. No database: brandRules.js is
 * pure, so every check runs without pg, DNS or the filesystem.
 */

'use strict';

const {
  isHexColor,
  normalizeHex,
  contrastRatio,
  meetsWcagAA,
  validateTokens,
  sanitizeCustomCss,
  normalizeDomain,
  isValidHostname,
  pickLocaleString,
} = require('../src/services/features/brandRules');

let passed = 0;
let failed = 0;
function check(label, cond, detail) {
  if (cond) { passed++; console.log(`  ✓ ${label}`); }
  else { failed++; console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`); }
}

console.log('\n=== white-label rules (no DB) ===\n');

// Hex validation (3)
check('isHexColor accepts #fff and #2B4162, rejects red/12345',
  isHexColor('#fff') && isHexColor('#2B4162') && !isHexColor('red') && !isHexColor('#12345'));
check('normalizeHex expands #abc to #aabbcc lowercase', normalizeHex('#AbC') === '#aabbcc');
check('normalizeHex returns null for garbage', normalizeHex('blue') === null && normalizeHex(null) === null);

// Contrast / WCAG AA (3)
check('black-on-white contrast is 21', contrastRatio('#000000', '#ffffff') === 21);
check('same-color contrast is 1', contrastRatio('#2b4162', '#2B4162') === 1);
check('AA: body text on surface passes, muted-on-accent fails',
  meetsWcagAA('#17202F', '#F8F6FB') && !meetsWcagAA('#5B6679', '#2B4162'));

// Token validation (2)
check('validateTokens normalizes + accepts a clean set',
  (() => { const r = validateTokens({ primary: '#ABC', text: '#17202F' });
    return r.errors.length === 0 && r.tokens.primary === '#aabbcc'; })());
check('validateTokens rejects bad hex and low-contrast text',
  (() => { const r = validateTokens({ primary: 'nope', text: '#F8F6FB', surface: '#F8F6FB' });
    return r.tokens === null && r.errors.length >= 2; })(),
  JSON.stringify(validateTokens({ primary: 'nope' }).errors));

// CSS sanitize allowlist (4)
check('sanitizer keeps safe declarations',
  sanitizeCustomCss('.hero{color:#123456;font-size:18px}').css === '.hero{color:#123456;font-size:18px}');
check('sanitizer strips url()/expression/@import/javascript',
  (() => { const r = sanitizeCustomCss('a{background:url(evil.png);color:red;x:expression(1)}@import "x";b{color:javascript:1}');
    return r.css === 'a{color:red}' && r.removed.length >= 3 && !r.ok; })());
check('sanitizer drops non-allowlisted props but keeps the rest',
  (() => { const r = sanitizeCustomCss('p{position:absolute;color:#111111}');
    return r.css === 'p{color:#111111}' && r.removed.includes('position'); })());
check('sanitizer rejects angle brackets and @font-face, allows @media',
  (() => { const bad = sanitizeCustomCss('@font-face{color:red}x{color:<b>red}');
    const media = sanitizeCustomCss('@media (max-width:600px){color:#222222}');
    return bad.css === '' && media.css !== '' && media.removed.length === 0; })());

// Domain validation (2)
check('normalizeDomain lowercases + strips scheme/port/path',
  normalizeDomain('HTTPS://Learn.Acme.School:443/a?b=1').domain === 'learn.acme.school');
check('isValidHostname rejects single-label and bad chars',
  !isValidHostname('localhost') && !isValidHostname('bad_host!.com') && isValidHostname('a.b-co.co'));

// Locale-string fallback (2)
check('pickLocaleString falls back es→en→first',
  pickLocaleString({ en: 'Hi', es: 'Hola' }, 'es') === 'Hola'
  && pickLocaleString({ en: 'Hi' }, 'fr') === 'Hi'
  && pickLocaleString({ de: 'Hallo' }, 'fr') === 'Hallo');
check('pickLocaleString passes strings through, empties garbage',
  pickLocaleString('plain', 'es') === 'plain' && pickLocaleString(null, 'en') === '' && pickLocaleString({}, 'en') === '');

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
