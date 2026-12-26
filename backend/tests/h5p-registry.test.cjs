/**
 * h5p-registry.test.cjs — guards the H5P support ledger.
 *
 * This does not test H5P playback; it tests the thing most likely to lie: the
 * registry that decides what we are allowed to call "supported". Until the
 * official runtime is installed and each type is exercised, every type must
 * stay `untested` and `fully_supported` must be 0. If someone marks a type as
 * supported without a verification run, this fails.
 */

'use strict';

const assert = require('assert');
const registry = require('../src/h5p/contentTypeRegistry');

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } catch (error) {
    failed++;
    console.log(`  \x1b[31m✗ ${name}\x1b[0m\n    ${error.message}`);
  }
}

console.log('\n\x1b[1mH5P content-type registry\x1b[0m\n');

const types = registry.allTypes();

check('every type the brief named is listed', () => {
  const required = [
    'Branching Scenario', 'Course Presentation', 'Interactive Book', 'Interactive Video',
    'Page', 'Virtual Tour (360)', 'Quiz (Question Set)', 'Multiple Choice',
    'Single Choice Set', 'True/False Question', 'Arithmetic Quiz', 'Summary',
    'Fill in the Blanks', 'Complex Fill in the Blanks', 'Drag the Words', 'Mark the Words',
    'Essay', 'Dictation', 'Drag and Drop', 'Image Hotspots', 'Find the Hotspot',
    'Find Multiple Hotspots', 'Image Pairing', 'Image Sequencing', 'Agamotto',
    'Image Juxtaposition', 'Image Slider', 'Collage', 'Accordion', 'Dialog Cards',
    'Flashcards', 'Audio', 'Audio Recorder', 'Timeline', 'Chart', 'Documentation Tool',
    'Iframe Embedder', 'The Chase', 'Crossword', 'Memory Game', 'Find the Words',
    'Sort the Paragraphs', 'Multipoll', 'Word Cloud', 'Emoji Cloud', 'Speak the Words',
    'Speak the Words Set', 'Structure Strip', 'Cornell Notes', 'KewAr Code', 'AR Scavenger',
  ];
  const listed = new Set(types.map((t) => t.name));
  const missing = required.filter((name) => !listed.has(name));
  assert.deepStrictEqual(missing, [], `missing from the registry: ${missing.join(', ')}`);
  assert(types.length >= required.length, `registry has ${types.length}, expected at least ${required.length}`);
});

check('no type is listed twice', () => {
  const names = types.map((t) => t.name);
  const duplicates = names.filter((name, i) => names.indexOf(name) !== i);
  assert.deepStrictEqual(duplicates, [], `duplicated: ${duplicates.join(', ')}`);
});

check('nothing is claimed as supported without verification', () => {
  const summary = registry.summary();
  assert.strictEqual(summary.fully_supported, 0,
    `${summary.fully_supported} type(s) are marked supported — a verification run must justify each one first`);
  const supported = types.filter((t) => t.status === registry.STATUS.SUPPORTED);
  assert.deepStrictEqual(supported, [], `unverified support claims: ${supported.map((t) => t.name).join(', ')}`);
});

check('every type is untested, not silently omitted', () => {
  const offLedger = types.filter((t) => t.status !== registry.STATUS.UNTESTED);
  assert.deepStrictEqual(offLedger.map((t) => `${t.name}:${t.status}`), [],
    'statuses changed without a verification run');
});

check('no library or version is invented', () => {
  const withLibrary = types.filter((t) => t.library !== null || t.version !== null);
  assert.deepStrictEqual(withLibrary.map((t) => t.name), [],
    'a library/version is recorded although no package is installed');
});

check('the capability flags start false', () => {
  for (const type of types) {
    assert.strictEqual(type.authoring, false, `${type.name}: authoring claimed`);
    assert.strictEqual(type.runtime, false, `${type.name}: runtime claimed`);
    assert.strictEqual(type.scoring, false, `${type.name}: scoring claimed`);
    assert.strictEqual(type.verified_at, null, `${type.name}: verified_at set`);
  }
});

check('every type belongs to a known category', () => {
  const known = new Set(registry.CATEGORIES.map((c) => c.key));
  for (const type of types) {
    assert(known.has(type.category), `${type.name}: unknown category ${type.category}`);
    assert(typeof type.notes === 'string' && type.notes.length > 0, `${type.name}: no note for the admin`);
  }
});

check('the summary counts add up to the registry size', () => {
  const summary = registry.summary();
  const total = Object.values(summary.counts).reduce((a, b) => a + b, 0);
  assert.strictEqual(total, summary.total, 'status counts do not sum to the total');
  assert.strictEqual(summary.total, types.length);
});

console.log(`\n${failed === 0 ? '\x1b[32m✅' : '\x1b[31m❌'} ${passed} passed, ${failed} failed\x1b[0m\n`);
process.exit(failed === 0 ? 0 : 1);
