#!/usr/bin/env node
/**
 * android-static-check.mjs — verifies the Android sources without a toolchain.
 *
 * No Android SDK or Gradle distribution is available in this environment, so
 * the APK cannot be built here. This script covers the classes of mistake that
 * would otherwise only surface at COMPILE time (a missing view-binding id is a
 * compile error, not a runtime one):
 *
 *   1. every `binding.<id>` referenced in Kotlin exists in the bound layout
 *   2. every `R.string.<name>` / `R.drawable.<name>` / `R.id.<name>` /
 *      `R.color.<name>` / `R.style.<name>` referenced in Kotlin exists
 *   3. every layout referenced from XML exists
 *   4. every activity declared in the manifest exists as a class
 *   5. every permission used in the manifest is a real Android permission
 *   6. only the intended components are exported
 *   7. the Gradle file references project files that exist, and enables
 *      buildConfig (ApiClient uses BuildConfig.DEBUG)
 *   8. every Kotlin file is brace/paren balanced (a real compile error)
 *   9. Acadynex identity: no old-brand strings or paths, Kotlin package
 *      declarations match their com/acadynex paths and the namespace, the
 *      default server/session names, palette, manifest theme/label, and
 *      launcher assets that match the supplied Brand_design SVG.
 *
 * Run: node scripts/android-static-check.mjs
 */

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const APP = join(ROOT, 'app/src/main');
const RES = join(APP, 'res');
const GRADLE_PATH = join(ROOT, 'app/build.gradle.kts');

/**
 * Normalise a path to forward slashes.
 *
 * The resource scanner below matches path SEGMENTS (`/layout`, `/values/`) and
 * slices on them. On Windows `path.join` produces backslashes, so every one of
 * those matches failed and the scanner reported every view-binding id as
 * missing — 80 false problems that have nothing to do with the app. The
 * scanner has to be platform-agnostic.
 */
const posix = (p) => (sep === '/' ? p : p.split(sep).join('/'));

const problems = [];
const notes = [];
const fail = (m) => problems.push(m);
const ok = (m) => notes.push(m);

const read = (p) => readFileSync(p, 'utf8');

/**
 * Remove Kotlin comments and string literals in ONE pass.
 *
 * A regex approach cannot do this: `//` appears inside string literals (every
 * "https://..."), and `'` appears inside comments (the teacher's ...), so
 * either order mis-parses real code and the brace/paren balance comes out
 * wrong — which is exactly the false positive this scanner had to fix.
 */
function stripKotlin(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  const TRIPLE = '"' + '"' + '"';
  while (i < n) {
    const c = src[i];
    const c2 = src.substr(i, 2);

    if (c2 === '/*') {
      const end = src.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      out += ' ';
      continue;
    }
    if (c2 === '//') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (src.startsWith(TRIPLE, i)) {
      const end = src.indexOf(TRIPLE, i + 3);
      i = end === -1 ? n : end + 3;
      out += '""';
      continue;
    }
    if (c === '"') {
      i++;
      while (i < n) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '"') { i++; break; }
        i++;
      }
      out += '""';
      continue;
    }
    if (c === "'") {
      const m = /^'(\\.|[^'\\])'/.exec(src.slice(i));
      if (m) { out += "''"; i += m[0].length; continue; }
    }
    out += c;
    i++;
  }
  return out;
}

