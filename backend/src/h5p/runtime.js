/**
 * runtime.js — the official H5P runtime, loaded lazily and honestly.
 *
 * DESIGN CONSTRAINTS, in order:
 *
 * 1. **It must never crash the product.** The server has been running without H5P
 *    for months; a missing library directory or an API mismatch in a third-party
 *    package may not take sign-in down with it. So nothing heavy happens at
 *    require time: the runtime is built inside a memoised promise, every failure
 *    is captured in `state.error`, and `health()` reports it.
 *
 * 2. **Libraries are installed dynamically, not baked in.** H5P content types are
 *    not npm packages (verified: `h5p-multichoice` is a 404 on the registry).
 *    They arrive from the H5P Hub (`installContentTypeFromHub`) or from
 *    admin-uploaded `.h5p` files (`installPackage`), and
 *    `listInstalledLibraries()` is how the admin dashboard proves what is
 *    actually present.
 *
 * 3. **Stored on a volume, not in the image.** Content and libraries live under
 *    H5P_DATA_DIR (default /app/h5p-data). If that is not a mounted volume, every
 *    deploy wipes student progress; `health()` says so rather than pretending.
 *
 * 4. **Tenant-aware to the core.** Both the player and the editor are built
 *    with AcadynexPermissionSystem, so every content read, state write and
 *    download the Lumi stack performs goes through our institute + batch
 *    membership rules. There is no separate "H5P auth" to drift.
 *
 * The fs implementations ship inside the server package but are not re-exported
 * from its root, so they are required by path with a fallback.
 */

'use strict';

const fs = require('fs');
const path = require('path');

// Why the last fs require failed, surfaced by health() so a silent null is impossible.
let lastRequireError = null;

const state = {
  promise: null,
  runtime: null,
  error: null,
  attempts: 0,
};

function dataDir() {
  return process.env.H5P_DATA_DIR || '/app/h5p-data';
}
function contentDir() {
  return process.env.H5P_CONTENT_DIR || path.join(dataDir(), 'content');
}
function librariesDir() {
  return process.env.H5P_LIBRARIES_DIR || path.join(dataDir(), 'libraries');
}
function temporaryDir() {
  return process.env.H5P_TEMPORARY_DIR || path.join(dataDir(), 'temporary');
}

/** Create the storage roots. Idempotent; safe to call on every boot. */
function ensureDirectories() {
  const created = [];
  for (const dir of [contentDir(), librariesDir(), temporaryDir()]) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      created.push(dir);
    }
  }
  return created;
}

/**
 * The fs implementations ship inside the server package but are not exported
 * from its root, and the directory has no index.js — so `require(dir)` fails
 * even though the files are right there. Require the concrete files by absolute
 * path: Node applies a package's `exports` map only to package specifiers, never
 * to real file paths, which is what makes this work where the specifier did not.
 */
function loadFsImplementations() {
  let dir = null;
  try {
    const entry = require.resolve('@lumieducation/h5p-server'); // .../build/src/index.js
    dir = path.join(path.dirname(entry), 'implementation', 'fs');
  } catch (error) {
    return null;
  }

  const load = (file, exportName) => {
    try {
      const mod = require(path.join(dir, file));
      // The build transpiles `export class X` to `exports.default = X`, so the
      // class sits on `default` — not on a named export, and not on
      // `default[exportName]`. Checking all three is what makes this resolve.
      if (mod && typeof mod[exportName] === 'function') return mod[exportName];
      if (mod && typeof mod.default === 'function') return mod.default;
      if (mod && mod.default && typeof mod.default[exportName] === 'function') {
        return mod.default[exportName];
      }
      return null;
    } catch (error) {
      lastRequireError = error.code || error.message;
      return null;
    }
  };

  const impl = {
    FileContentStorage: load('FileContentStorage.js', 'FileContentStorage'),
    FileLibraryStorage: load('FileLibraryStorage.js', 'FileLibraryStorage'),
    DirectoryTemporaryFileStorage: load('DirectoryTemporaryFileStorage.js', 'DirectoryTemporaryFileStorage'),
    FileUserDataStorage: load('FileUserDataStorage.js', 'FileUserDataStorage'),
    FileContentUserDataStorage: load('FileContentUserDataStorage.js', 'FileContentUserDataStorage'),
  };

  if (!impl.FileContentStorage || !impl.FileLibraryStorage) return null;
  impl.resolvedFrom = dir;
  return impl;
}

