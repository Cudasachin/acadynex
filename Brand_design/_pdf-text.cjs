'use strict';
/**
 * pdf-text.cjs — a minimal PDF text extractor.
 *
 * No PDF library is available in this environment, so this reads the file
 * directly: locate every stream, inflate the FlateDecode ones, and pull the
 * text out of the content-stream text operators (Tj, TJ, ' and ").
 *
 * It is not a general PDF parser — it is a brand-guide reader, which is all
 * this needs.
 *
 * Usage: node scripts/pdf-text.cjs <file.pdf>
 */

const fs = require('fs');
const zlib = require('zlib');

const file = process.argv[2];
if (!file) {
  console.error('usage: node pdf-text.cjs <file.pdf>');
  process.exit(1);
}

const buf = fs.readFileSync(file);
const raw = buf.toString('latin1');

// ── 1. pull every stream's bytes out ────────────────────────────────────────
const streams = [];
const streamRe = /stream\r?\n/g;
let m;
while ((m = streamRe.exec(raw)) !== null) {
  const start = m.index + m[0].length;
  const end = raw.indexOf('endstream', start);
  if (end === -1) continue;
  let bytes = buf.subarray(start, end);

  // Try to inflate; if it is not a flate stream keep the raw bytes.
  const dictStart = raw.lastIndexOf('<<', m.index);
  const dict = dictStart === -1 ? '' : raw.slice(dictStart, m.index);
  if (/\/FlateDecode/.test(dict)) {
    try {
      bytes = zlib.inflateSync(bytes);
    } catch (_) {
      try {
        bytes = zlib.inflateRawSync(bytes);
      } catch (_) {
        /* keep raw */
      }
    }
  }
  streams.push(bytes.toString('latin1'));
  streamRe.lastIndex = end;
}

// ── 2. decode the text operators ────────────────────────────────────────────
function decodeText(s) {
  const out = [];
  // A literal string: ( ... ) with escapes.
  const lit = /\(((?:\\.|[^\\()])*)\)/g;
  let mm;
  while ((mm = lit.exec(s)) !== null) {
    out.push(mm[1]
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\([()\\])/g, '$1')
      .replace(/\\(\d{1,3})/g, (_, o) => String.fromCharCode(parseInt(o, 8))));
  }
  return out.join('');
}

function extractOps(content) {
  const lines = [];
  // Walk the content stream line by line, keeping the current text position.
  const tj = /BT([\s\S]*?)ET/g;
  let block;
  while ((block = tj.exec(content)) !== null) {
    const body = block[1];
    // Each show-text operator becomes one line.
    const ops = body.split(/(?=\bTj\b)|(?=\bTJ\b)|(?=\bTd\b)|(?=\bTD\b)|(?=\bT\*\b)/);
    let current = '';
    for (const op of ops) {
      if (/\bT[jJ]\b/.test(op)) {
        current += decodeText(op);
      } else if (/\bTd\b|\bTD\b|\bT\*/.test(op)) {
        if (current.trim()) lines.push(current.trim());
        current = '';
      }
    }
    if (current.trim()) lines.push(current.trim());
  }
  return lines;
}

const all = [];
for (const s of streams) {
  if (!/(Tj|TJ|BT)/.test(s)) continue;
  for (const line of extractOps(s)) all.push(line);
}

if (all.length === 0) {
  // Some producers put the text in uncompressed streams the filter missed.
  const loose = raw.match(/\(((?:\\.|[^\\()])*)\)\s*Tj/g) || [];
  for (const l of loose) all.push(decodeText(l));
}

console.log(all.join('\n'));