function walk(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const APP_PACKAGE = (existsSync(GRADLE_PATH)
  ? (read(GRADLE_PATH).match(/namespace\s*=\s*"([\w.]+)"/) || [])[1]
  : null) || 'com.acadynex.android';

const kotlinFiles = walk(join(APP, 'java'));
const resFiles = walk(RES);
const layoutFiles = resFiles.filter((f) => posix(f).includes('/layout'));
const valueFiles = resFiles.filter((f) => /\/(values|values-\w+)\//.test(posix(f)) && f.endsWith('.xml'));

// ── resource inventory ─────────────────────────────────────────────────────
const resIds = {
  string: new Set(), drawable: new Set(), id: new Set(), color: new Set(),
  style: new Set(), mipmap: new Set(), layout: new Set(), array: new Set(),
  dimen: new Set(), bool: new Set(), integer: new Set(),
};
const layoutsByName = new Set();

for (const f of valueFiles) {
  const src = read(f);
  for (const m of src.matchAll(/<(string|color|style|dimen|bool|integer|array|string-array)\s+name="([^"]+)"/g)) {
    const type = m[1] === 'string-array' ? 'array' : m[1];
    if (resIds[type]) resIds[type].add(m[2]);
  }
  for (const m of src.matchAll(/<item\s+type="(\w+)"\s+name="([^"]+)"/g)) {
    if (resIds[m[1]]) resIds[m[1]].add(m[2]);
  }
}
for (const f of resFiles) {
  const p = posix(f);
  const dir = p.slice(0, p.lastIndexOf('/'));
  const type = dir.split('/').pop();
  const name = p.slice(p.lastIndexOf('/') + 1).replace(/\.xml$/, '');
  if (type === 'layout') { resIds.layout.add(name); layoutsByName.add(name); }
  if (resIds[type]) resIds[type].add(name);
}
for (const f of layoutFiles) {
  for (const m of read(f).matchAll(/@\+id\/(\w+)/g)) resIds.id.add(m[1]);
}

// ── view-binding ids per layout ────────────────────────────────────────────
const bindingIdsByLayout = new Map();
for (const f of layoutFiles) {
  const p = posix(f);
  const name = p.slice(p.lastIndexOf('/') + 1).replace(/\.xml$/, '');
  const ids = new Set();
  for (const m of read(f).matchAll(/@\+id\/(\w+)/g)) ids.add(m[1]);
  bindingIdsByLayout.set(name, ids);
}

// ── 1 & 2. Kotlin references ────────────────────────────────────────────────
let bindingRefs = 0;
let resRefs = 0;