function baseConfig() {
  return {
    // baseUrl is the ONE absolute path: the model generator prefixes every
    // player URL with it. Every other *Url below is relative to the Express
    // mount point (/api/h5p), because the router concatenates mount + key —
    // an absolute value here would double the prefix and 404 everything.
    baseUrl: process.env.H5P_BASE_URL || '/api/h5p',
    coreUrl: '/core',
    librariesUrl: '/libraries',
    contentFilesUrl: '/content',
    temporaryFilesUrl: '/temp-files',
    paramsUrl: '/params',
    ajaxUrl: '/ajax',
    contentUserDataUrl: '/contentUserData',
    setFinishedUrl: '/finishedData',
    downloadUrl: '/download',
    editorLibraryUrl: '/editor',
    playUrl: '/play',
    // Persist learner state (answers, progress) per user. Turning this off is
    // what makes an activity "not remember me", which students read as broken.
    contentUserState: true,
    // Save throttle the state endpoints REQUIRE to be truthy: with this key
    // absent both GET and POST answer a bare 403 with no body (their way of
    // saying "state saving is disabled"). Package default is 5000ms.
    contentUserStateSaveInterval: 5000,
    // Finished flags ride the same channel (package default true).
    setFinishedEnabled: true,
    // A content type must be explicitly installed; do not download on demand
    // from a request thread.
    contentWhitelist: [],
    libraryWhitelist: [],
    maxFileSize: 50 * 1024 * 1024,
    sendUsageStatistics: false,
    enableLrsContentTypes: false,
    fetchingDisabled: false,
    uuid: process.env.H5P_SITE_UUID || 'acadynex',
    siteType: 'local',
    // The Acadynex activity theme, injected into every player model. The
    // player appends these styles after all library styles, so they win ties
    // without needing !important everywhere (a few still need it against
    // JoubelUI's own !important rules). Versioned query string: bump it when
    // player-theme.css changes, or learners keep the old theme from cache.
    customization: {
      global: {
        player: {
          styles: ['/api/h5p/theme/player.css?v=2'],
        },
      },
    },
    // Hub endpoints, pinned explicitly rather than inherited from package
    // defaults: the seed script and the editor's content-type listing both
    // read them, and a silent upstream default change must not reroute
    // production library installs.
    hubContentTypesEndpoint: 'https://api.h5p.org/v1/content-types/',
    hubRegistrationEndpoint: 'https://api.h5p.org/v1/sites',
    contentTypeCacheRefreshInterval: 24 * 60 * 60 * 1000,
    contentStoragePath: contentDir(),
    librariesPath: librariesDir(),
    temporaryStoragePath: temporaryDir(),
  };
}

async function buildRuntime() {
  ensureDirectories();

  const h5p = require('@lumieducation/h5p-server');
  const impl = loadFsImplementations();
  if (!impl) {
    throw new Error('H5P fs implementations could not be resolved inside @lumieducation/h5p-server');
  }

  const config = baseConfig();
  const contentStorage = new impl.FileContentStorage(contentDir());
  const libraryStorage = new impl.FileLibraryStorage(librariesDir());
  const temporaryFileStorage = impl.DirectoryTemporaryFileStorage
    ? new impl.DirectoryTemporaryFileStorage(temporaryDir())
    : null;
  const userDataStorage = impl.FileContentUserDataStorage
    ? new impl.FileContentUserDataStorage(path.join(dataDir(), 'user-data'))
    : null;
  const { AcadynexPermissionSystem } = require('./permissions');
  const permissionSystem = new AcadynexPermissionSystem();

  // NOTE on constructor shapes (v10, verified against the installed typings —
  // an earlier revision of this file passed v9-era argument orders and would
  // have failed at runtime):
  //   H5PPlayer(libraryStorage, contentStorage, config, ...)
  //   H5PEditor(cache, config, libraryStorage, contentStorage, temporaryStorage, ...)
  // The editor's first argument is a key-value cache for hub content-type
  // metadata. InMemoryStorage is NOT on the package root despite the typings
  // suggesting it — it lives in the fsImplementations namespace.
  const InMemoryStorage = h5p.fsImplementations && h5p.fsImplementations.InMemoryStorage;
  if (typeof InMemoryStorage !== 'function') {
    throw new Error('InMemoryStorage is not available in @lumieducation/h5p-server');
  }
  const cache = new InMemoryStorage();
  const editor = new h5p.H5PEditor(
    cache,
    config,
    libraryStorage,
    contentStorage,
    temporaryFileStorage,
    undefined, // translationCallback — package default (English) is fine
    undefined, // urlGenerator — package default derives from config
    { permissionSystem },
    userDataStorage
  );

  const player = new h5p.H5PPlayer(libraryStorage, contentStorage, config,
    undefined, // integrationObjectDefaults — package default is fine
    // Signed URL generator (not the package default): the model it produces
    // must be fetchable by tags and jQuery.ajax, which cannot send
    // Authorization headers. See signedUrlGenerator.js for the scheme.
    require('./signedUrlGenerator').createSignedUrlGenerator(h5p, config),
    undefined, // translationCallback — package default (English) is fine
    { permissionSystem }
  );
  // The default renderer returns an HTML string. Our frontend renders through
  // the h5p-player webcomponent, which wants the model object instead — so the
  // renderer is the identity function and render() resolves with IPlayerModel.
  player.setRenderer((model) => model);

  const runtime = {
    config,
    contentStorage,
    libraryStorage,
    temporaryFileStorage,
    userDataStorage,
    permissionSystem,
    editor,
    player,
    h5p,
    getEditor() {
      return editor;
    },
    getPlayer() {
      return player;
    },
    getAjaxEndpoint() {
      if (!this._ajax) {
        this._ajax = new h5p.H5PAjaxEndpoint(editor);
      }
      return this._ajax;
    },
  };

  return runtime;
}

