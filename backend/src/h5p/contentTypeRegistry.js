/**
 * contentTypeRegistry.js — the honest ledger of H5P support.
 *
 * WHY THIS EXISTS FIRST
 * The brief is explicit: a content type is "fully supported" only when its
 * authoring and learner workflows have been implemented AND verified in the
 * deployed environment. Nothing here is marked supported yet, because today the
 * platform has no official H5P runtime, no content-type libraries, no editor and
 * no .h5p package handling — only a hand-written renderer that approximates a
 * handful of types.
 *
 * That renderer must not be described as H5P support. So every type starts at
 * UNTESTED, and only a passing automated verification may move it. The statuses
 * are the vocabulary the brief asks for:
 *
 *   untested       — listed, nothing proven yet (the starting state for all)
 *   unsupported    — no runtime/library for it; do not advertise it
 *   partial        — some workflows exist, at least one is unverified
 *   incompatible   — library present but cannot run in this deployment
 *   supported      — authoring + learner + persistence verified in production
 *
 * `library` and `version` are filled in only when the real package is installed;
 * they are deliberately null everywhere today rather than guessed.
 */

'use strict';

const STATUS = Object.freeze({
  UNTESTED: 'untested',
  UNSUPPORTED: 'unsupported',
  PARTIAL: 'partial',
  INCOMPATIBLE: 'incompatible',
  SUPPORTED: 'supported',
});

/**
 * The categories and types requested, grouped the way the authoring UI should
 * present them. Every entry starts `untested` with no library attached.
 */
const CATEGORIES = [
  {
    key: 'multimedia',
    label: 'Multimedia & rich content',
    types: [
      'Branching Scenario',
      'Course Presentation',
      'Interactive Book',
      'Interactive Video',
      'Page',
      'Virtual Tour (360)',
    ],
  },
  {
    key: 'quiz',
    label: 'Quizzes & knowledge retrieval',
    types: [
      'Quiz (Question Set)',
      'Multiple Choice',
      'Single Choice Set',
      'True/False Question',
      'Arithmetic Quiz',
      'Summary',
    ],
  },
  {
    key: 'text',
    label: 'Text & writing',
    types: ['Fill in the Blanks', 'Complex Fill in the Blanks', 'Drag the Words', 'Mark the Words', 'Essay', 'Dictation'],
  },
  {
    key: 'visual',
    label: 'Image & visual interactives',
    types: [
      'Drag and Drop',
      'Image Hotspots',
      'Find the Hotspot',
      'Find Multiple Hotspots',
      'Image Pairing',
      'Image Sequencing',
      'Agamotto',
      'Image Juxtaposition',
      'Image Slider',
      'Collage',
    ],
  },
  {
    key: 'learning',
    label: 'Learning activities & media tools',
    types: [
      'Accordion',
      'Dialog Cards',
      'Flashcards',
      'Audio',
      'Audio Recorder',
      'Timeline',
      'Chart',
      'Documentation Tool',
      'Iframe Embedder',
    ],
  },
  {
    key: 'games',
    label: 'Games & engagement',
    types: [
      'The Chase',
      'Crossword',
      'Memory Game',
      'Find the Words',
      'Sort the Paragraphs',
      'Multipoll',
      'Word Cloud',
      'Emoji Cloud',
    ],
  },
  {
    key: 'special',
    label: 'Specialised learning tools',
    types: ['Speak the Words', 'Speak the Words Set', 'Structure Strip', 'Cornell Notes', 'KewAr Code', 'AR Scavenger'],
  },
];

function allTypes() {
  return CATEGORIES.flatMap((category) => category.types.map((name) => ({
    name,
    category: category.key,
    category_label: category.label,
    library: null,
    version: null,
    status: STATUS.UNTESTED,
    authoring: false,
    runtime: false,
    scoring: false,
    verified_at: null,
    notes: 'No official H5P runtime installed. Not executable.',
  })));
}

/** Counts per status, for the admin dashboard and the honest headline number. */
function summary() {
  const types = allTypes();
  const counts = Object.fromEntries(Object.values(STATUS).map((s) => [s, 0]));
  for (const type of types) counts[type.status] += 1;
  return {
    total: types.length,
    counts,
    // The only number that may ever be quoted as "H5P support".
    fully_supported: counts[STATUS.SUPPORTED],
  };
}

module.exports = { STATUS, CATEGORIES, allTypes, summary };