for (const file of kotlinFiles) {
  const rel = file.replace(ROOT + '/', '');
  const src = read(file);

  // 1a. binding.<id>
  const layoutNames = new Set();
  for (const m of src.matchAll(/setContentView\(R\.layout\.(\w+)\)/g)) layoutNames.add(m[1]);
  for (const m of src.matchAll(/\b(\w+Binding)\.inflate\(/g)) {
    const camel = m[1].replace(/Binding$/, '');
    const snake = camel.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
    if (bindingIdsByLayout.has(snake)) layoutNames.add(snake);
    else fail(`${rel}: ${m[1]} does not match any layout (looked for ${snake}.xml)`);
  }
  const known = new Set();
  for (const ln of layoutNames) for (const id of bindingIdsByLayout.get(ln) || []) known.add(id);

  for (const m of src.matchAll(/(?<!::)\bbinding\.(\w+)/g)) {
    bindingRefs++;
    if (m[1] === 'root') continue; // implicit on every ViewBinding
    if (!known.has(m[1])) {
      fail(`${rel}: binding.${m[1]} is not an id in ${[...layoutNames].join('/') || '(any layout)'}`);
    }
  }

  // 1b. R.<type>.<name>
  for (const m of src.matchAll(/\bR\.(\w+)\.(\w+)/g)) {
    const [, type, name] = m;
    resRefs++;
    if (type === 'layout') {
      if (!layoutsByName.has(name)) fail(`${rel}: R.layout.${name} does not exist`);
    } else if (resIds[type]) {
      if (!resIds[type].has(name)) fail(`${rel}: R.${type}.${name} does not exist`);
    } else {
      fail(`${rel}: R.${type}.${name} — unknown resource type '${type}'`);
    }
  }

  // 1c. balance
  const stripped = stripKotlin(src);
  for (const [o, c] of [['(', ')'], ['[', ']'], ['{', '}']]) {
    const a = stripped.split(o).length - 1;
    const b = stripped.split(c).length - 1;
    if (a !== b) fail(`${rel}: unbalanced ${o}${c} (${a} vs ${b})`);
  }
}

// ── 3. layout references from XML ──────────────────────────────────────────
for (const f of valueFiles) {
  for (const m of read(f).matchAll(/@layout\/(\w+)/g)) {
    if (!layoutsByName.has(m[1])) fail(`${f.replace(ROOT + '/', '')}: @layout/${m[1]} does not exist`);
  }
}

// ── 4, 5, 6. the manifest ──────────────────────────────────────────────────
const KNOWN_PERMISSIONS = new Set([
  'android.permission.INTERNET', 'android.permission.ACCESS_NETWORK_STATE',
  'android.permission.ACCESS_WIFI_STATE', 'android.permission.RECORD_AUDIO',
  'android.permission.CAMERA', 'android.permission.MODIFY_AUDIO_SETTINGS',
  'android.permission.POST_NOTIFICATIONS', 'android.permission.WAKE_LOCK',
  'android.permission.FOREGROUND_SERVICE',
  'android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION',
  'android.permission.READ_MEDIA_VIDEO', 'android.permission.READ_MEDIA_IMAGES',
  'android.permission.READ_EXTERNAL_STORAGE', 'android.permission.WRITE_EXTERNAL_STORAGE',
  'android.permission.VIBRATE', 'android.permission.RECEIVE_BOOT_COMPLETED',
]);

const manifestPath = join(APP, 'AndroidManifest.xml');
if (!existsSync(manifestPath)) {
  fail('AndroidManifest.xml is missing');
} else {
  const manifest = read(manifestPath);

  for (const m of manifest.matchAll(/android:name="([\w.]+)"/g)) {
    const name = m[1];
    if (name.startsWith('android.') || name.includes('${')) continue;
    const cls = name.startsWith('.')
      ? join(APP, 'java', APP_PACKAGE.replace(/\./g, '/'), name.slice(1).replace(/\./g, '/') + '.kt')
      : kotlinFiles.find((f) => f.endsWith('/' + name.split('.').pop() + '.kt'));
    if (!cls || !existsSync(cls)) fail(`AndroidManifest.xml: '${name}' has no matching Kotlin class`);
  }

  for (const m of manifest.matchAll(/uses-permission[^>]*android:name="([^"]+)"/g)) {
    if (!KNOWN_PERMISSIONS.has(m[1])) {
      fail(`AndroidManifest.xml: '${m[1]}' is not a known Android permission`);
    }
  }

  const exported = [...manifest.matchAll(/<activity[\s\S]*?<\/activity>/g)]
    .filter((b) => /android:exported="true"/.test(b[0]))
    .map((b) => (b[0].match(/android:name="([^"]+)"/) || [])[1]);
  ok(`manifest exported components: ${exported.join(', ') || '(none)'}`);
  for (const e of exported) {
    if (!/SplashActivity|LoginActivity/.test(e || '')) {
      fail(`AndroidManifest.xml: '${e}' is exported — only the launcher/splash should be`);
    }
  }
}

// ── 7. the Gradle file ─────────────────────────────────────────────────────
if (!existsSync(GRADLE_PATH)) {
  fail('app/build.gradle.kts is missing');
} else {
  const g = read(GRADLE_PATH);
  // Only the PROJECT proguard file is checked. `getDefaultProguardFile("…")`
  // names a file that ships with the Android SDK, not with the project, so that
  // call is excluded.
  const withoutSdkDefaults = g.replace(/getDefaultProguardFile\([^)]*\)/g, 'getDefaultProguardFile()');
  for (const m of withoutSdkDefaults.matchAll(/"(proguard[^"\n]*)"/g)) {
    if (!existsSync(join(ROOT, 'app', m[1]))) fail(`build.gradle.kts references ${m[1]}, which does not exist`);
  }
  if (!/namespace\s*=/.test(g)) fail('build.gradle.kts has no namespace');
  if (!/applicationId\s*=/.test(g)) fail('build.gradle.kts has no applicationId');
  if (!/buildConfig\s*=\s*true/.test(g)) {
    fail('build.gradle.kts does not enable buildConfig — ApiClient uses BuildConfig.DEBUG');
  }
  if (!/viewBinding\s*=\s*true/.test(g)) {
    fail('build.gradle.kts does not enable viewBinding — the Activities use ViewBinding');
  }
}

