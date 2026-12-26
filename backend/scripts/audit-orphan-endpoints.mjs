#!/usr/bin/env node
/**
 * audit-orphan-endpoints.mjs — READ-ONLY dead-endpoint census.
 *
 * Enumerates every route mounted by backend/src/server.js (app.use('/api/x',
 * router) plus the app-level handlers and the two file routes), resolves each
 * verb+path to its handler file:line, and checks whether frontend/src contains a
 * call that can produce that path. Prints the candidates. Deletes nothing.
 *
 * WHY THIS IS WORTH A SCRIPT AND NOT A GREP
 * ---------------------------------------------------------------------------
 * The API has grown through six feature waves while the frontend was rewritten
 * around it, so handlers exist for screens that were redesigned (or that shipped
 * only in the Android WebView). Every one of them is attack surface: it inherits
 * `auth`, it takes parameters, it has its own authorization path, and nothing
 * exercises it. This census is the input to deleting or wiring them up — it is
 * NOT itself evidence of death, because a route can be reached by:
 *   * the Android client (android_acadynex)  — scanned, reported separately
 *   * an external callback (Razorpay, plugNmeet webhooks)
 *   * a mail link (src/email/preferencesRouter unsubscribe URLs)
 *   * a curl/admin runbook or server-scripts/*.sh
 * Those categories are labelled, not silently dropped, so the only endpoints
 * printed as plain CANDIDATE DEAD are the ones nothing anywhere references.
 *
 * Matching is deliberately conservative: `:param` segments become
 * "one path segment of anything", so `/api/batches/:batchId/students` matches
 * api.get(`/batches/${id}/students`), `'/batches/' + id + '/students'` and the
 * literal string. A route is only reported dead when no such shape exists.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const backendRoot = path.resolve(here, '..');
const repoRoot = path.resolve(backendRoot, '..');
const serverFile = path.join(backendRoot, 'src', 'server.js');
const frontendSrc = path.join(repoRoot, 'frontend', 'src');
const androidSrc = path.join(repoRoot, 'android_acadynex', 'app', 'src');
const scriptsDir = path.join(repoRoot, 'server-scripts');

const VERBS = ['get', 'post', 'put', 'patch', 'delete', 'all'];

const exists = (p) => {
  try { fs.statSync(p); return true; } catch (_) { return false; }
};

function walk(dir, extensions, skipDirs = ['node_modules', 'build', 'dist']) {
  const out = [];
  if (!exists(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || skipDirs.includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full, extensions, skipDirs));
    else if (extensions.some((e) => entry.name.endsWith(e))) out.push(full);
  }
  return out;
}

/** Map of `local variable name` -> module path, from a file's require lines. */
function requireMap(source) {
  const map = new Map();
  const re = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const m of source.matchAll(re)) map.set(m[1], m[2]);
  return map;
}

