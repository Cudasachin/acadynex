#!/usr/bin/env node
'use strict';
/**
 * verify-acadynex.cjs — copy-level brand guard for the Acadynex platform.
 *
 * Run from anywhere:  node Acadynex/scripts/verify-acadynex.cjs
 *
 * It checks three things the brand layer can regress silently:
 *   1. The shipped artwork IS the supplied Acadynex artwork (path data compared
 *      against Brand_design/Asset 2 / Asset 4 — not a lookalike).
 *   2. The brand layer is Acadynex, not the later monochrome charcoal identity
 *      (palette, typography, logos, metadata, classroom, backend, Android).
 *   3. No previous-brand name, artwork or parent-company reference remains.
 *
 * Exits 0 when everything passes, 1 otherwise. No dependencies.
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const failures = [];
const passes = [];
// Spelled as fragments so this guard itself never carries the retired names
// that the repository must be free of.
const RETIRED_BRAND = ['menty', 'nex'].join('');
const RETIRED_RE = new RegExp(RETIRED_BRAND, 'i');
const OLD_PARENT = ['hyper', 'codex'].join('');
const OLD_PARENT_RE = new RegExp(OLD_PARENT, 'i');

function ok(label, cond, detail = '') {
  if (cond) passes.push(label);
  else failures.push(`${label}${detail ? ` — ${detail}` : ''}`);
}
function read(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}
function exists(rel) {
  return fs.existsSync(path.join(ROOT, rel));
}

// ── 0. supplied pack is intact ──────────────────────────────────────────────
for (const f of [
  'Brand_design/Acadynex brand design.pdf',
  'Brand_design/Asset 2acadynexlogo.svg',
  'Brand_design/Asset 3acadynexlogo.svg',
  'Brand_design/Asset 4acadynexlogo.svg',
  'Brand_design/Asset 5acadynexlogo.png',
  'Brand_design/glyphs.json',
]) {
  ok(`supplied pack: ${f}`, exists(f));
}

// ── 1. shipped art == supplied art ──────────────────────────────────────────
const pathsOf = (svg) => [...svg.matchAll(/<path[^>]*\sd="([^"]+)"/g)].map((m) => m[1].replace(/\s+/g, ' ').trim());
const pathTokens = (d) => d.match(/[A-Za-z]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) || [];
// The supplied navy/light assets round a few coordinates slightly differently;
// compare path geometry numerically (1e-6) rather than as byte strings.
function samePath(a, b) {
  const ta = pathTokens(a);
  const tb = pathTokens(b);
  if (ta.length !== tb.length) return false;
  return ta.every((t, i) => t === tb[i] || Math.abs(Number(t) - Number(tb[i])) < 1e-6);
}
const covers = (have, want) => want.every((d) => have.some((x) => samePath(d, x)));

const asset2Paths = pathsOf(read('Brand_design/Asset 2acadynexlogo.svg'));
const asset3Paths = pathsOf(read('Brand_design/Asset 3acadynexlogo.svg'));
const asset4Paths = pathsOf(read('Brand_design/Asset 4acadynexlogo.svg'));
ok('supplied Asset 2 has 3 mark paths', asset2Paths.length === 3, `got ${asset2Paths.length}`);
ok('supplied Asset 3 has 3 mark paths', asset3Paths.length === 3, `got ${asset3Paths.length}`);
ok('supplied Asset 4 has the 3 mark paths', asset4Paths.length >= 3, `got ${asset4Paths.length}`);

for (const [f, ref] of [
  ['frontend/public/brand/acadynex-mark-navy.svg', asset2Paths],
  ['frontend/public/brand/acadynex-appicon.svg', asset2Paths],
  ['frontend/public/favicon.svg', asset2Paths],
  ['frontend/public/brand/acadynex-mark-light.svg', asset3Paths],
]) {
  const paths = pathsOf(read(f));
  ok(`supplied mark paths in ${f}`, covers(paths, ref), `found ${paths.length} path(s)`);
}

for (const [f, fill] of [
  ['frontend/public/brand/acadynex-lockup-navy.svg', '#2b4162'],
  ['frontend/public/brand/acadynex-lockup-light.svg', '#f5f0f6'],
]) {
  const svg = read(f);
  const paths = pathsOf(svg);
  ok(`lockup mark paths in ${f}`, covers(paths, asset4Paths));
  ok(`lockup fill ${fill} in ${f}`, svg.toLowerCase().includes(fill));
  ok(`lockup viewBox in ${f}`, svg.includes('0 0 1831.28 398.49'));
}

// inline loader mark (frontend/src/brand/markPath.js) must carry the same paths
const markPath = read('frontend/src/brand/markPath.js');
ok('loader mark paths match Asset 2', asset2Paths.every((d) => markPath.includes(d)));

for (const f of [
  'frontend/public/brand/acadynex-mark-navy.png',
  'frontend/public/brand/acadynex-mark-light.png',
  'frontend/public/brand/acadynex-lockup-light.png',
  'frontend/public/apple-touch-icon.png',
  'frontend/public/logo.png',
  'frontend/public/icons/icon-192.png',
  'frontend/public/brand/exports/acadynex-og-social-primary-navy-2400x1260.png',
  'frontend/public/brand/exports/acadynex-appicon-primary-navy-512.png',
  'frontend/public/brand/motion/acadynex-logo-sting-navy.html',
  'frontend/public/brand/motion/acadynex-logo-sting-transparent.html',
  'frontend/public/motion_graphics_assets/00_brand_identity/acadynex-mark-navy.svg',
  'frontend/public/motion_graphics_assets/00_brand_identity/acadynex-appicon.svg',
]) {
  ok(`brand asset present: ${f}`, exists(f));
}

// ── 2. palette / typography / metadata ──────────────────────────────────────
const css = read('frontend/src/index.css');
ok('index.css: brand #2B4162', /--brand:\s*#2B4162/i.test(css));
ok('index.css: light accent #2B4162', /--acc:\s*#2B4162/i.test(css));
ok('index.css: dark accent #A9BFE2', /--acc:\s*#A9BFE2/i.test(css));
ok('index.css: brand light #F5F0F6', /--brand-light:\s*#F5F0F6/i.test(css));
ok('index.css: Neulis Sans first', /--font-sans:\s*'Neulis Sans',\s*'Inter'/.test(css));
ok('index.css: no TT Commons Pro', !/TT Commons/i.test(css));
ok('index.css: no previous-brand Ink token', !new RegExp(RETIRED_BRAND + ' Ink', 'i').test(css));

const tw = read('frontend/tailwind.config.js');
ok('tailwind: Neulis Sans stack', /'Neulis Sans'/.test(tw));
ok('tailwind: no TT Commons', !/TT Commons/i.test(tw));
ok('tailwind: accent 500 navy', /500:\s*"#2B4162"/i.test(tw));

ok('fonts: tt-commons-pro removed', !exists('frontend/public/fonts/tt-commons-pro'));
ok('fonts: Inter self-hosted', exists('frontend/public/fonts/inter-v12-latin-regular.woff2'));

const html = read('frontend/index.html');
ok('index.html: Acadynex title', /<title>Acadynex:/.test(html));
ok('index.html: no TT Commons preload', !/tt-commons-pro/i.test(html));
ok('index.html: OG export exists', (() => {
  const m = html.match(/og:image" content="\/([^"]+)"/);
  return !!m && exists(`frontend/public/${m[1]}`);
})());
ok('index.html: theme-color #2B4162', html.includes('#2B4162'));
ok('index.html: Inter preloads', html.includes('/fonts/inter-v12-latin-regular.woff2'));

const manifest = JSON.parse(read('frontend/public/manifest.webmanifest'));
ok('manifest: name Acadynex', manifest.name.startsWith('Acadynex'));
ok('manifest: theme #2B4162', manifest.theme_color.toLowerCase() === '#2b4162');
ok('manifest: icons exist', manifest.icons.every((i) => exists(`frontend/public/${i.src.replace(/^\//, '')}`)));

const logo = read('frontend/src/components/Logo.jsx');
ok('Logo.jsx: Acadynex mark files', logo.includes('/brand/acadynex-mark-navy.svg') && logo.includes('/brand/acadynex-mark-light.svg'));
ok('Logo.jsx: Acadynex lockup files', logo.includes('/brand/acadynex-lockup-navy.svg') && logo.includes('/brand/acadynex-lockup-light.svg'));
ok('Logo.jsx: supplied dimensions', logo.includes('604.4') && logo.includes('398.49') && logo.includes('1831.28'));

// ── 3. classroom / email / backend brand ────────────────────────────────────
const adapter = read('backend/src/services/plugnmeetAdapter.js');
ok('plugnmeet: light accent #2B4162', adapter.includes("primary_color: '#2B4162'"));
ok('plugnmeet: dark accent #A9BFE2', adapter.includes("dark_primary_color: '#A9BFE2'"));
ok('plugnmeet: Acadynex logos', adapter.includes('acadynex-mark-light.svg') && adapter.includes('acadynex-mark-navy.svg'));

const layout = read('backend/src/email/templates/_layout.js');
ok('email: Acadynex lockup', layout.includes('acadynex-lockup-light.png'));
ok('email: navy accent', layout.includes('#2B4162') || layout.includes('#2b4162'));
ok('email: portal default Acadynex', layout.includes("'Acadynex'"));

const brandService = read('backend/src/services/brandService.js');
ok('brandService: default Acadynex', brandService.includes("'Acadynex'"));
ok('brandService: verify prefix acadynex', brandService.includes("'_acadynex-verify'"));
ok('brandService: no duplicate legacy verify prefix', !brandService.includes("LEGACY_VERIFY_PREFIX = '_acadynex-verify'"));

const seedJs = read('backend/src/seeds/seed_demo_data.js');
ok('seeds: @acadynex.com accounts', seedJs.includes('@acadynex.com'));
ok('seeds: no previous-brand email domain', !seedJs.includes('@' + RETIRED_BRAND + '.com'));

// ── 4. Android ──────────────────────────────────────────────────────────────
const gradle = read('android_acadynex/app/build.gradle.kts');
ok('android: namespace com.acadynex.android', gradle.includes('namespace = "com.acadynex.android"'));
ok('android: applicationId com.acadynex.android', gradle.includes('applicationId = "com.acadynex.android"'));
ok('android: label Acadynex', /<string name="app_name">Acadynex<\/string>/.test(read('android_acadynex/app/src/main/res/values/strings.xml')));
ok('android: navy colour', /#2B4162/i.test(read('android_acadynex/app/src/main/res/values/colors.xml')));
ok('android: launcher foreground is supplied mark + light fill', (() => {
  const xml = read('android_acadynex/app/src/main/res/drawable/ic_launcher_foreground.xml');
  const asset3 = pathsOf(read('Brand_design/Asset 3acadynexlogo.svg'));
  return asset3.every((d) => xml.replace(/\s+/g, ' ').includes(d)) && /#F5F0F6/i.test(xml);
})());
ok('android: launcher background navy', /#2B4162/i.test(read('android_acadynex/app/src/main/res/drawable/ic_launcher_background.xml')));

// ── 5. previous-brand residue scan ──────────────────────────────────────────
// `infrastructure/plugnmeet/client/dist` is the TRACKED classroom client build
// and must be scanned; only the LMS's local `frontend/dist` output is skipped.
const SKIP_DIRS = new Set(['node_modules', '.git', 'build', '.gradle', '.kotlin', '.idea']);
let hits = 0;
const offenders = [];
const hyperOffenders = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      const drel = path.relative(ROOT, path.join(dir, e.name)).split(path.sep).join('/');
      if (SKIP_DIRS.has(e.name) || (e.name === 'dist' && drel === 'frontend/dist')) continue;
      if (RETIRED_RE.test(e.name)) offenders.push(`path: ${path.relative(ROOT, path.join(dir, e.name))}`);
      walk(path.join(dir, e.name));
    } else {
      if (RETIRED_RE.test(e.name)) offenders.push(`path: ${path.relative(ROOT, path.join(dir, e.name))}`);
      const p = path.join(dir, e.name);
      const buf = fs.readFileSync(p);
      if (buf.includes(0)) continue;
      const s = buf.toString('utf8');
      const rel = path.relative(ROOT, p).split(path.sep).join('/');
      // Acadynex belongs to VITA-M; the retired parent-company name must not
      // survive anywhere in the repository.
      if (OLD_PARENT_RE.test(s)) hyperOffenders.push(rel);
      if (RETIRED_RE.test(s)) {
        hits += 1;
        offenders.push(`text: ${rel}`);
      }
    }
  }
})(ROOT);

ok('no previous-brand file names in the repository', !offenders.some((x) => x.startsWith('path:')));
ok('no previous-brand text in the repository', hits === 0, offenders.filter((x) => x.startsWith('text:')).slice(0, 8).join(', '));
ok('no retired parent-company references (VITA-M only)', hyperOffenders.length === 0, hyperOffenders.slice(0, 8).join(', '));

// ── company / contact layer is VITA-M ───────────────────────────────────────
const contactFiles = [
  'frontend/src/components/landing/SiteFooter.jsx',
  'frontend/src/components/Navbar.jsx',
  'frontend/src/components/DemoRequestModal.jsx',
  'frontend/src/components/landing/ProgramModal.jsx',
  'frontend/src/components/landing/FaqSection.jsx',
  'frontend/src/components/landing/FinalCta.jsx',
  'frontend/src/components/landing/OwnershipSection.jsx',
  'frontend/src/pages/LoginPage.jsx',
];
const contactText = contactFiles.map(read).join('\n');
ok('contact: business@vita-m.com present', contactText.includes('business@vita-m.com'));
ok('contact: https://vita-m.com present', contactText.includes('https://vita-m.com'));
ok('contact: VITA-M name present', contactText.includes('VITA-M'));
ok('contact: no retired parent-company name in frontend src', !OLD_PARENT_RE.test(contactText));
ok('dist: VITA-M contact shipped', (() => {
  const dir = path.join(ROOT, 'frontend/dist/assets');
  if (!fs.existsSync(dir)) return true; // dist is a build artefact and may be absent
  const chunks = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  return chunks.includes('business@vita-m.com') && chunks.includes('https://vita-m.com') && !OLD_PARENT_RE.test(chunks);
})());

// ── 6. live classroom (plugNmeet stack) ─────────────────────────────────────
for (const f of [
  'docker-compose.yml',
  'infrastructure/plugnmeet/docker-compose.yml',
  'infrastructure/plugnmeet/config.yaml',
  'infrastructure/plugnmeet/config.local.yaml',
  'infrastructure/plugnmeet/livekit.yaml',
  'infrastructure/plugnmeet/nats-server.conf',
  'infrastructure/plugnmeet/recorder-config.yaml',
  'infrastructure/plugnmeet/recorder-config.local.yaml',
  'infrastructure/plugnmeet/sql/install.sql',
  'infrastructure/plugnmeet/client/dist/index.html',
  'infrastructure/plugnmeet/client/src/index.html',
  'infrastructure/plugnmeet/client/local/config.js',
  'infrastructure/plugnmeet/probe-join.sh',
  'infrastructure/plugnmeet/localproxy.py',
  'infrastructure/plugNmeet-recorder/docker-build/Dockerfile.local',
  'coturn/turnserver.conf',
  'coturn/turnserver.conf.example',
  'docs/operations/local-docker-stack.md',
  'server-scripts/bootstrap-classroom-configs.sh',
  'server-scripts/rotate-plugnmeet-secret.sh',
  'server-scripts/rotate-nats-keys.sh',
  'server-scripts/verify-classroom-sync.sh',
]) {
  ok(`live class: ${f}`, exists(f));
}

const rootCompose = read('docker-compose.yml');
ok('compose: project name acadynex', /^name:\s*acadynex\s*$/m.test(rootCompose));
ok('compose: includes the classroom stack', rootCompose.includes('infrastructure/plugnmeet/docker-compose.yml'));
ok('compose: Acadynex LMS image/container names', rootCompose.includes('image: acadynex/backend:local') && rootCompose.includes('container_name: acadynex-backend'));
ok('compose: isolated acadynex_* volumes', rootCompose.includes('name: acadynex_pgdata') && !rootCompose.includes('edusuite_'));
const roomCompose = read('infrastructure/plugnmeet/docker-compose.yml');
ok('compose: classroom volumes + coturn', roomCompose.includes('name: acadynex_nats-data') && roomCompose.includes('container_name: acadynex-coturn'));

const clientSrcHtml = read('infrastructure/plugnmeet/client/src/index.html');
const clientDistHtml = read('infrastructure/plugnmeet/client/dist/index.html');
ok('live client: Acadynex title (src + dist)', clientSrcHtml.includes('Acadynex Classroom') && clientDistHtml.includes('Acadynex Classroom'));
const clientCfg = read('infrastructure/plugnmeet/client/dist/assets/config.js');
ok('live client: Acadynex logo URLs', clientCfg.includes('acadynex.vita-m.com/brand/acadynex-mark-navy.svg') && clientCfg.includes('acadynex.vita-m.com/brand/acadynex-mark-light.svg'));
ok('live client: Navy default palette', clientCfg.includes('#2B4162') && clientCfg.includes('#A9BFE2'));
ok('live client: emits Acadynex events', read('infrastructure/plugnmeet/client/src/components/header/index.tsx').includes("'acadynex:open-poll'") && read('infrastructure/plugnmeet/client/src/helpers/nats/ConnectNats.ts').includes("'acadynex:meeting-left'"));
const meetingJsx = read('frontend/src/features/meeting/AcadynexMeetingRoom.jsx');
ok('LMS: meeting room suffixed legacy event matching', meetingJsx.includes("eventName === 'meeting-left'") && meetingJsx.includes("eventName === 'open-poll'"));

const roomCfg = read('infrastructure/plugnmeet/config.local.yaml');
ok('live config: Acadynex API key', roomCfg.includes('ACADYNEX_PLUGNMEET_KEY'));
ok('live config: production host', read('infrastructure/plugnmeet/config.yaml').includes('acadynex.vita-m.com'));
ok('live config: Acadynex LiveKit key', read('infrastructure/plugnmeet/livekit.yaml').includes('ACADYNEX_LIVEKIT_KEY'));
ok('live config: recorder id + host', read('infrastructure/plugnmeet/recorder-config.yaml').includes('acadynex_recorder_01') && read('infrastructure/plugnmeet/recorder-config.yaml').includes('acadynex.vita-m.com'));
ok('coturn: Acadynex realm', /^realm=acadynex\.vita-m\.com$/m.test(read('coturn/turnserver.conf')));
ok('env template: classroom defaults', read('.env.example').includes('ACADYNEX_PLUGNMEET_KEY') && read('.env.example').includes('PLUGNMEET_CLIENT_URL'));

// ── report ──────────────────────────────────────────────────────────────────
console.log(`\nAcadynex brand verification — ${passes.length} passed, ${failures.length} failed`);
if (failures.length) {
  console.log('\nFAILURES:');
  for (const f of failures) console.log(`  ✗ ${f}`);
  process.exit(1);
}
console.log('\n✅ Acadynex copy verified: supplied artwork, identity, brand defaults and name sweep all consistent.\n');