// ── 8. Acadynex identity ────────────────────────────────────────────────────
const identityStart = problems.length;
const NAMESPACE = 'com.acadynex.android';
const NAVY = '#2B4162';
const LIGHT = '#F5F0F6';

// 8a. No previous-brand identifiers in file names or text content. The pattern
// is assembled so this scanner does not match itself.
const OLD_BRAND = new RegExp(['men', 'tynex'].join(''), 'i');
const BINARY_EXT = /\.(png|jpe?g|webp|gif|jar|keystore|jks|so|dex|apk|aab|zip)$/i;
const textFiles = walk(ROOT).filter(
  (f) => !posix(f).includes('/build/') && !posix(f).includes('/.gradle/') && !BINARY_EXT.test(f)
);
let oldBrandHits = 0;
for (const f of walk(ROOT)) {
  if (posix(f).includes('/build/') || posix(f).includes('/.gradle/')) continue;
  const rel = posix(f).slice(posix(ROOT).length + 1);
  if (OLD_BRAND.test(rel)) {
    oldBrandHits++;
    fail(`${rel}: file name still contains the old brand`);
  }
}
for (const f of textFiles) {
  const rel = posix(f).slice(posix(ROOT).length + 1);
  const src = read(f);
  const hit = src.search(OLD_BRAND);
  if (hit !== -1) {
    oldBrandHits++;
    fail(`${rel}:${src.slice(0, hit).split('\n').length}: text still contains the old brand`);
  }
}
if (oldBrandHits === 0) {
  ok(`old-brand scan: ${textFiles.length} text files and every path name, 0 hits`);
}

