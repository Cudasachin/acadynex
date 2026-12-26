#!/usr/bin/env node
/**
 * migrate-legacy-h5p.cjs — translate the pre-player custom JSON rows into
 * real H5P content.
 *
 * BACKGROUND. Before the official player was wired, teachers pasted
 * free-form JSON (`{"type": "flashcards", "cards": [...]}`) that only the
 * hand-written renderers understood — and two shapes in production never
 * rendered at all:
 *   - {"type": "flashcards", cards[]}        -> H5P.Dialogcards
 *   - {"type": "interactive_video", ...}     -> H5P.QuestionSet of Blanks
 *     (the checkpoints carry free-text Q&A but no video source, so a real
 *     InteractiveVideo is impossible; a question set preserves 100% of the
 *     authored questions and answers in an auto-graded form).
 *
 * SAFETY. Dry-run by default. --apply rewrites rows only after the
 * translated content renders cleanly through the real player; the original
 * JSON is preserved under metadata.legacy_source, and a render failure
 * restores the row and reports instead of leaving it half-migrated.
 *
 * Run inside the backend container (needs the DB pool + the volume):
 *   docker exec acadynex-backend node scripts/migrate-legacy-h5p.cjs --dry-run
 *   docker exec acadynex-backend node scripts/migrate-legacy-h5p.cjs --apply
 */

'use strict';

const crypto = require('crypto');
const pool = require('../src/config/database');
const bridge = require('../src/h5p/bridge');
const h5pRuntime = require('../src/h5p/runtime');

const LEGACY_TYPES = new Set(['flashcards', 'interactive_video']);

function escapeBlanksText(text) {
  return String(text || '')
    .replace(/\\/g, '\\\\')
    .replace(/\*/g, '\\*');
}

function translateFlashcards(json) {
  const cards = Array.isArray(json.cards) ? json.cards : [];
  if (cards.length === 0) return null;
  return {
    library: 'H5P.Dialogcards',
    params: {
      title: 'Flashcards',
      dialogs: cards.map((card) => ({
        text: String(card.front || ''),
        answer: String(card.back || ''),
      })),
    },
  };
}

function translateInteractiveVideo(json) {
  const checkpoints = Array.isArray(json.checkpoints) ? json.checkpoints : [];
  if (checkpoints.length === 0) return null;
  // No video source was ever stored, so this becomes the question set its
  // checkpoints always were: one auto-graded blank per checkpoint.
  const questions = checkpoints.map((checkpoint) => ({
    _kind: 'blanks',
    question: String(checkpoint.question || ''),
    answer: String(checkpoint.answer || ''),
  }));
  return { library: 'H5P.QuestionSet', questions };
}

function blanksParams(question, answer) {
  return {
    questions: [`${escapeBlanksText(question)} *${escapeBlanksText(answer)}*`],
  };
}

async function resolveLibrary(runtime, machineName) {
  const raw = await runtime.editor.libraryManager.listInstalledLibraries();
  const { normalizeLibraryList } = require('../src/h5p/runtime');
  const matches = normalizeLibraryList(raw)
    .filter((l) => (l.machineName || l.name) === machineName)
    .sort((a, b) => (b.majorVersion - a.majorVersion) || (b.minorVersion - a.minorVersion));
  const best = matches[0];
  if (!best) return null;
  return {
    machineName,
    majorVersion: best.majorVersion,
    minorVersion: best.minorVersion,
  };
}

async function buildTranslatedContent(runtime, row, json) {
  if (json.type === 'flashcards') {
    const translated = translateFlashcards(json);
    if (!translated) return { ok: false, error: 'no cards to translate' };
    const library = await resolveLibrary(runtime, 'H5P.Dialogcards');
    if (!library) return { ok: false, error: 'H5P.Dialogcards is not installed' };
    return {
      ok: true,
      library: `${library.machineName} ${library.majorVersion}.${library.minorVersion}`,
      libraryName: library.machineName,
      majorVersion: library.majorVersion,
      minorVersion: library.minorVersion,
      contentJson: { library: `${library.machineName} ${library.majorVersion}.${library.minorVersion}`, params: translated.params },
    };
  }
  if (json.type === 'interactive_video') {
    const translated = translateInteractiveVideo(json);
    if (!translated) return { ok: false, error: 'no checkpoints to translate' };
    const [questionSet, blanks] = await Promise.all([
      resolveLibrary(runtime, 'H5P.QuestionSet'),
      resolveLibrary(runtime, 'H5P.Blanks'),
    ]);
    if (!questionSet) return { ok: false, error: 'H5P.QuestionSet is not installed' };
    if (!blanks) return { ok: false, error: 'H5P.Blanks is not installed' };
    const blanksUber = `${blanks.machineName} ${blanks.majorVersion}.${blanks.minorVersion}`;
    const params = {
      questions: translated.questions.map((q) => ({
        library: blanksUber,
        params: blanksParams(q.question, q.answer),
        subContentId: crypto.randomUUID(),
      })),
    };
    const uber = `${questionSet.machineName} ${questionSet.majorVersion}.${questionSet.minorVersion}`;
    return {
      ok: true,
      library: uber,
      libraryName: questionSet.machineName,
      majorVersion: questionSet.majorVersion,
      minorVersion: questionSet.minorVersion,
      contentJson: { library: uber, params },
    };
  }
  return { ok: false, error: `unknown legacy type ${(json && json.type) || '?'}` };
}

