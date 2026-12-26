#!/usr/bin/env node
/**
 * seed-h5p-libraries.cjs — install the official H5P content-type set from
 * locally cloned library repos.
 *
 * Why local clones instead of the H5P Hub: the Hub API this package version
 * speaks to (api.h5p.org) no longer answers, so hub installs fail. The repos
 * themselves are public and pinned by slug in src/h5p/seedManifest.json; fetch
 * them with tools/fetch-h5p-libraries.sh, copy the directory to the host, and
 * run this inside the backend container where the h5p-data volume is mounted:
 *
 *   docker cp ./h5p-seed/. acadynex-backend:/tmp/h5p-seed/
 *   docker exec acadynex-backend node scripts/seed-h5p-libraries.cjs --source /tmp/h5p-seed
 *
 * Idempotent: libraries already installed at an equal-or-newer version are
 * skipped (verified against the local install, not the manifest), so re-runs
 * after a partial failure only do the remainder. One bad repo never aborts
 * the rest — each install is attempted and reported individually.
 *
 * Options:
 *   --source <dir>     directory of cloned library repos (required)
 *   --dry-run          list what would be installed, install nothing
 *   --types a,b,c      restrict to these machine names (comma-separated)
 *
 * Exit codes: 0 when every attempted install succeeded (or was already
 * present), 1 when at least one failed.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const {
  getRuntime,
  listInstalledLibraries,
} = require('../src/h5p/runtime');

function parseArgs(argv) {
  const args = { dryRun: false, only: null, source: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--dry-run') args.dryRun = true;
    else if (argv[i] === '--types' && argv[i + 1]) { args.only = argv[i + 1].split(',').map((s) => s.trim()).filter(Boolean); i += 1; }
    else if (argv[i] === '--source' && argv[i + 1]) { args.source = argv[i + 1]; i += 1; }
  }
  return args;
}

function readLibraryJson(dir) {
  for (const name of ['library.json']) {
    const file = path.join(dir, name);
    if (!fs.existsSync(file)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (parsed && parsed.machineName) return parsed;
    } catch {
      return { __invalid: true, file };
    }
  }
  return null;
}

function newerOrEqual(installed, candidate) {
  if (!installed) return false;
  const key = (v) => (Number(v.majorVersion) || 0) * 1000000 + (Number(v.minorVersion) || 0) * 1000 + (Number(v.patchVersion) || 0);
  return key(installed) >= key(candidate);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.source) {
    console.error('Usage: node scripts/seed-h5p-libraries.cjs --source <dir> [--dry-run] [--types a,b]');
    process.exitCode = 2;
    return;
  }
  if (!fs.existsSync(args.source)) {
    console.error(`FATAL: no such source directory: ${args.source}`);
    process.exitCode = 2;
    return;
  }

  const runtime = await getRuntime().catch((error) => {
    console.error(`FATAL: runtime failed to build: ${error.message}`);
    process.exitCode = 1;
    return null;
  });
  if (!runtime) return;

  const installed = await listInstalledLibraries();
  const byMachine = new Map((installed.libraries || []).map((l) => [l.machineName, l]));
  console.log(`Locally installed libraries: ${installed.count}`);

  const entries = fs.readdirSync(args.source, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .map((e) => e.name)
    .sort();
  console.log(`Source directories: ${entries.length} in ${args.source}`);

  let ok = 0;
  let failed = 0;
  let skipped = 0;
  for (const name of entries) {
    const dir = path.join(args.source, name);
    const meta = readLibraryJson(dir);
    if (!meta) {
      console.log(`  - ${name}: no library.json, skipped (not a library checkout)`);
      skipped += 1;
      continue;
    }
    if (meta.__invalid) {
      console.log(`  - ${name}: library.json does not parse, skipped`);
      failed += 1;
      continue;
    }
    if (args.only && !args.only.includes(meta.machineName)) continue;
    const have = byMachine.get(meta.machineName);
    if (have && newerOrEqual(have, meta)) {
      skipped += 1;
      continue;
    }
    if (args.dryRun) {
      console.log(`  would install: ${meta.machineName} ${meta.majorVersion}.${meta.minorVersion} (from ${name})`);
      continue;
    }
    process.stdout.write(`  installing ${meta.machineName} ${meta.majorVersion}.${meta.minorVersion} ... `);
    try {
      await runtime.editor.libraryManager.installFromDirectory(dir);
      const refreshed = await listInstalledLibraries();
      for (const l of refreshed.libraries || []) byMachine.set(l.machineName, l);
      ok += 1;
      console.log('OK');
    } catch (error) {
      failed += 1;
      console.log(`FAILED: ${error.message}`);
    }
  }

  const after = await listInstalledLibraries();
  console.log(`Done. installed this run: ${ok}, failed: ${failed}, skipped: ${skipped}, total libraries now: ${after.count}.`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`FATAL: ${error && error.message ? error.message : error}`);
  process.exitCode = 1;
});
