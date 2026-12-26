/**
 * bridge.js — Postgres stays the source of truth; the Lumi file tree is a
 * render cache.
 *
 * Every h5p_contents row carries everything the player needs (params +
 * library + versions), but the Lumi player reads from FileContentStorage, not
 * from our tables. `ensureRuntimeContent()` materializes one row into
 * `<contentDir>/<dbId>/{h5p.json,content.json}` — writing only those two
 * files, never touching media already in the directory (so a teacher edit can
 * never orphan an uploaded image), and re-writing only when the row is newer
 * than the last sync. Playback calls it on every model request; at rest it is
 * a stat call.
 *
 * Library identity resolves in this order: the row's own library_name +
 * versions, else the `library` field inside content_json ("H5P.X a.b"). Rows
 * that name nothing playable fail closed with NO_LIBRARY rather than
 * rendering the wrong thing.
 */

'use strict';

const fs = require('fs');
const path = require('path');

/** "H5P.MultiChoice 1.16" -> { machineName, majorVersion, minorVersion }. */
function parseLibraryString(value) {
  if (!value || typeof value !== 'string') return null;
  const match = value.trim().match(/^([A-Za-z0-9_.]+)\s+(\d+)\.(\d+)$/);
  if (!match) return null;
  return {
    machineName: match[1],
    majorVersion: Number(match[2]),
    minorVersion: Number(match[3]),
  };
}

/** Resolve the main library for a DB row, or null when it names nothing. */
function resolveLibrary(row) {
  const json = row.content_json && typeof row.content_json === 'object' ? row.content_json : {};
  if (row.library_name) {
    const major = Number(row.library_major_version);
    const minor = Number(row.library_minor_version);
    if (row.library_name && Number.isInteger(major) && Number.isInteger(minor)) {
      return { machineName: row.library_name, majorVersion: major, minorVersion: minor };
    }
  }
  if (typeof json.library === 'string') {
    const parsed = parseLibraryString(json.library);
    if (parsed) return parsed;
  }
  if (typeof json.mainLibrary === 'string') {
    const parsed = parseLibraryString(json.mainLibrary);
    if (parsed) return parsed;
  }
  return null;
}

/** The playable params: content_json.params, or the whole object when the row
 *  stores params at the top level (both shapes exist in the wild). */
function extractParams(row) {
  const json = row.content_json && typeof row.content_json === 'object' ? row.content_json : {};
  if (json.params && typeof json.params === 'object') return json.params;
  const { library, mainLibrary, metadata, ...rest } = json;
  void library;
  void mainLibrary;
  void metadata;
  return rest;
}

function extractMetadata(row, library) {
  const json = row.content_json && typeof row.content_json === 'object' ? row.content_json : {};
  const base = row.metadata && typeof row.metadata === 'object'
    ? row.metadata
    : (json.metadata && typeof json.metadata === 'object' ? json.metadata : {});
  return {
    title: row.title || base.title || 'Untitled activity',
    language: base.language || 'en',
    defaultLanguage: base.defaultLanguage || 'en',
    license: base.license || 'U',
    // BARE machine name, not the "H5P.X a.b" uber form: the player resolves
    // it with `preloadedDependencies.find(dep => dep.machineName ===
    // metadata.mainLibrary)`, and an uber name never matches — render then
    // crashes reading .machineName of undefined. (The DB row keeps the uber
    // form in content_json.library; only the runtime file uses this shape.)
    mainLibrary: library.machineName,
    embedTypes: ['div'],
    preloadedDependencies: base.preloadedDependencies || [],
  };
}

/**
 * Recursively collect the runnable dependency closure for a main library, so
 * h5p.json carries the flat list the player aggregates assets from. Unknown
 * libraries resolve to an empty list rather than throwing; the caller decides
 * whether that is fatal (it always is — see ensureRuntimeContent).
 */
/**
 * Collect every sub-content library reference in a params tree. Compound
 * types (QuestionSet, CoursePresentation, InteractiveVideo, BranchingScenario,
 * InteractiveBook, …) embed children as `{ library: "H5P.X a.b", params: {...} }`
 * nodes; the player does NOT discover them itself — h5p.json's
 * preloadedDependencies is the ONLY list it aggregates scripts and styles
 * from. Missing one means its constructor never loads and the activity dies
 * blank with "Unable to find constructor".
 */
function collectSubContentLibraries(params, into = []) {
  if (!params || typeof params !== 'object') return into;
  if (Array.isArray(params)) {
    for (const item of params) collectSubContentLibraries(item, into);
    return into;
  }
  if (typeof params.library === 'string' && params.params && typeof params.params === 'object') {
    into.push(params.library);
  }
  for (const value of Object.values(params)) {
    if (value && typeof value === 'object') collectSubContentLibraries(value, into);
  }
  return into;
}

