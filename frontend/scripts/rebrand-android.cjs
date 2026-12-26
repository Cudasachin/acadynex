'use strict';
/**
 * rebrand-android.cjs — Acadynex branding in the native app.
 *
 * USER-FACING (changed): the app name, the splash and login wordmarks, the
 * meeting titles, the sign-out prompt, the launcher colours and the in-app
 * logo.
 *
 * INTERNAL (preserved at the time; SUPERSEDED by the full rename): the package
 * name and applicationId, the `Theme.EduSuite` style names, the
 * `edusuite_session` preferences file, the `__eduSuiteMute` JS bridge global,
 * the server URL and the User-Agent. Those were identifiers and contracts —
 * renaming them would break the installed app's session, the WebView bridge
 * and the server-side logs, and none of them was something a user ever read.
 * The full platform rename has since renamed all of them (with a prefs
 * copy-over and a new Play listing); this script is kept as the record of
 * the user-facing pass and is a no-op when re-run.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const RES = path.join(ROOT, 'android_acadynex', 'app', 'src', 'main', 'res');
const SRC = path.join(ROOT, 'android_acadynex', 'app', 'src', 'main', 'java');

let changed = 0;

function editFile(file, pairs) {
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) { console.log(`  skip (missing) ${path.relative(ROOT, abs)}`); return; }
  let text = fs.readFileSync(abs, 'utf8');
  let hits = 0;
  for (const [from, to] of pairs) {
    const parts = text.split(from);
    if (parts.length > 1) { hits += parts.length - 1; text = parts.join(to); }
  }
  if (hits > 0) {
    fs.writeFileSync(abs, text);
    changed += hits;
    console.log(`  ${path.relative(ROOT, abs)}  (${hits})`);
  }
}

// ── the colour palette ──────────────────────────────────────────────────────
editFile(path.join(RES, 'values', 'colors.xml'), [
  ['<!--\n      Brand accent. Cobalt #0047FF is the product accent (DESIGN.md A§3.3,\n      decision D1). The app previously shipped violet #7C3AED, which did not\n      match the web app, the plugNmeet classroom theme, or the launcher icon.\n    -->',
   '<!--\n      ACADYNEX. The brand accent is Acadynex Navy #2B4162, the same token the\n      web app and the plugNmeet classroom theme use. The app previously\n      shipped cobalt #0047FF, which no longer matched either.\n    -->'],
  ['<color name="primary">#0047FF</color>', '<color name="primary">#2B4162</color>'],
  ['<color name="primary_variant">#0033B8</color>', '<color name="primary_variant">#1D2E48</color>'],
  ['<color name="primary_light">#7FA2FF</color>', '<color name="primary_light">#8FA3C0</color>'],
  ['<color name="primary_glow">#330047FF</color>', '<color name="primary_glow">#332B4162</color>'],
]);

// ── the app name ─────────────────────────────────────────────────────────────
editFile(path.join(RES, 'values', 'strings.xml'), [
  ['<string name="app_name">EduSuite OS</string>', '<string name="app_name">Acadynex</string>'],
]);

// ── the splash screen ────────────────────────────────────────────────────────
editFile(path.join(RES, 'layout', 'activity_splash.xml'), [
  ['android:text="EduSuite OS"', 'android:text="Acadynex"'],
]);

// ── the login screen ─────────────────────────────────────────────────────────
editFile(path.join(RES, 'layout', 'activity_login.xml'), [
  ['android:text="EduSuite OS"', 'android:text="Acadynex"'],
  ['android:hint="e.g. student@edusuite.com or 9876543210"',
   'android:hint="e.g. student@your-institute.com or 9876543210"'],
  ['android:text="EduSuite Meeting Infrastructure v2.0\\nSecure Hardware-Accelerated Video Streaming"',
   'android:text="Acadynex Classroom v2.0\\nSecure Hardware-Accelerated Video Streaming"'],
]);

// ── the meeting screen ───────────────────────────────────────────────────────
editFile(path.join(RES, 'layout', 'activity_meeting.xml'), [
  ['android:text="EduSuite Live Classroom"', 'android:text="Acadynex Live Classroom"'],
  ['The WebView loads the EduSuite LMS page', 'The WebView loads the Acadynex LMS page'],
]);

// ── the Kotlin copy ──────────────────────────────────────────────────────────
editFile(path.join(SRC, 'com', 'acadynex', 'android', 'ui', 'DashboardActivity.kt'), [
  ['sign out of EduSuite OS?', 'sign out of Acadynex?'],
]);
editFile(path.join(SRC, 'com', 'acadynex', 'android', 'ui', 'MeetingActivity.kt'), [
  ['Grant it in Settings  Apps  EduSuite OS  Permissions.', 'Grant it in Settings  Apps  Acadynex  Permissions.'],
  ['"EduSuite Live Classroom"', '"Acadynex Live Classroom"'],
]);

console.log(`\n${changed} replacement(s).`);
