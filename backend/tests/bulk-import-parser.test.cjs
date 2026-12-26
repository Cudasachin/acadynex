/**
 * bulk-import-parser.test.cjs — reading a staff spreadsheet, correctly.
 *
 * NO DATABASE. The parser is pure over a file path, and the CSV half is pure
 * over a string.
 *
 * WHAT IS PINNED, AND WHY IT MATTERS
 *   The CSV parser is the third implementation of this logic in this codebase,
 *   and the two before it were both wrong:
 *
 *   - The hand-rolled splitter treated a SINGLE quote as a quote toggle, so
 *     `Fernando D'Souza` flipped quoting mid-field and every later column on
 *     that row shifted by one. The roster for a whole batch was then imported
 *     with the wrong phone numbers in the wrong columns.
 *   - The browser-side SheetJS parser inherited the same family of bug, and
 *     brought an unpatched prototype-pollution advisory with it.
 *
 *   So the rules are pinned here: a single quote is an ordinary character, a
 *   double quote is a quote, a quoted field may contain a delimiter or a
 *   newline, a doubled quote is one literal quote, and the UTF-8 BOM Excel
 *   writes must not turn the first header cell into "﻿name" (which would
 *   silently lose the name column of every roster).
 *
 * Run: node backend/tests/bulk-import-parser.test.cjs
 */

'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');

const backendRoot = path.resolve(__dirname, '..');
const dbPath = path.join(backendRoot, 'src', 'config', 'database.js');

// The parser requires the pool only transitively; stub it so requiring the
// module never opens a connection.
require.cache[dbPath] = {
  id: dbPath,
  filename: dbPath,
  loaded: true,
  exports: {
    query: async () => ({ rows: [], rowCount: 0 }),
    connect: async () => ({ query: async () => ({ rows: [], rowCount: 0 }), release() {} }),
    release: () => {},
    on: () => {},
  },
};

const parser = require('../src/services/features/bulkImportParser');

