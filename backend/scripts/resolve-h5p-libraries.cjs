/**
 * resolve-h5p-libraries.cjs — ask the H5P Hub what the real library URLs are.
 *
 * WHY: H5P content types are not npm packages (`h5p-multichoice` is a 404) and
 * the GitHub release paths differ per library, so hand-guessing asset URLs
 * produced nothing but 404s. The installed server package already knows how to
 * talk to the Hub; this script asks it instead of guessing.
 *
 * Read-only: it prints the resolved entries and downloads nothing. Installing is
 * a separate, deliberate step.
 *
 *   node scripts/resolve-h5p-libraries.cjs
 *   node scripts/resolve-h5p-libraries.cjs H5P.MultiChoice H5P.SingleChoiceSet
 */

'use strict';

const WANTED = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['H5P.MultiChoice', 'H5P.SingleChoiceSet'];

function platformUser() {
  // The Hub expects a user object describing what the *platform* may do.
  return {
    id: 'resolve-script',
    name: 'Acadynex',
    email: 'no-reply@acadynex.local',
    type: 'local',
    canCreateRestricted: false,
    canInstallRecommended: true,
    canUpdateInstalledLibraries: true,
  };
}

function pick(entry, keys) {
  for (const key of keys) {
    if (entry && entry[key] !== undefined && entry[key] !== null) return entry[key];
  }
  return null;
}

async function main() {
  let h5p;
  try {
    h5p = require('@lumieducation/h5p-server');
  } catch (error) {
    console.error('Cannot load @lumieducation/h5p-server:', error.message);
    process.exit(1);
  }

  if (!h5p.ContentTypeCache) {
    console.error('ContentTypeCache is not exported by this version of the package.');
    console.error('Exports:', Object.keys(h5p).filter((k) => /Cache|Hub|Library/i.test(k)).join(', ') || '(none)');
    process.exit(1);
  }

  const runtime = require('../src/h5p/runtime');
  const config = { ...runtime.baseConfig(), coreApi: { version: '1.27' } };
  const user = platformUser();

  // v10 takes a KEY-VALUE STORAGE as the second argument, not a user object.
  // The package ships a file-backed one next to the fs storages.
  const path = require('path');
  const entry = require.resolve('@lumieducation/h5p-server');
  const fsDir = path.join(path.dirname(entry), 'implementation', 'fs');
  const loadClass = (file, names) => {
    const mod = require(path.join(fsDir, file));
    for (const n of names) {
      if (mod && typeof mod[n] === 'function') return mod[n];
    }
    if (mod && typeof mod.default === 'function') return mod.default;
    if (mod && mod.default) {
      for (const n of names) {
        if (typeof mod.default[n] === 'function') return mod.default[n];
      }
    }
    return null;
  };
  const KeyValue = loadClass('JsonStorage.js', ['FileKeyValueStorage', 'JsonStorage', 'KeyValueStorage']);
  if (!KeyValue) {
    console.error('Could not load a key-value storage from', fsDir);
    process.exit(1);
  }
  const storagePath = path.join(runtime.paths.dataDir(), 'hub-cache.json');
  // JsonStorage opens the file in its constructor, so it must exist first.
  require('fs').mkdirSync(path.dirname(storagePath), { recursive: true });
  if (!require('fs').existsSync(storagePath)) require('fs').writeFileSync(storagePath, '{}');
  const storage = new KeyValue(storagePath);
  const cache = new h5p.ContentTypeCache(config, storage);

  // The API has moved between versions: try forceRefresh, then
  // updateIfNecessary, and report which one worked so the next run is simpler.
  let refreshed = false;
  const attempts = [
    ['forceRefresh', () => cache.forceRefresh(user)],
    ['updateIfNecessary', () => cache.updateIfNecessary(user)],
    ['forceRefresh(config)', () => cache.forceRefresh()],
  ];
  for (const [label, run] of attempts) {
    try {
      await run();
      console.log('Hub metadata refreshed via', label);
      refreshed = true;
      break;
    } catch (error) {
      console.log('  ' + label + ' failed:', String(error.message).split('\n')[0].slice(0, 140));
    }
  }
  if (!refreshed) {
    console.error('\nCould not refresh Hub metadata. Network or Hub credentials may be required.');
    process.exit(1);
  }

  let all = [];
  try {
    all = await cache.get();
  } catch (error) {
    console.error('Could not read the cache:', error.message);
    process.exit(1);
  }
  if (!Array.isArray(all)) all = Object.values(all || {});

  console.log('\nHub returned ' + all.length + ' content type(s).\n');

  let found = 0;
  for (const name of WANTED) {
    const entry = all.find((item) => {
      const machine = pick(item, ['id', 'machineName', 'name']);
      return machine === name || String(machine).startsWith(name);
    });
    if (!entry) {
      console.log(name + ': NOT in the Hub cache');
      continue;
    }
    found += 1;
    const version = pick(entry, ['version', 'latestVersion', 'patchVersion']) || {};
    console.log(name + ':');
    console.log('  title     :', pick(entry, ['title']) || '-');
    console.log('  version   :', typeof version === 'object'
      ? `${version.majorVersion}.${version.minorVersion}.${version.patchVersion}`
      : version);
    console.log('  download  :', pick(entry, ['downloadUrl', 'download_url']) || '(no url in cache)');
    console.log('  example   :', pick(entry, ['example', 'exampleUrl']) || '-');
    console.log('  categories:', (pick(entry, ['categories']) || []).join(', ') || '-');
    console.log('  owner     :', pick(entry, ['owner']) || '-');
  }

  console.log('\n' + found + ' of ' + WANTED.length + ' requested type(s) located.');
  if (found < WANTED.length) {
    console.log('If a type is missing, list the closest matches with:');
    console.log('  node scripts/resolve-h5p-libraries.cjs ' + WANTED.join(' ') + '  # then inspect names below');
    console.log('Sample ids in the cache:');
    console.log('  ' + all.slice(0, 20).map((item) => pick(item, ['id', 'machineName', 'name'])).join('\n  '));
  }
}

main().catch((error) => {
  console.error('resolve-h5p-libraries failed:', error && error.stack ? error.stack : error);
  process.exit(1);
});
