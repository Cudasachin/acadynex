/**
 * fix_languages.js — one-off data normalisation for the `language` text column.
 *
 * Run: node fix_languages.js      (reads backend/.env)
 *
 * HISTORY / BUG FIXED HERE:
 * this script used to issue
 *     UPDATE batches SET language = INITCAP(...) WHERE language IS NOT NULL
 * but `batches` has NO `language` column — languages live on `courses.language_id`
 * and `course_levels.level`, with `demo_requests.language` holding free text.
 * The statement raised `column "language" does not exist`, the error was caught
 * by the outer try/catch, and the remaining statements never ran — so the script
 * reported failure while appearing to "work", and courses/demo_requests were
 * left un-normalised.
 *
 * The batches statement is therefore gone. Courses (authoritative) and demo
 * requests (free text, still used by the public demo-request form) are kept.
 */

require('dotenv').config();
const pool = require('./src/config/database');

const STATEMENTS = [
  {
    label: 'courses.language (INITCAP of lower/trim)',
    sql: `
      UPDATE courses
         SET language = INITCAP(LOWER(TRIM(language)))
       WHERE language IS NOT NULL
         AND language <> INITCAP(LOWER(TRIM(language)))
    `,
  },
  {
    label: 'demo_requests.language (INITCAP of lower/trim)',
    sql: `
      UPDATE demo_requests
         SET language = INITCAP(LOWER(TRIM(language)))
       WHERE language IS NOT NULL
         AND language <> INITCAP(LOWER(TRIM(language)))
    `,
  },
  {
    label: 'users.name (collapse double spaces)',
    sql: `
      UPDATE users
         SET name = regexp_replace(TRIM(name), '\\s+', ' ', 'g')
       WHERE name IS NOT NULL
         AND name <> regexp_replace(TRIM(name), '\\s+', ' ', 'g')
    `,
  },
];

async function run() {
  let failed = 0;

  for (const { label, sql } of STATEMENTS) {
    try {
      const res = await pool.query(sql);
      console.log(`✅ ${label} — ${res.rowCount} row(s) updated`);
    } catch (err) {
      // Report and continue so one bad statement cannot mask the others.
      failed++;
      console.error(`❌ ${label} — ${err.message}`);
    }
  }

  await pool.end();
  if (failed > 0) {
    console.error(`\n${failed} statement(s) failed.`);
    process.exit(1);
  }
  console.log('\nLanguage normalisation complete.');
  process.exit(0);
}

run();
