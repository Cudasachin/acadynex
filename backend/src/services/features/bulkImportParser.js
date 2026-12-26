/**
 * bulkImportParser.js — reads a staff spreadsheet into normalised student rows.
 *
 * WHY THIS MOVED TO THE SERVER
 * ---------------------------------------------------------------------------
 * The bulk-import modal used to parse the uploaded file IN THE BROWSER, with
 * SheetJS (npm `xlsx@0.18.5`). Two problems, one of them serious:
 *
 * 1. SECURITY. The npm registry's last SheetJS release is unpatched — it
 *    carries CVE-2023-30533 (prototype pollution when parsing an untrusted
 *    workbook) and a ReDoS in its parser. The npm-published package has no
 *    fixed version; SheetJS moved patched builds to their own CDN, which
 *    means a self-hosted, possibly offline deployment cannot get the fix.
 *    The file being parsed is staff-supplied and therefore untrusted input,
 *    so this was a real prototype-pollution surface in the browser.
 *
 * 2. SIZE. SheetJS is ~430 KB (143 KB gzipped) shipped to EVERY visitor to
 *    read one admin's spreadsheet.
 *
 * Moving the parse to the server fixes both: the server already depends on
 * `exceljs`, which has no known advisory, and the 430 KB never reaches a
 * student or a parent's browser. It also puts the file-size limit, the row
 * limit and the validation where they can actually be enforced.
 *
 * WHAT CHANGED FOR THE USER
 * ---------------------------------------------------------------------------
 * `.xls` (the 1997 binary format) is no longer accepted. `exceljs` reads
 * `.xlsx` and `.csv`; the old binary format is a 2007 relic and Excel, Google
 * Sheets and LibreOffice all write `.xlsx` by default. The copy says ".csv and
 * .xlsx" — this makes it true.
 *
 * The CSV parser below is written from scratch and is RFC 4180 correct. The
 * hand-rolled splitter it replaces (and the one SheetJS replaced before that)
 * treated a single quote as a quote toggle, so a name like `D'Souza` flipped
 * quoting mid-field and every later column on that row shifted by one.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const MAX_ROWS = 500;
const MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB

/**
 * Column detection. The header row is matched loosely because every institute
 * names its columns differently ("Mobile", "Contact No", "Student Name").
 */
const COLUMN_HINTS = [
  { key: 'name', match: (h) => h.includes('name') },
  { key: 'email', match: (h) => h.includes('email') },
  { key: 'phone', match: (h) => h.includes('phone') || h.includes('mobile') || h.includes('contact') },
  { key: 'password', match: (h) => h.includes('pass') },
  { key: 'batch_id', match: (h) => h.includes('batch') },
];

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function headerKey(cell) {
  return String(cell ?? '').trim().toLowerCase();
}

/**
 * RFC 4180 CSV parser.
 *
 * The rule that matters: only the DOUBLE quote is a quote. A single quote is
 * an ordinary character, so `Fernando D'Souza` stays one field. Quoted fields
 * may contain the delimiter, newlines, and doubled quotes ("" → ").
 */
function parseCsv(text) {
  // Strip the UTF-8 BOM Excel writes; otherwise the first header cell is
  // "\ufeffname" and never matches the "name" hint.
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let i = 0;
  const len = text.length;

  while (i < len) {
    const ch = text[i];

    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i += 1; continue;
      }
      field += ch; i += 1; continue;
    }

    if (ch === '"' && field === '') {
      // A quote only opens a quoted field at the START of a field. Anywhere
      // else it is a literal quote, which is what makes `"2"" size"` and
      // `5" pipe` behave.
      inQuotes = true; i += 1; continue;
    }

    if (ch === ',') { row.push(field); field = ''; i += 1; continue; }
    if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field); field = '';
      rows.push(row); row = [];
      i += 1; continue;
    }
    if (ch === '\n') {
      row.push(field); field = '';
      rows.push(row); row = [];
      i += 1; continue;
    }

    field += ch; i += 1;
  }

  // The last row, if the file does not end with a newline.
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

/** Read an .xlsx workbook into an array-of-arrays, using exceljs. */
async function parseXlsx(filePath) {
  // Required lazily: the module is only needed on this path, and requiring it
  // at the top would load it for every request in the process.
  const ExcelJS = require('exceljs');
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);

  const sheet = workbook.worksheets[0];
  if (!sheet) throw new Error('This workbook has no sheets.');

  const rows = [];
  sheet.eachRow({ includeEmpty: false }, (worksheetRow) => {
    const values = [];
    // The row's own cell count, so trailing empty columns do not appear.
    const cellCount = worksheetRow.cellCount;
    for (let c = 1; c <= cellCount; c += 1) {
      const cell = worksheetRow.getCell(c);
      values.push(normaliseCell(cell.value));
    }
    rows.push(values);
  });

  return rows;
}

