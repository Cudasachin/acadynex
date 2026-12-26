'use strict';
/**
 * rebrand-meeting-theme.cjs — move the plugNmeet classroom theme from cobalt
 * to Acadynex navy.
 *
 * The classroom is a separate application (the plugNmeet client, served in an
 * iframe) with its OWN stylesheet. Recolouring the shell around the iframe
 * would leave the toolbar, chat panel, participant tiles and dialogs in the
 * old palette — which is exactly the "recoloured the container but not the
 * product" failure the rebrand is meant to avoid.
 *
 * The colour replacements below are the meeting equivalent of the design-token
 * change:
 *
 *   #0047ff / #2f5bff  ->  Acadynex Navy #2B4162 and its lighter step
 *   #0033b8             ->  navy, deep (#1D2E48)
 *   #E4EBFF             ->  the navy tint (#E4E7EE)
 *   #3b82f6 (ring)      ->  lightened navy, because a NAVY ring on a dark
 *                           video tile would be invisible
 *
 * The focus rings are lightened for the same reason: they sit on the dark
 * side panel and the dark toolbar.
 */

const fs = require('fs');
const path = require('path');

const FILE = path.resolve(__dirname, '..', 'public', 'plugnmeet-theme.css');

const PAIRS = [
  // Active-speaker ring on a video tile — a navy ring on a dark tile is
  // invisible, so the ring uses the lightened navy step.
  ['border-color: #3b82f6 !important;', 'border-color: #8FA3C0 !important;'],
  ['box-shadow: 0 0 0 2px #3b82f6 !important;', 'box-shadow: 0 0 0 2px #8FA3C0 !important;'],

  // The primary toolbar controls (mic, cam, whiteboard, screen share).
  ['background: linear-gradient(135deg, #0047ff, #2f5bff) !important;',
   'background: linear-gradient(135deg, #2B4162, #3A5A85) !important;'],
  ['box-shadow: 0 4px 16px rgba(0, 71, 255, 0.4) !important;',
   'box-shadow: 0 4px 16px rgba(43, 65, 98, 0.45) !important;'],

  // Focus rings in the side panel (chat, participants, settings).
  ['border-color: #0047ff !important;', 'border-color: #8FA3C0 !important;'],
  ['box-shadow: 0 0 0 2px rgba(0, 71, 255, 0.3) !important;',
   'box-shadow: 0 0 0 2px rgba(143, 163, 192, 0.35) !important;'],
];

let src = fs.readFileSync(FILE, 'utf8');
let hits = 0;
for (const [from, to] of PAIRS) {
  const parts = src.split(from);
  if (parts.length > 1) { hits += parts.length - 1; src = parts.join(to); }
}

// The header comment and the font stack.
src = src.replace('EduSuite LMS — custom theme', 'Acadynex LMS — custom theme');
src = src.replace(
  'font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica,\n    Arial, sans-serif !important;',
  'font-family: "Neulis Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto,\n    Helvetica, Arial, sans-serif !important;'
);

fs.writeFileSync(FILE, src);
console.log(`applied ${hits} colour replacement(s) to plugnmeet-theme.css`);

// Report anything still on the old cobalt.
const remaining = [...src.matchAll(/#[0-9a-fA-F]{6}/g)]
  .map((m) => m[0].toLowerCase())
  .filter((c) => ['#0047ff', '#2f5bff', '#0033b8', '#3b82f6', '#e4ebff'].includes(c));
console.log(`old cobalt values remaining: ${remaining.length ? [...new Set(remaining)].join(', ') : 'none'}`);