let passed = 0;
let failed = 0;
function check(label, condition, detail = '') {
  if (condition) {
    passed++;
    console.log(`  ✅ ${label}`);
  } else {
    failed++;
    console.log(`  ❌ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}
function eq(label, actual, expected) {
  check(label, JSON.stringify(actual) === JSON.stringify(expected),
    `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
}

console.log('\nBULK IMPORT PARSER\n');

// ── the apostrophe case that broke every previous implementation ─────────────
{
  const rows = parser.parseCsv(
    'name,email,phone,batch_id\r\n' +
    '"Fernando D\'Souza",fernando@example.com,+919876543210,7\r\n'
  );
  eq('a name with an apostrophe is one field', rows[1][0], "Fernando D'Souza");
  eq('…and the later columns did not shift', rows[1][3], '7');
}

// ── a name with a comma ──────────────────────────────────────────────────────
{
  const rows = parser.parseCsv('name,email\r\n"Kumar, Anil",anil@example.com\r\n');
  eq('a quoted name containing a comma stays one field', rows[1][0], 'Kumar, Anil');
  eq('…and the next column is intact', rows[1][1], 'anil@example.com');
}

// ── an unquoted comma in a name is two fields (correct CSV semantics) ───────
{
  const rows = parser.parseCsv('name,email\r\nKumar, Anil,anil@example.com\r\n');
  eq('an unquoted comma splits, as CSV requires', rows[1].length, 3);
}

// ── doubled quotes ───────────────────────────────────────────────────────────
{
  const rows = parser.parseCsv('name,email\r\n"2"" size pipe",x@example.com\r\n');
  eq('a doubled quote is one literal quote', rows[1][0], '2" size pipe');
}

// ── a quoted field containing a newline ──────────────────────────────────────
{
  const rows = parser.parseCsv('name,message\r\n"Ana\r\nSingh","line one\r\nline two"\r\n');
  eq('a quoted newline does not end the row', rows.length, 2);
  eq('the newline is preserved inside the field', rows[1][0], 'Ana\r\nSingh');
}

// ── line endings ─────────────────────────────────────────────────────────────
{
  eq('CRLF rows split correctly', parser.parseCsv('a,b\r\nc,d\r\n').length, 2);
  eq('LF rows split correctly', parser.parseCsv('a,b\nc,d\n').length, 2);
  eq('a file with no trailing newline still yields its last row',
    parser.parseCsv('a,b\nc,d').length, 2);
}

// ── the BOM ──────────────────────────────────────────────────────────────────
{
  const rows = parser.parseCsv('\ufeffname,email\r\nAna,ana@example.com\r\n');
  eq('the UTF-8 BOM does not corrupt the first header', rows[0][0], 'name');
}

// ── the header detection ─────────────────────────────────────────────────────
{
  const matrix = [
    ['Student Name', 'Email Address', 'Mobile Number', 'Batch'],
    ['Ana Rao', 'ana@example.com', '+919876543210', '3'],
    ['Bad Row', 'not-an-email', '', ''],
  ];
  const rows = parser.buildRows(matrix);
  eq('every data row is returned', rows.length, 2);
  eq('a loose "Student Name" header still maps to name', rows[0].name, 'Ana Rao');
  eq('a loose "Email Address" header still maps to email', rows[0].email, 'ana@example.com');
  eq('a loose "Mobile Number" header still maps to phone', rows[0].phone, '+919876543210');
  eq('the row number counts the header as row 1', rows[0].rowNum, 2);
  check('a valid row is valid', rows[0].isValid === true);
  check('an invalid email is rejected', rows[1].isValid === false, rows[1].error);
}

// ── a missing email column is a hard error ───────────────────────────────────
{
  let threw = null;
  try {
    parser.buildRows([['name', 'phone'], ['Ana', '123']]);
  } catch (e) { threw = e; }
  check('a file with no email column is refused', !!threw);
  check('…with a message that says so', threw && /email/i.test(threw.message), threw && threw.message);
}

// ── duplicate emails inside one file ─────────────────────────────────────────
{
  const matrix = [
    ['name', 'email'],
    ['Ana', 'ana@example.com'],
    ['Ana again', 'ANA@example.com'],
  ];
  const rows = parser.buildRows(matrix);
  check('a duplicate email inside the file is flagged', rows[1].isValid === false, rows[1].error);
  check('…as a duplicate', /duplicate/i.test(rows[1].error || ''), rows[1].error);
}

// ── the row limit ────────────────────────────────────────────────────────────
{
  const matrix = [['name', 'email']];
  for (let i = 0; i < parser.MAX_ROWS + 10; i += 1) matrix.push([`S${i}`, `s${i}@example.com`]);
  let threw = null;
  try { parser.buildRows(matrix); } catch (e) { threw = e; }
  check('an oversized file is refused', !!threw);
  check('…and the message states the limit', threw && threw.message.includes(String(parser.MAX_ROWS)), threw && threw.message);
}

// ── the file-level entry point ───────────────────────────────────────────────
(async () => {
  {
    const tmp = path.join(os.tmpdir(), `acadynex-bulk-${process.pid}.csv`);
    fs.writeFileSync(tmp, 'name,email,phone\r\n"Fernando D\'Souza",f@example.com,+91\r\n', 'utf8');
    try {
      const result = await parser.parseSpreadsheet(tmp, 'roster.csv');
      eq('a .csv file is parsed', result.format, 'csv');
      eq('the row is returned', result.rows.length, 1);
      eq('the apostrophe survives the round trip', result.rows[0].name, "Fernando D'Souza");
    } finally {
      fs.unlinkSync(tmp);
    }
  }
  {
    const tmp = path.join(os.tmpdir(), `acadynex-bulk-${process.pid}.xls`);
    fs.writeFileSync(tmp, 'name,email\r\nAna,a@example.com\r\n', 'utf8');
    // The legacy .xls (1997 binary) format is refused rather than mis-read.
    let err = null;
    try {
      await parser.parseSpreadsheet(tmp, 'roster.xls');
    } catch (e) {
      err = e;
    }
    check('the legacy .xls format is refused with a clear message',
      !!err && /\.csv or \.xlsx/i.test(err.message), err && err.message);
    fs.unlinkSync(tmp);
  }

  console.log(`\n${failed === 0 ? '✅' : '❌'} ${passed} passed, ${failed} failed\n`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((err) => {
  console.error('bulk-import-parser test crashed:', err);
  process.exit(1);
});