/** Turn an exceljs cell value into a plain string. */
function normaliseCell(value) {
  if (value === null || value === undefined) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') {
    // Rich text, formulas and hyperlinks arrive as objects.
    if (Array.isArray(value.richText)) return value.richText.map((r) => r.text).join('');
    if (value.text !== undefined) return String(value.text);
    if (value.result !== undefined) return String(value.result);
    if (value.hyperlink) return String(value.hyperlink);
    if (value.formula) return '';
    return '';
  }
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  return String(value);
}

/**
 * Turn a matrix of cells into the normalised, validated student rows the
 * import endpoint accepts.
 *
 * Returns `{ rows }` where each row carries its own validation result, so
 * the UI can show exactly which line failed and why — the same shape the
 * client-side parser produced.
 */
function buildRows(matrix) {
  if (!matrix || matrix.length < 2) {
    throw new Error('The selected file has no data rows.');
  }

  const headers = (matrix[0] || []).map(headerKey);
  const indexFor = (key) => {
    const hint = COLUMN_HINTS.find((c) => c.key === key);
    return headers.findIndex((h) => hint.match(h));
  };

  const idx = Object.fromEntries(COLUMN_HINTS.map((c) => [c.key, indexFor(c.key)]));
  if (idx.email === -1) throw new Error('The file must contain an "email" column.');

  const body = matrix
    .slice(1)
    .filter((r) => r.some((cell) => String(cell ?? '').trim() !== ''));

  if (body.length > MAX_ROWS) {
    throw new Error(
      `This file has ${body.length.toLocaleString('en-IN')} rows. The limit is ${MAX_ROWS} per import — split it into smaller sheets.`
    );
  }

  const seenEmails = new Set();
  const cell = (row, i) => (i === -1 ? '' : String(row[i] ?? '').trim());

  return body.map((row, i) => {
    const name = cell(row, idx.name);
    const email = cell(row, idx.email).toLowerCase();
    const phone = cell(row, idx.phone);
    const password = cell(row, idx.password);
    const batchId = cell(row, idx.batch_id);

    let error = null;
    if (!name) error = 'Missing name';
    else if (!email) error = 'Missing email';
    else if (!EMAIL_RE.test(email)) error = 'Invalid email format';
    else if (seenEmails.has(email)) error = 'Duplicate in file';
    if (email) seenEmails.add(email);

    return {
      // i + 2: the header is row 1 and spreadsheets are 1-based.
      rowNum: i + 2,
      name,
      email,
      phone,
      // No default password. The server generates a RANDOM one per student
      // when this is empty and returns it once, so the admin can distribute
      // it. A shared default here would re-introduce the published password
      // for every imported student.
      password: password || '',
      batch_id: batchId,
      isValid: !error,
      error,
    };
  });
}

/**
 * Parse an uploaded spreadsheet and return the normalised rows.
 *
 * @param {string} filePath  the file on disk
 * @param {string} originalName  the uploaded filename (for the extension)
 * @returns {Promise<{rows: object[], format: string}>}
 */
async function parseSpreadsheet(filePath, originalName) {
  const ext = path.extname(originalName || '').toLowerCase();
  const stat = fs.statSync(filePath);

  if (stat.size > MAX_FILE_BYTES) {
    throw new Error(
      `That file is ${(stat.size / (1024 * 1024)).toFixed(1)} MB. The limit is ${MAX_FILE_BYTES / (1024 * 1024)} MB.`
    );
  }

  let matrix;
  let format;

  if (ext === '.csv') {
    format = 'csv';
    // utf8 is right for the overwhelming majority of Indian institute sheets,
    // and a latin1 mis-read shows as mojibake in names rather than an error.
    matrix = parseCsv(fs.readFileSync(filePath, 'utf8'));
  } else if (ext === '.xlsx') {
    format = 'xlsx';
    matrix = await parseXlsx(filePath);
  } else {
    throw new Error('Choose a .csv or .xlsx file.');
  }

  return { rows: buildRows(matrix), format };
}

module.exports = {
  MAX_ROWS,
  MAX_FILE_BYTES,
  COLUMN_HINTS,
  parseCsv,
  parseXlsx,
  buildRows,
  parseSpreadsheet,
};