async function main() {
  const apply = process.argv.includes('--apply');
  console.log(`Legacy H5P migration (${apply ? 'APPLY' : 'dry run'})`);

  const rows = await pool.query(
    `SELECT id, title, content_json, metadata FROM h5p_contents
      WHERE content_json IS NOT NULL AND (library_name IS NULL OR library_name = '')
      ORDER BY id`
  );
  const legacy = rows.rows.filter((row) => {
    const json = row.content_json;
    return json && typeof json === 'object' && LEGACY_TYPES.has(json.type);
  });
  console.log(`Rows without a library: ${rows.rows.length}, legacy custom shapes: ${legacy.length}`);
  if (legacy.length === 0) {
    await pool.end();
    return;
  }

  // Render-verification acts as a real staff member: the player enforces the
  // same membership rules as production playback, so a synthetic user would
  // fail closed. Any admin of the content's institute passes.
  const runtime = await h5pRuntime.getRuntime().catch((error) => {
    console.error(`FATAL: runtime failed to build: ${error.message}`);
    process.exitCode = 1;
    return null;
  });
  if (!runtime) {
    await pool.end();
    return;
  }
  const staff = await pool.query(
    `SELECT id, name, email, role, tenant_id FROM users WHERE role IN ('admin', 'sub_admin') ORDER BY id LIMIT 1`
  );
  if (staff.rows.length === 0) {
    console.error('FATAL: no staff user found to render-verify as.');
    await pool.end();
    process.exitCode = 1;
    return;
  }
  // Full LMS user shape: the permission check reads role + tenant_id, and
  // Lumi wants a string id.
  const actingUser = {
    id: String(staff.rows[0].id),
    name: staff.rows[0].name || 'Migration',
    email: staff.rows[0].email || '',
    role: staff.rows[0].role,
    tenant_id: staff.rows[0].tenant_id,
  };

  let migrated = 0;
  let failed = 0;
  for (const row of legacy) {
    const label = `#${row.id} ${JSON.stringify(row.title)} [${row.content_json.type}]`;
    const built = await buildTranslatedContent(runtime, row, row.content_json);
    if (!built.ok) {
      failed += 1;
      console.log(`  - ${label}: CANNOT TRANSLATE (${built.error})`);
      continue;
    }
    console.log(`  - ${label}: -> ${built.library}`);
    if (!apply) continue;

    const originalJson = row.content_json;
    const mergedMetadata = {
      ...((row.metadata && typeof row.metadata === 'object') ? row.metadata : {}),
      legacy_source: originalJson,
      migrated_at: new Date().toISOString(),
      migration_note: 'Translated from the pre-player custom JSON shape; original preserved here.',
    };
    // Verify through the real player BEFORE committing the row: sync a scratch
    // copy, render it, and only then write. A render failure restores nothing
    // because nothing was written yet.
    const probeRow = {
      ...row,
      content_json: built.contentJson,
      library_name: built.libraryName,
      library_major_version: built.majorVersion,
      library_minor_version: built.minorVersion,
      updated_at: new Date().toISOString(),
    };
    const synced = await bridge.ensureRuntimeContent(runtime, probeRow);
    if (!synced.ok) {
      failed += 1;
      console.log(`    render sync failed (${synced.error}); row untouched.`);
      continue;
    }
    try {
      await runtime.player.render(String(row.id), actingUser, 'en', {
        showDownloadButton: false,
        showEmbedButton: false,
        showFrame: false,
        showH5PIcon: false,
        showLicenseButton: false,
        showCopyButton: false,
      });
    } catch (error) {
      failed += 1;
      console.log(`    RENDER FAILED (${error.message}); row untouched.`);
      continue;
    }
    await pool.query(
      `UPDATE h5p_contents SET content_json = $1, metadata = $2, library_name = $3,
        library_major_version = $4, library_minor_version = $5, updated_at = CURRENT_TIMESTAMP
       WHERE id = $6`,
      [built.contentJson, mergedMetadata, built.libraryName, built.majorVersion, built.minorVersion, row.id]
    );
    migrated += 1;
    console.log('    migrated + render-verified.');
  }

  console.log(`Done. migrated: ${migrated}, failed: ${failed}.`);
  await pool.end();
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`FATAL: ${error && error.message ? error.message : error}`);
  process.exitCode = 1;
});