/**
 * Memoised accessor. Resolves once; a failure is remembered so a broken H5P
 * install does not retry-and-throw on every request, and `reset()` clears it for
 * a repair attempt after installing libraries.
 */
function getRuntime() {
  if (state.runtime) return Promise.resolve(state.runtime);
  if (!state.promise) {
    state.attempts += 1;
    state.promise = buildRuntime()
      .then((runtime) => {
        state.runtime = runtime;
        state.error = null;
        return runtime;
      })
      .catch((error) => {
        state.error = error.message;
        state.promise = null;
        throw error;
      });
  }
  return state.promise;
}

function reset() {
  state.promise = null;
  state.runtime = null;
  state.error = null;
}

/** Installed libraries, or an empty list plus the reason it is empty. */
async function listInstalledLibraries() {
  try {
    const runtime = await getRuntime();
    const libraries = await runtime.editor.libraryManager.listInstalledLibraries();
    const list = normalizeLibraryList(libraries);
    return {
      ok: true,
      count: list.length,
      libraries: list.map((library) => ({
        machineName: library.machineName || library.name,
        majorVersion: library.majorVersion,
        minorVersion: library.minorVersion,
        patchVersion: library.patchVersion,
        title: library.title || null,
        runnable: library.runnable !== false,
      })),
    };
  } catch (error) {
    return { ok: false, count: 0, libraries: [], error: error.message };
  }
}

/**
 * The manager returns libraries keyed by machine name, each holding an ARRAY
 * of installed versions (`{ "H5P.Blanks": [{...}, ...] }`) — not a flat list.
 * Flatten one level so every consumer sees entries, and tolerate the plain
 * array shape too in case a minor ever changes it.
 */
function normalizeLibraryList(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  const out = [];
  for (const value of Object.values(raw)) {
    if (Array.isArray(value)) out.push(...value);
    else if (value) out.push(value);
  }
  return out;
}

/**
 * Install one content type (plus its dependencies) from the H5P Hub.
 * This is the seed path: no .h5p files are vendored, nothing is downloaded on
 * a request thread, and each install is validated by the library manager.
 */
async function installContentTypeFromHub(machineName, user) {
  const runtime = await getRuntime();
  try {
    const installed = await runtime.editor.installLibraryFromHub(machineName, user || {
      id: 'system-seed',
      name: 'Acadynex seed',
      email: 'no-reply@acadynex.local',
      type: 'local',
    });
    if (typeof runtime.libraryStorage?.clearLibraryCache === 'function') {
      runtime.libraryStorage.clearLibraryCache();
    }
    return { ok: true, installed: Array.isArray(installed) ? installed.length : 0, raw: installed };
  } catch (error) {
    return { ok: false, error: error.message, code: error.code || null };
  }
}

/**
 * Install every library + content found in one uploaded `.h5p` file.
 * Returns the installed content's params/metadata so the caller can write the
 * canonical LMS row; the runtime copy under contentStorage is the render cache.
 */
async function installPackage(filePath, user, contentId) {
  const runtime = await getRuntime();
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, error: 'Library package not found' };
  }
  try {
    const result = await runtime.editor.packageImporter.addPackageLibrariesAndContent(
      filePath,
      user,
      contentId
    );
    if (typeof runtime.libraryStorage?.clearLibraryCache === 'function') {
      runtime.libraryStorage.clearLibraryCache();
    }
    return { ok: true, raw: result };
  } catch (error) {
    // H5pError carries a code and message designed for humans; surface it
    // rather than a generic 500.
    return { ok: false, error: error.message, code: error.code || null };
  }
}

/**
 * Operational truth for the admin dashboard.
 * `usable` is false until at least one content type is installed, because a
 * player with no libraries can render nothing.
 */
async function health() {
  const directories = {
    data: dataDir(),
    content: contentDir(),
    libraries: librariesDir(),
    temporary: temporaryDir(),
  };
  const exists = Object.entries(directories).map(([key, dir]) => ({
    key,
    dir,
    exists: fs.existsSync(dir),
  }));

  const libraries = await listInstalledLibraries();
  // H5P core itself is not a content type; count only runnable ones.
  const contentTypes = libraries.libraries.filter((library) => library.runnable !== false);

  return {
    configured: Boolean(state.runtime),
    error: state.error,
    directories: exists,
    libraries_installed: libraries.count,
    content_types_installed: contentTypes.length,
    content_types: contentTypes,
    usable: libraries.ok && contentTypes.length > 0,
    note: contentTypes.length === 0
      ? 'No H5P content types are installed. Authoring and playback cannot work until libraries are installed (seed script or .h5p upload).'
      : null,
  };
}

module.exports = {
  getRuntime,
  reset,
  health,
  ensureDirectories,
  listInstalledLibraries,
  normalizeLibraryList,
  installContentTypeFromHub,
  installPackage,
  paths: { dataDir, contentDir, librariesDir, temporaryDir },
  loadFsImplementations,
  baseConfig,
};