async function resolveDependencies(runtime, library) {
  const seen = new Set();
  const out = [];
  const visit = async (name) => {
    const key = `${name.machineName}/${name.majorVersion}.${name.minorVersion}`;
    if (seen.has(key)) return;
    seen.add(key);
    const installed = await getBestInstalled(runtime, name);
    if (!installed) return;
    out.push({
      machineName: installed.machineName || name.machineName,
      majorVersion: installed.majorVersion ?? name.majorVersion,
      minorVersion: installed.minorVersion ?? name.minorVersion,
    });
    const deps = [
      ...(installed.preloadedDependencies || []),
      ...(installed.dynamicDependencies || []),
    ];
    for (const dep of deps) {
      await visit({
        machineName: dep.machineName,
        majorVersion: dep.majorVersion,
        minorVersion: dep.minorVersion,
      });
    }
  };
  await visit(library);
  return out;
}

/**
 * Best installed match for a named library: exact version first, else the
 * highest installed minor of the same major (H5P minor versions are backwards
 * compatible, majors are not). Returns null when nothing compatible exists.
 * Content authored against older minors keeps playing after upgrades instead
 * of failing on a version string.
 */
async function getBestInstalled(runtime, name) {
  try {
    const exact = await runtime.editor.libraryManager.getLibrary(name);
    if (exact) return exact;
  } catch {
    /* fall through to the fuzzy match */
  }
  let all = [];
  try {
    const listed = await runtime.editor.libraryManager.listInstalledLibraries();
    all = Array.isArray(listed) ? listed : Object.values(listed || {}).flatMap((v) => (Array.isArray(v) ? v : [v]));
  } catch {
    return null;
  }
  const compatible = all
    .filter((l) => (l.machineName || l.name) === name.machineName && Number(l.majorVersion) === Number(name.majorVersion))
    .sort((a, b) => Number(b.minorVersion) - Number(a.minorVersion));
  return compatible[0] || null;
}

// contentId -> ISO timestamp of the row revision last written. Process-local;
// a restart simply re-syncs once per content, which is idempotent.
const syncedAt = new Map();

/**
 * Materialize one DB row into the runtime content tree.
 * Returns { ok, contentId } or { ok:false, code, error } with:
 *   NO_LIBRARY      — the row names no H5P library at all
 *   LIBRARY_MISSING — named, but not installed (seed or upload it)
 */
async function ensureRuntimeContent(runtime, row) {
  const contentId = String(row.id);
  const library = resolveLibrary(row);
  if (!library) {
    return { ok: false, code: 'NO_LIBRARY', error: 'This activity does not name an H5P content type.' };
  }

  // Pin to the installed version: a row authored against 1.9 plays on the
  // installed 1.12 rather than failing a version that no longer exists.
  // Same-major flex only — majors break compatibility by definition.
  const installed = await getBestInstalled(runtime, library);
  if (!installed) {
    return {
      ok: false,
      code: 'LIBRARY_MISSING',
      error: `The content type ${library.machineName} is not installed on this server.`,
      library,
    };
  }
  const pinned = {
    machineName: installed.machineName || library.machineName,
    majorVersion: installed.majorVersion ?? library.majorVersion,
    minorVersion: installed.minorVersion ?? library.minorVersion,
  };

  const rowUpdatedAt = row.updated_at ? new Date(row.updated_at).getTime() : 0;
  const dir = path.join(runtime.config.contentStoragePath, contentId);
  const h5pPath = path.join(dir, 'h5p.json');
  const paramsPath = path.join(dir, 'content.json');
  const lastSync = syncedAt.get(contentId) || 0;
  if (fs.existsSync(h5pPath) && fs.existsSync(paramsPath) && rowUpdatedAt <= lastSync) {
    return { ok: true, contentId, cached: true, library: pinned };
  }

  const params = extractParams(row);
  // The full closure: the main library's transitive deps PLUS every
  // sub-content library named anywhere in the params tree (QuestionSet
  // children, InteractiveVideo interactions, ...), each pinned to its
  // installed version. Anything missing here never loads its scripts.
  const roots = [pinned];
  for (const uber of collectSubContentLibraries(params)) {
    const parsed = parseLibraryString(uber);
    if (parsed) roots.push(parsed);
  }
  const seen = new Set();
  const dependencies = [];
  for (const root of roots) {
    for (const dep of await resolveDependencies(runtime, root)) {
      const key = `${dep.machineName}/${dep.majorVersion}.${dep.minorVersion}`;
      if (!seen.has(key)) {
        seen.add(key);
        dependencies.push(dep);
      }
    }
  }
  const missing = roots.filter(
    (root) => !dependencies.some((dep) => dep.machineName === root.machineName)
  );
  if (missing.length > 0) {
    const names = [...new Set(missing.map((root) => root.machineName))].join(', ');
    return {
      ok: false,
      code: 'LIBRARY_MISSING',
      error: `This activity needs ${names}, which is not installed on this server.`,
    };
  }
  const metadata = extractMetadata(row, pinned);
  metadata.preloadedDependencies = dependencies.map((dep) => ({
    machineName: dep.machineName,
    majorVersion: dep.majorVersion,
    minorVersion: dep.minorVersion,
  }));

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(h5pPath, JSON.stringify(metadata));
  fs.writeFileSync(paramsPath, JSON.stringify(params));
  syncedAt.set(contentId, Date.now());
  return { ok: true, contentId, cached: false, library: pinned };
}

module.exports = {
  parseLibraryString,
  resolveLibrary,
  extractParams,
  extractMetadata,
  collectSubContentLibraries,
  resolveDependencies,
  ensureRuntimeContent,
};