// 8b. Every Kotlin package declaration matches where the file actually lives.
// The global rename moved the directories but not the `package` lines; the
// build would fail on the first import without this check.
const javaRoot = posix(join(APP, 'java')) + '/';
let packageMismatch = 0;
for (const file of kotlinFiles) {
  const rel = posix(file).slice(javaRoot.length);
  const expected = rel.slice(0, rel.lastIndexOf('/')).replace(/\//g, '.');
  const m = read(file).match(/^\s*package\s+([\w.]+)/m);
  if (!m || m[1] !== expected) {
    packageMismatch++;
    fail(`${rel}: package declaration ${m ? `'${m[1]}'` : '(missing)'} does not match its path (${expected})`);
  }
}
const appGradle = read(GRADLE_PATH);
const appId = (appGradle.match(/applicationId\s*=\s*"([\w.]+)"/) || [])[1];
if (APP_PACKAGE !== NAMESPACE) fail(`namespace is '${APP_PACKAGE}', expected '${NAMESPACE}'`);
if (appId !== NAMESPACE) fail(`applicationId is '${appId || '(missing)'}', expected '${NAMESPACE}'`);
if (packageMismatch === 0 && APP_PACKAGE === NAMESPACE && appId === NAMESPACE) {
  ok(`Kotlin packages: ${kotlinFiles.length} files match com/acadynex paths; namespace + applicationId = ${NAMESPACE}`);
}

// 8c. Server host, session keys and User-Agent carry the new brand.
const sessionSrc = read(join(APP, 'java/com/acadynex/android/storage/SessionManager.kt'));
if (!/DEFAULT_SERVER_URL\s*=\s*"https:\/\/acadynex\.vita-m\.com"/.test(sessionSrc)) {
  fail('SessionManager.kt: DEFAULT_SERVER_URL is not https://acadynex.vita-m.com');
}
if (!/PREFS_NAME\s*=\s*"acadynex_session"/.test(sessionSrc)
  || !/ENCRYPTED_PREFS_NAME\s*=\s*"acadynex_session_enc"/.test(sessionSrc)) {
  fail('SessionManager.kt: session prefs are not acadynex_session / acadynex_session_enc');
}
const loginLayout = read(join(RES, 'layout/activity_login.xml'));
if (!loginLayout.includes('https://acadynex.vita-m.com')) {
  fail('activity_login.xml: server URL default is not https://acadynex.vita-m.com');
}
const apiClientSrc = read(join(APP, 'java/com/acadynex/android/api/ApiClient.kt'));
if (!apiClientSrc.includes('Acadynex-Android-Native/2.0')) {
  fail('ApiClient.kt: User-Agent is not Acadynex-Android-Native/2.0');
}
ok('server/session identity: acadynex.vita-m.com, acadynex_session(_enc), Acadynex-Android-Native/2.0');

// 8d. Palette, label and theme carry Acadynex Navy / Light, not the old ramp.
const colorsSrc = read(join(RES, 'values/colors.xml'));
if (!new RegExp(NAVY, 'i').test(colorsSrc)) fail(`colors.xml: missing Acadynex Navy ${NAVY}`);
if (!new RegExp(LIGHT, 'i').test(colorsSrc)) fail(`colors.xml: missing Acadynex Light ${LIGHT}`);
const resXml = resFiles.filter((f) => f.endsWith('.xml')).map(read).join('\n');
if (/#(?:7C3AED|6366F1|2E1065)\b/i.test(resXml)) {
  fail('resources: legacy purple accent (#7C3AED / #6366F1 / #2E1065) is still present');
}
const stringsSrc = read(join(RES, 'values/strings.xml'));
if (!/<string name="app_name">Acadynex<\/string>/.test(stringsSrc)) {
  fail('strings.xml: app_name is not "Acadynex"');
}
const manifestSrc = read(join(APP, 'AndroidManifest.xml'));
if (!/android:theme="@style\/Theme\.Acadynex"/.test(manifestSrc)) {
  fail('AndroidManifest.xml: application theme is not Theme.Acadynex');
}
if (!/android:icon="@mipmap\/ic_launcher"/.test(manifestSrc)) {
  fail('AndroidManifest.xml: android:icon should use @mipmap/ic_launcher (not the raw mark)');
}
if (!/android:roundIcon="@mipmap\/ic_launcher_round"/.test(manifestSrc)) {
  fail('AndroidManifest.xml: android:roundIcon should use @mipmap/ic_launcher_round');
}
ok(`brand identity: app_name + Theme.Acadynex + manifest icon; palette ${NAVY} / ${LIGHT}`);

// 8e. The launcher foreground is the supplied Acadynex mark, path for path.
const BRAND_SVG = join(ROOT, '..', 'Brand_design', 'Asset 3acadynexlogo.svg');
const fgFile = join(RES, 'drawable/ic_launcher_foreground.xml');
const bgFile = join(RES, 'drawable/ic_launcher_background.xml');
if (!existsSync(BRAND_SVG)) {
  fail(`Brand_design/Asset 3acadynexlogo.svg not found at ${BRAND_SVG}`);
} else if (!existsSync(fgFile)) {
  fail('drawable/ic_launcher_foreground.xml is missing');
} else {
  const svg = read(BRAND_SVG);
  const svgPaths = [...svg.matchAll(/<path\b[^>]*\sd="([^"]+)"/g)].map((m) => m[1]);
  const fg = read(fgFile);
  const fgPaths = [...fg.matchAll(/android:pathData="([^"]+)"/g)].map((m) => m[1]);
  const fgFills = [...fg.matchAll(/android:fillColor="([^"]+)"/g)].map((m) => m[1].toUpperCase());
  if (svgPaths.length !== 3) {
    fail(`Brand_design/Asset 3acadynexlogo.svg: expected 3 paths, got ${svgPaths.length}`);
  } else if (fgPaths.length !== 3) {
    fail(`ic_launcher_foreground.xml: expected 3 paths, got ${fgPaths.length}`);
  } else if (fgPaths.some((p, i) => p !== svgPaths[i])) {
    fail('ic_launcher_foreground.xml: path data differs from Brand_design/Asset 3acadynexlogo.svg');
  } else if (fgFills.length !== 3 || fgFills.some((c) => c !== LIGHT)) {
    fail(`ic_launcher_foreground.xml: fills are ${fgFills.join(', ')}; expected ${LIGHT} x3`);
  } else {
    ok('launcher foreground: 3/3 supplied mark paths byte-identical to Asset 3acadynexlogo.svg, fill #F5F0F6');
  }
}
if (!existsSync(bgFile)) {
  fail('drawable/ic_launcher_background.xml is missing');
} else {
  const bgFills = [...read(bgFile).matchAll(/android:fillColor="([^"]+)"/g)].map((m) => m[1].toUpperCase());
  if (bgFills.length !== 1 || bgFills[0] !== NAVY) {
    fail(`ic_launcher_background.xml: fills are ${bgFills.join(', ')}; expected ${NAVY}`);
  } else {
    ok(`launcher background: ${NAVY}`);
  }
}
for (const name of ['ic_launcher.xml', 'ic_launcher_round.xml']) {
  const adaptive = join(RES, 'mipmap-anydpi', name);
  if (!existsSync(adaptive)) {
    fail(`mipmap-anydpi/${name} is missing`);
    continue;
  }
  const src = read(adaptive);
  if (!src.includes('@drawable/ic_launcher_foreground') || !src.includes('@drawable/ic_launcher_background')) {
    fail(`mipmap-anydpi/${name}: does not reference the Acadynex foreground/background drawables`);
  }
}

// 8f. Raster launcher assets: correct format/size, and no stale icon files.
const DENSITIES = [
  ['mipmap-mdpi', 48], ['mipmap-hdpi', 72], ['mipmap-xhdpi', 96],
  ['mipmap-xxhdpi', 144], ['mipmap-xxxhdpi', 192],
];
const pngSize = (file) => {
  const b = readFileSync(file);
  const isPng = b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
  return { isPng, w: isPng ? b.readUInt32BE(16) : -1, h: isPng ? b.readUInt32BE(20) : -1 };
};
let pngBad = 0;
for (const [dir, size] of DENSITIES) {
  for (const name of ['ic_launcher.png', 'ic_launcher_round.png']) {
    const f = join(RES, dir, name);
    if (!existsSync(f)) {
      pngBad++;
      fail(`missing ${dir}/${name}`);
      continue;
    }
    const { isPng, w, h } = pngSize(f);
    if (!isPng || w !== size || h !== size) {
      pngBad++;
      fail(`${dir}/${name}: expected ${size}x${size} PNG, got ${isPng ? `${w}x${h}` : 'not a PNG'}`);
    }
  }
}
const logoFile = join(RES, 'drawable/logo.png');
if (!existsSync(logoFile)) {
  pngBad++;
  fail('drawable/logo.png is missing');
} else {
  const { isPng, w, h } = pngSize(logoFile);
  if (!isPng || w !== 512 || h !== 512) {
    pngBad++;
    fail(`drawable/logo.png: expected 512x512 PNG, got ${isPng ? `${w}x${h}` : 'not a PNG'}`);
  }
}
for (const f of resFiles) {
  const p = posix(f);
  if (/\/mipmap-[^/]+\/ic_launcher(?:_round)?\.(?:webp|jpe?g)$/i.test(p)) {
    pngBad++;
    fail(`${p.slice(posix(ROOT).length + 1)}: stale launcher icon in a legacy format`);
  }
}
if (pngBad === 0) {
  ok('launcher raster: 5 densities x square+round at 48/72/96/144/192 px, logo.png 512 px, no stale icons');
}

if (problems.length === identityStart) {
  ok('Acadynex identity audit: all checks passed');
}

// ── report ─────────────────────────────────────────────────────────────────
console.log('\n=== Android static verification (no toolchain available) ===\n');
console.log(`  Kotlin files       : ${kotlinFiles.length}`);
console.log(`  Layouts            : ${layoutFiles.length}`);
console.log(`  Resource values    : ${valueFiles.length}`);
console.log(`  binding refs       : ${bindingRefs}`);
console.log(`  R.* refs           : ${resRefs}`);
console.log(`  strings / drawables: ${resIds.string.size} / ${resIds.drawable.size}`);
for (const n of notes) console.log(`  ✓ ${n}`);
if (problems.length === 0) {
  console.log('\n  ✅ no problems found\n');
  process.exit(0);
}
console.log('');
for (const p of problems) console.log(`  ❌ ${p}`);
console.log(`\n  ❌ ${problems.length} problem(s)\n`);
process.exit(1);
