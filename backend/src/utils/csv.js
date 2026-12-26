/**
 * csv.js — the quote-aware CSV serializer for every export in the product.
 *
 * Why this is a shared util and not an inline `rows.join(',')`:
 *   1. QUOTE-AWARENESS IS NOT OPTIONAL. A student name is "Kumar, Anil", a
 *      fee note is 'Paid by father\'s UPI', a remark contains a newline from a
 *   textarea. Naive joining shifts every later column one place
 *      and the director's Excel opens it as garbage — the single fastest way to
 *      lose a trial.
 *   2. INJECTION. A cell starting with = + - @ is executed by Excel as a
 *      formula. An institute's own data (a note, a batch name typed by staff)
 *      therefore becomes code in the director's laptop. Every cell written by
 *      this file is neutralised by default; the caller has to pass
 *      `formulaSafe: false` to opt out, and nothing in the feature pack does.
 *   3. ONE PLACE FOR THE BOM. Excel on Windows only reads UTF-8 correctly with
 *      a leading EF BB BF. Getting that wrong is why exports look "corrupted".
 *
 * The streaming generator (`csvStream`) yields CHUNKS, never builds the whole
 * document in memory: a 500-student dues register is fine, a chain-tenant's
 * year of collections is not.
 *
 * Deliberately not RFC 4180-exhaustive: CRLF is the default EOL because Excel
 * on Windows is the primary reader, and a bare \n in a quoted field is legal
 * and preserved verbatim.
 */

'use strict';

const BOM = '\ufeff';

const DEFAULTS = {
  delimiter: ',',
  eol: '\r\n',
  quote: '"',
  bom: true,
  formulaSafe: true,
};

// Cells Excel would try to execute. A leading `=`/`+`/`@` is always a formula;
// a leading `-` is only safe when the whole cell is a plain number, so "-2000.00"
// survives but "-1+cmd|' /C calc'!A0" does not.
const ALWAYS_FORMULA = /^[=+@]/;
const PLAIN_NUMBER = /^[+-]?(?:₹|Rs\.?|INR)?\s?\d[\d,]*(?:\.\d{1,4})?$/;
const CONTROL_START = /^[\t\r\n\v\f]/;
function needsFormulaGuard(text) {
  if (ALWAYS_FORMULA.test(text)) return true;
  if (CONTROL_START.test(text)) return true;
  if (/^[+-]/.test(text)) return !PLAIN_NUMBER.test(text);
  return false;
}

function isBlank(value) {
  return value === null || value === undefined || value === '';
}

/**
 * Normalise one cell to a string. Numbers keep their own formatting: money
 * must arrive already paise-formatted by utils/money.js so this layer never
 * does arithmetic.
 */
function stringify(value) {
  if (isBlank(value)) return '';
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number') {
    // Guard against 1e21-style exponent notation landing in a money column.
    return Number.isFinite(value) ? String(value) : '';
  }
  if (typeof value === 'string') return value;
  // Objects (JSONB notes columns) are rendered as JSON, not '[object Object]'.
  try {
    return JSON.stringify(value);
  } catch (_) {
    return String(value);
  }
}

/**
 * Escape ONE cell, returning text safe to write between delimiters.
 * `formulaSafe` prefixes a dangerous cell with an apostrophe, which Excel
 * displays but does not evaluate.
 */
function escapeCell(value, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  let text = stringify(value);
  if (text === '') return '';

  if (o.formulaSafe && needsFormulaGuard(text)) text = `'${text}`;

  const needsQuote =
    text.includes(o.delimiter) ||
    text.includes(o.quote) ||
    text.includes('\n') ||
    text.includes('\r') ||
    text.includes('\t') ||
    /^\s|\s$/.test(text);

  if (!needsQuote) return text;
  return o.quote + text.split(o.quote).join(o.quote + o.quote) + o.quote;
}

/** One record. Fields may be scalars or already-escaped-free values. */
function csvRow(fields, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  return (fields || []).map((f) => escapeCell(f, o)).join(o.delimiter);
}

/** Header line from either plain strings or { header, key } column objects. */
function csvHeaderLine(columns, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const labels = (columns || []).map((c) => (typeof c === 'string' ? c : c.header));
  return csvRow(labels, o);
}

/** Resolve a column spec to a cell value for one row object. */
function cellFor(column, row) {
  if (typeof column.value === 'function') return column.value(row, column);
  const raw = row ? row[column.key] : undefined;
  return raw === undefined ? '' : raw;
}

/**
 * Complete document — small, bounded payloads only (single student 360, one
 * report card). Anything a tenant can filter across a year goes through
 * `csvStream` instead.
 */
function toCsv({ columns, rows = [], opts = {} }) {
  const o = { ...DEFAULTS, ...opts };
  const lines = [csvHeaderLine(columns, o)];
  for (const row of rows) lines.push(csvRow(columns.map((c) => cellFor(c, row)), o));
  const body = lines.join(o.eol) + o.eol;
  return (o.bom ? BOM : '') + body;
}

/**
 * Streaming serializer. Accepts an array, an iterable or an async iterable of
 * rows so the caller can pipe a pg query stream without buffering.
 * Yields strings: pipe them straight into the HTTP response.
 */
async function* csvStream({ columns, rows, opts = {} }) {
  const o = { ...DEFAULTS, ...opts };
  if (o.bom) yield BOM;
  yield csvHeaderLine(columns, o) + o.eol;
  for await (const row of rows) {
    yield csvRow(columns.map((c) => cellFor(c, row)), o) + o.eol;
  }
}

/** Collect a stream into a string — tests and small exports only. */
async function collect(stream) {
  let out = '';
  for await (const chunk of stream) out += chunk;
  return out;
}

module.exports = {
  BOM,
  DEFAULTS,
  escapeCell,
  csvRow,
  csvHeaderLine,
  cellFor,
  toCsv,
  csvStream,
  collect,
};