function resolveModule(fromFile, request) {
  if (!request.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), request);
  for (const candidate of [base, `${base}.js`, `${base}.cjs`, path.join(base, 'index.js')]) {
    if (exists(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/**
 * Find `router.get('/x', a, b, handler)` declarations, with line numbers and the
 * text of the final argument (the handler symbol, or 'inline').
 */
function parseRouterFile(file) {
  const source = fs.readFileSync(file, 'utf8');
  const lines = source.split(/\r?\n/);
  const requires = requireMap(source);
  const found = [];

  const declRe = new RegExp(`\\b(?:router|[a-zA-Z]*[Rr]outer)\\.(${VERBS.join('|')})\\(`);

  lines.forEach((line, index) => {
    const m = declRe.exec(line);
    if (!m) return;
    const verb = m[1].toLowerCase();

    // Gather the full argument list, which may wrap across lines.
    let depth = 0;
    let args = '';
    for (let i = index; i < lines.length; i++) {
      const l = i === index ? line.slice(m.index + m[0].length - 1) : lines[i];
      for (const ch of l) {
        if (ch === '(') depth++;
        else if (ch === ')') { depth--; if (depth === 0) break; }
        args += ch;
      }
      if (depth === 0) break;
      args += '\n';
    }

    const inner = args.replace(/^\(/, '').replace(/\)\s*,?\s*$/, '');
    const parts = splitArgs(inner);
    if (parts.length === 0) return;

    const first = parts[0].trim();
    const pathMatch = /^(['"`])([^'"`]*)\1$/.exec(first);
    if (!pathMatch) return; // router.use(auth, ...) style, not a path declaration

    const handler = parts.length > 1 ? parts[parts.length - 1].trim() : '?';
    found.push({
      verb,
      subPath: pathMatch[2],
      line: index + 1,
      file,
      handler: describeHandler(handler, requires, file),
    });
  });

  return found;
}

/** Split on commas at paren depth 0, ignoring commas inside strings/templates. */
function splitArgs(text) {
  const parts = [];
  let current = '';
  let depth = 0;
  let quote = null;
  for (const ch of text) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; current += ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth++; current += ch; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth--; current += ch; continue; }
    if (ch === ',' && depth === 0) { parts.push(current); current = ''; continue; }
    current += ch;
  }
  if (current.trim()) parts.push(current);
  return parts.map((p) => p.trim()).filter(Boolean);
}

function describeHandler(token, requires, routeFile) {
  if (!token) return 'unknown';
  if (token.startsWith('async') || token.startsWith('function') || token.startsWith('(')) return 'inline handler';
  const [local, method] = token.split('.');
  if (!local) return 'unknown';
  const request = requires[local];
  if (!request) return token;
  const resolved = resolveModule(routeFile, request);
  const rel = resolved ? path.relative(repoRoot, resolved) : request;
  return method ? `${rel}#${method}` : rel;
}

/** Collect the mounts declared in server.js. */
function parseServer() {
  const source = fs.readFileSync(serverFile, 'utf8');
  const lines = source.split(/\r?\n/);
  const requires = requireMap(source);
  const mounts = [];
  const appLevels = [];

  lines.forEach((line, index) => {
    // `require(...)` FIRST in the alternation: putting the identifier branch
    // first lets it match the bare word `require` and truncate the call.
    const mount = /app\.use\(\s*(?:\[([^\]]*)\]|['"]([^'"]+)['"])\s*,\s*(require\([^)]*\)|[A-Za-z_$][\w$]*)/.exec(line);
    if (mount) {
      const prefixes = (mount[1] || `'${mount[2]}'`)
        .split(',')
        .map((s) => s.trim().replace(/^['"`]|['"`]$/g, ''))
        .filter(Boolean);
      const call = /require\(\s*['"]([^'"]+)['"]\s*\)/.exec(mount[3]);
      const request = call ? call[1] : requires.get(mount[3]);
      if (!request) return;
      for (const prefix of prefixes) {
        mounts.push({
          prefix,
          request,
          file: resolveModule(serverFile, request),
          line: index + 1,
          via: mount[3],
        });
      }
      return;
    }

    const direct = new RegExp(`app\\.(${VERBS.join('|')})\\(\\s*['"\`/]([^'"\`,)]*)`, 'i').exec(line);
    if (direct && /^\/(api|uploads|class-recordings|health|meet)/.test(`/${direct[2].replace(/^\/?/, '')}`)) {
      appLevels.push({
        verb: direct[1].toLowerCase(),
        fullPath: direct[2].startsWith('/') ? direct[2] : `/${direct[2]}`,
        line: index + 1,
        handler: /\basync\b|\bfunction\b/.test(line) ? 'inline handler (server.js)' : 'inline handler (server.js)',
        file: serverFile,
      });
    }
  });

  return { mounts, appLevels, source };
}

/**
 * Build a matcher for one endpoint path against a blob of client source.
 * `/api/batches/:batchId/students` -> /\/batches\/[^/]+\/students/
 * A trailing `*` becomes "anything below". The leading `/api` is dropped because
 * the SPA calls `api.get('/batches/…')` against an axios instance whose baseURL
 * already ends in /api.
 */
function pathMatcher(prefix, subPath) {
  const joined = `${prefix}${subPath === '/' ? '' : subPath.startsWith('/') ? subPath : `/${subPath}`}`;
  const noApi = joined.replace(/^\/api/, '').replace(/^\/+/, '');
  const segments = noApi ? noApi.split('/') : [];
  let pattern = '';
  for (const segment of segments) {
    if (segment.startsWith(':')) {
      // `[^/]+` rather than "no quotes" so a concatenation call site
      // ('/users/' + id + '/profile') matches too: the param span in client
      // source may contain quotes, spaces and a `+`.
      pattern += '[^/]+/';
      continue;
    }
    if (segment === '*') {
      pattern += '.*';
      continue;
    }
    pattern += segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    pattern += '/';
  }
  pattern = pattern.replace(/\/$/, '');
  // Left-anchored only: a client string that merely CONTAINS this path shape
  // counts as a use. Deliberately no right-hand boundary — a false "used" is
  // cheap here, a false "dead" invites deleting a live endpoint.
  return { readable: joined, regex: new RegExp('/' + pattern) };
}

function buildCorpus(dirs) {
  const files = [];
  for (const dir of dirs) files.push(...walk(dir, ['.js', '.jsx', '.ts', '.tsx', '.kt', '.java', '.sh', '.html', '.md', '.conf', '.json']));
  return files.map((f) => ({ file: f, text: fs.readFileSync(f, 'utf8') }));
}

function main() {
  const { mounts, appLevels } = parseServer();
  const frontendCorpus = buildCorpus([frontendSrc]);
  const androidCorpus = buildCorpus([androidSrc]);
  const opsCorpus = buildCorpus([scriptsDir, path.join(repoRoot, 'nginx')]);
  const mailCorpus = buildCorpus([path.join(backendRoot, 'src', 'email')]);

  const endpoints = [];
  for (const mount of mounts) {
    if (!mount.file) continue;
    const rel = path.relative(repoRoot, mount.file);
    for (const entry of parseRouterFile(mount.file)) {
      const matcher = pathMatcher(mount.prefix, entry.subPath);
      endpoints.push({
        ...entry,
        method: entry.verb.toUpperCase(),
        full: matcher.readable,
        matcher: matcher.regex,
        handlerFile: path.relative(repoRoot, mount.file),
        handlerLine: entry.line,
        mountLine: mount.line,
        routeFile: rel,
      });
    }
  }
  for (const level of appLevels) {
    endpoints.push({
      method: level.verb.toUpperCase(),
      full: level.fullPath,
      matcher: new RegExp(level.fullPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
      handlerFile: path.relative(repoRoot, serverFile),
      handlerLine: level.line,
      handler: level.handler,
      routeFile: path.relative(repoRoot, serverFile),
      mountLine: level.line,
    });
  }

  const search = (corpus, regex) => {
    const hits = [];
    for (const item of corpus) {
      const lines = item.text.split(/\r?\n/);
      lines.forEach((line, index) => {
        if (!regex.test(line)) return;
        hits.push({ file: path.relative(repoRoot, item.file), line: index + 1, text: line.trim().slice(0, 120) });
      });
    }
    return hits;
  };

  const used = [];
  const candidates = [];
  const externalOnly = [];

  // Callback / native / mail surfaces are legitimately unreachable from the web UI.
  const EXTERNAL_PATTERNS = [
    { re: /^\/api\/webhooks/, why: 'external callback (plugNmeet / Razorpay)' },
    { re: /^\/api\/payment\/webhook/, why: 'Razorpay signature-verified callback' },
    { re: /^\/api\/auth\/(login|register|verify|resend|logout|me|refresh)/, why: 'used by the Android client and tests' },
    { re: /^\/api\/email\//, why: 'clicked out of an HTML mail, not from the SPA' },
    { re: /^\/(uploads|class-recordings)/, why: 'file route reached via <img>/<video>/signed URL' },
    { re: /^\/api\/health/, why: 'monitoring / deploy probe' },
  ];

  for (const endpoint of endpoints) {
    const frontendHits = search(frontendCorpus, endpoint.matcher);
    const androidHits = search(androidCorpus, endpoint.matcher);
    const opsHits = search(opsCorpus, endpoint.matcher);
    const mailHits = search(mailCorpus, endpoint.matcher);

    const record = {
      ...endpoint,
      frontendHits,
      androidHits,
      opsHits,
      mailHits,
    };

    if (frontendHits.length > 0) used.push(record);
    else if (androidHits.length || opsHits.length || mailHits.length) {
      const why = EXTERNAL_PATTERNS.find((p) => p.re.test(endpoint.full));
      record.otherwiseReachedBy = [
        androidHits.length ? `android (${androidHits.length})` : null,
        opsHits.length ? 'server-scripts/nginx (${})'.replace('{}', opsHits.length) : null,
        mailHits.length ? `email templates (${mailHits.length})` : null,
      ].filter(Boolean).join(', ');
      record.externalReason = why ? why.why : null;
      externalOnly.push(record);
    } else {
      const why = EXTERNAL_PATTERNS.find((p) => p.re.test(endpoint.full));
      if (why) {
        record.externalReason = why.why;
        externalOnly.push(record);
      } else {
        candidates.push(record);
      }
    }
  }

  const rel = (p) => path.relative(repoRoot, p);

  console.log('=================================================================');
  console.log(' Acadynex — mounted route vs frontend usage census (read-only)');
  console.log('=================================================================');
  console.log(`mounts in server.js   : ${mounts.length}`);
  console.log(`app-level handlers    : ${appLevels.length}`);
  console.log(`endpoints enumerated  : ${endpoints.length}`);
  console.log(`matched in frontend   : ${used.length}`);
  console.log(`reached elsewhere only: ${externalOnly.length}`);
  console.log(`CANDIDATE DEAD        : ${candidates.length}`);
  console.log(`corpus scanned        : ${frontendCorpus.length} frontend files, `
    + `${androidCorpus.length} android, ${opsCorpus.length} ops/mail`);

  console.log('\n--- 1. CANDIDATE DEAD — no caller in frontend, android, ops or mail ---');
  if (candidates.length === 0) console.log('  none');
  const byFile = new Map();
  for (const c of candidates) {
    const key = c.routeFile;
    if (!byFile.has(key)) byFile.set(key, []);
    byFile.get(key).push(c);
  }
  for (const [file, list] of [...byFile.entries()].sort()) {
    console.log(`\n  ${file}`);
    for (const c of list.sort((a, b) => a.handlerLine - b.handlerLine)) {
      console.log(
        `      ${c.method.padEnd(6)} ${c.full.padEnd(52)} line ${String(c.handlerLine).padStart(4)}`
        + `  -> ${c.handler}`
      );
    }
  }

  console.log('\n--- 2. No web caller, but reachable by a non-SPA client ---------------');
  if (externalOnly.length === 0) console.log('  none');
  for (const c of externalOnly.sort((a, b) => a.full.localeCompare(b.full))) {
    console.log(
      `  ${c.method.padEnd(6)} ${c.full.padEnd(52)} ${c.otherwiseReachedBy || c.externalReason || 'external/known'}`
    );
  }

  console.log('\n--- 3. Mounted prefix census (check for routers mounted under two names) ---');
  const prefixSeen = new Map();
  for (const m of mounts) {
    const key = `${m.prefix} -> ${rel(m.file)}`;
    prefixSeen.set(key, (prefixSeen.get(key) || 0) + 1);
  }
  for (const [key, count] of [...prefixSeen.entries()].sort()) {
    console.log(`  ${key}${count > 1 ? `   (mounted ${count}x — alias, verify intentional)` : ''}`);
  }

  console.log('\n--- 4. Read before deleting anything ---------------------------------');
  console.log('  * A candidate is UNVERIFIED, not provably dead. The matcher needs a literal path');
  console.log('    fragment in the client; a path assembled from variables that never appear as a');
  console.log('    string ("const base = `/payments/` + id") is invisible to it.');
  console.log('  * Check the Android client and any published mobile release before removing: the');
  console.log('    Play Store build cannot be hot-patched, so a deleted endpoint bricks an app.');
  console.log('  * Webhook/callback routes must never be judged by this census — they are called by');
  console.log('    Razorpay and plugNmeet and are listed in section 2 by design.');
  console.log('  * Prefer this order per candidate: (1) confirm no caller, (2) add a one-release');
  console.log('    410 Gone + log line, (3) delete the handler and its test. A silent delete removes');
  console.log('    the evidence of who was still calling it.');
  console.log('\n  No file was written and nothing was deleted by this census.');
  console.log('=================================================================');
}

main();
