/**
 * install-h5p-libraries.cjs — install every Hub library, with per-library results.
 *
 * WHY A BATCH SCRIPT AND NOT 53 MANUAL CALLS
 * Each library has its own dependency closure (MultiChoice needs H5P.Question,
 * H5P.FontIcons, ...). One failed package must not abort the rest, and the
 * outcome must be auditable per library — that matrix is the only evidence that
 * may move a registry entry off `untested`.
 *
 * Writes h5p-library-install-report.json next to this script (and prints a
 * summary), so a failed install is a data point, not a lost console scroll.
 *
 *   node scripts/install-h5p-libraries.cjs
 *   node scripts/install-h5p-libraries.cjs --only H5P.MultiChoice,H5P.SingleChoiceSet
 */

'use strict';

const fs = require('fs');
const path = require('path');

// The full Hub catalogue as returned by POST /v1/content-types (53 entries).
const HUB_LIBRARIES = [
  'H5P.Accordion', 'H5P.ArithmeticQuiz', 'H5P.Chart', 'H5P.Collage', 'H5P.Column',
  'H5P.CoursePresentation', 'H5P.Dialogcards', 'H5P.DocumentationTool', 'H5P.DragQuestion',
  'H5P.DragText', 'H5P.Blanks', 'H5P.ImageHotspotQuestion', 'H5P.GuessTheAnswer',
  'H5P.IFrameEmbed', 'H5P.InteractiveVideo', 'H5P.MarkTheWords', 'H5P.MemoryGame',
  'H5P.MultiChoice', 'H5P.PersonalityQuiz', 'H5P.Questionnaire', 'H5P.QuestionSet',
  'H5P.SingleChoiceSet', 'H5P.Summary', 'H5P.Timeline', 'H5P.TrueFalse', 'H5P.ImageHotspots',
  'H5P.ImageMultipleHotspotQuestion', 'H5P.ImageJuxtaposition', 'H5P.Audio',
  'H5P.AudioRecorder', 'H5P.SpeakTheWords', 'H5P.Agamotto', 'H5P.ImageSequencing',
  'H5P.Flashcards', 'H5P.SpeakTheWordsSet', 'H5P.ImageSlider', 'H5P.Essay', 'H5P.ImagePair',
  'H5P.Dictation', 'H5P.BranchingScenario', 'H5P.ThreeImage', 'H5P.InteractiveBook',
  'H5P.KewArCode', 'H5P.Crossword', 'H5P.SortParagraphs', 'H5P.MultiMediaChoice',
  'H5P.Cornell', 'H5P.ARScavenger', 'H5P.StructureStrip', 'H5P.InfoWall', 'H5P.GameMap',
  'H5P.FindTheWords',
];

// Requested by the owner but not distributed through the Hub. Recorded so the
// report cannot imply "everything in the brief was installed".
const NOT_IN_HUB = ['Page', 'The Chase', 'Multipoll', 'Word Cloud', 'Emoji Cloud'];

const REPORT_PATH = path.join(__dirname, 'h5p-library-install-report.json');

function parseOnly(argv) {
  const i = argv.indexOf('--only');
  if (i === -1 || !argv[i + 1]) return null;
  return argv[i + 1].split(',').map((s) => s.trim()).filter(Boolean);
}

/**
 * The library manager's Hub method has moved between versions. Try the known
 * shapes in order and remember which one worked, so the next run is a one-liner.
 */
function installOne(libraryManager, id, user) {
  const attempts = [
    // v10 has NO Hub installer: the real surface is installLibrary /
    // installFromDirectory, so a package file must be supplied. These two are
    // kept only so an older runtime still works.
    ['installLibraryFromHub(id, user)', () => libraryManager.installLibraryFromHub(id, user)],
    ['installLibraryFromHub(id)', () => libraryManager.installLibraryFromHub(id)],
    ['installLibrariesFromHub([id], user)', () => libraryManager.installLibrariesFromHub([id], user)],
  ];
  return (async () => {
    const errors = [];
    for (const [label, run] of attempts) {
      try {
        if (typeof run !== 'function') {
          errors.push(label + ': not a function');
          continue;
        }
        const result = await run();
        return { ok: true, via: label, result: result === undefined ? null : result };
      } catch (error) {
        // "not a function" means the wrong shape; anything else is a real failure
        const message = String(error.message || error).split('\n')[0];
        errors.push(label + ': ' + message);
        if (!/is not a function|undefined is not/i.test(message)) break;
      }
    }
    return { ok: false, via: null, errors };
  })();
}

async function main() {
  const only = parseOnly(process.argv);
  const targets = only && only.length ? only : HUB_LIBRARIES;

  const runtimeModule = require('../src/h5p/runtime');
  runtimeModule.ensureDirectories();

  let runtime;
  try {
    runtime = await runtimeModule.getRuntime();
  } catch (error) {
    console.error('H5P runtime could not start:', error.message);
    process.exit(1);
  }

  const { libraryManager, systemUser } = runtime;
  console.log(`Installing ${targets.length} librar${targets.length === 1 ? 'y' : 'ies'} into ${runtimeModule.paths.librariesDir()}`);
  console.log('Library manager methods:',
    Object.getOwnPropertyNames(Object.getPrototypeOf(libraryManager))
      .filter((n) => /hub|install/i.test(n)).join(', ') || '(none matching hub/install)');

  const startedAt = new Date().toISOString();
  const rows = [];
  let installed = 0;
  let failed = 0;

  for (const id of targets) {
    const t0 = Date.now();
    process.stdout.write('  ' + id + ' … ');
    const outcome = await installOne(libraryManager, id, systemUser);
    const ms = Date.now() - t0;
    if (outcome.ok) {
      installed += 1;
      rows.push({ id, status: 'installed', via: outcome.via, duration_ms: ms });
      console.log('installed (' + ms + 'ms)');
    } else {
      failed += 1;
      rows.push({ id, status: 'failed', errors: outcome.errors, duration_ms: ms });
      console.log('FAILED — ' + (outcome.errors[0] || 'unknown'));
    }
  }

  // What the manager actually sees now, which is the only number that counts.
  let onDisk = { ok: false, count: 0, libraries: [] };
  try {
    onDisk = await runtimeModule.listInstalledLibraries();
  } catch (error) {
    onDisk = { ok: false, count: 0, libraries: [], error: error.message };
  }

  const report = {
    generated_at: startedAt,
    finished_at: new Date().toISOString(),
    libraries_dir: runtimeModule.paths.librariesDir(),
    attempted: targets.length,
    installed_ok: installed,
    failed,
    libraries_on_disk: onDisk.count,
    installed_libraries: onDisk.libraries || [],
    not_in_hub: NOT_IN_HUB,
    results: rows,
  };
  fs.writeFileSync(REPORT_PATH, JSON.stringify(report, null, 2));

  console.log('\nSummary');
  console.log('  attempted        :', report.attempted);
  console.log('  install calls ok :', installed);
  console.log('  failed           :', failed);
  console.log('  libraries on disk:', report.libraries_on_disk, '(this is the number that matters)');
  console.log('  report           :', REPORT_PATH);
  if (NOT_IN_HUB.length) console.log('  not in Hub       :', NOT_IN_HUB.join(', '));

  // Exit non-zero if nothing landed, so a caller cannot mistake this for success.
  process.exit(report.libraries_on_disk > 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('install-h5p-libraries failed:', error && error.stack ? error.stack : error);
  process.exit(1);
});
