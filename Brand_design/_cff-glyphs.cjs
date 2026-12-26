'use strict';
/**
 * cff-glyphs.cjs — extract glyph OUTLINES from the CFF font embedded in the
 * Acadynex brand PDF.
 *
 * WHY
 * ---------------------------------------------------------------------------
 * The supplied horizontal lockup SVGs (assets 4 and 5) draw the wordmark as a
 * LIVE <text> element in "NeulisSans-Medium". Neulis Sans is a proprietary
 * typeface (The Type Founders) and NO font file was supplied with the brand
 * pack — it is not installed on this machine and it is not in the repository.
 * A browser without it renders the wordmark in a fallback face, which is a
 * broken logo.
 *
 * The brand PDF, however, EMBEDS a subset of exactly that font
 * (GAMDCG+NeulisSans-Medium) as a Type1C/CFF program holding the glyphs the
 * wordmark needs. Interpreting those charstrings gives the TRUE outlines of
 * the supplied wordmark, which can then be shipped as vector paths: the
 * supplied artwork, made self-contained, with no font dependency and no
 * licensing question.
 *
 * This is not "redrawing" the logo — it is recovering the artwork that was
 * already supplied.
 *
 * Output: JSON with, for each requested character, an SVG path in a 1000-unit
 * em space (y up), plus the advance width.
 */

const fs = require('fs');
const zlib = require('zlib');

// ── PDF → CFF ────────────────────────────────────────────────────────────────
function extractType1C(pdfPath) {
  const pdf = fs.readFileSync(pdfPath);
  const raw = pdf.toString('latin1');
  const marker = raw.indexOf('/Subtype/Type1C');
  if (marker === -1) throw new Error('no /Subtype/Type1C in the PDF');
  const objStart = raw.lastIndexOf(' 0 obj', marker);
  const dictStart = raw.lastIndexOf('<<', objStart);
  const dictEnd = raw.indexOf('>>', marker);
  const dict = raw.slice(dictStart, dictEnd + 2);
  const streamMarker = raw.indexOf('stream', dictEnd);
  let start = streamMarker + 'stream'.length;
  if (raw[start] === '\r') start += 1;
  if (raw[start] === '\n') start += 1;
  const end = raw.indexOf('endstream', start);
  let bytes = pdf.subarray(start, end);
  if (/\/FlateDecode/.test(dict)) bytes = zlib.inflateSync(bytes);
  return bytes;
}

// ── CFF parsing ─────────────────────────────────────────────────────────────
const DICT_OPS = {
  0: 'version', 1: 'Notice', 2: 'FullName', 3: 'FamilyName', 4: 'Weight',
  5: 'FontBBox', 13: 'UniqueID', 14: 'XUID', 15: 'charset', 16: 'Encoding',
  17: 'CharStrings', 18: 'Private', 24: 'ROS', 25: 'CIDFontVersion',
  26: 'CIDFontMetrics', 27: 'CIDFontName', 28: 'CIDFontType',
  29: 'CIDCount', 30: 'UIDBase', 1230: 'SyntheticBase', 1231: 'PostScript',
};

function parseDict(b) {
  const out = {};
  const operands = [];
  let i = 0;
  while (i < b.length) {
    const v = b[i];
    if (v <= 21) {
      let op = v;
      i += 1;
      if (v === 12) { op = 1200 + b[i]; i += 1; }
      out[DICT_OPS[op] || `op${op}`] = operands.slice();
      operands.length = 0;
    } else if (v === 28) { operands.push(b.readInt16BE(i + 1)); i += 3; }
    else if (v === 29) { operands.push(b.readInt32BE(i + 1)); i += 5; }
    else if (v === 30) {
      let s = '';
      i += 1;
      while (i < b.length) {
        const byte = b[i]; i += 1;
        s += String.fromCharCode(byte);
        if ((byte & 0x0f) === 0x0f) break;
      }
      operands.push(parseFloat(s) || 0);
    } else if (v >= 32 && v <= 246) { operands.push(v - 139); i += 1; }
    else if (v >= 247 && v <= 250) { operands.push((v - 247) * 256 + b[i + 1] + 108); i += 2; }
    else if (v >= 251 && v <= 254) { operands.push(-(v - 251) * 256 - b[i + 1] - 108); i += 2; }
    else i += 1;
  }
  return out;
}

function parseCff(cff) {
  // CFF header: major(1) minor(1) hdrSize(1) offSize(1). hdrSize is the
  // offset of the FIRST structure (the Name INDEX) — it is byte 2, not 3.
  let p = cff[2];

  const readIndex = () => {
    const count = cff.readUInt16BE(p); p += 2;
    if (count === 0) return { items: [], count: 0 };
    const osz = cff[p]; p += 1;
    const raw = [];
    for (let i = 0; i <= count; i += 1) {
      let v = 0;
      for (let k = 0; k < osz; k += 1) v = (v << 8) | cff[p++];
      raw.push(v);
    }
    // Per the CFF spec the INDEX DATA begins immediately after the offset
    // array, and the offsets are 1-based. So item i lives at
    // dataStart + off[i] - 1, and the INDEX ends at dataStart + off[count] - 1.
    const dataStart = p;
    const items = [];
    for (let i = 0; i < count; i += 1) {
      items.push(cff.subarray(dataStart + raw[i] - 1, dataStart + raw[i + 1] - 1));
    }
    p = dataStart + raw[count] - 1;
    return { items, count };
  };

  const nameIndex = readIndex();
  const topIndex = readIndex();
  const stringIndex = readIndex();
  const gsubrIndex = readIndex();

  const top = parseDict(topIndex.items[0]);

  // charset: SIDs for each glyph (glyph 0 is .notdef).
  // Format 0 is a plain array of glyphCount-1 SIDs; formats 1 and 2 are
  // range-encoded. (This is NOT an INDEX — that was the bug.)
  let charsetSids = [];
  if (top.charset) {
    p = top.charset[0];
    const fmt = cff[p]; p += 1;
    if (fmt === 0) {
      // glyphCount-1 SIDs follow the format byte.
      for (let gid = 1; gid <= 29 && p + 2 <= cff.length; gid += 1) {
        charsetSids.push(cff.readUInt16BE(p)); p += 2;
      }
    } else if (fmt === 1 || fmt === 2) {
      let gid = 1;
      while (p < cff.length) {
        const first = cff.readUInt16BE(p); p += 2;
        if (fmt === 1) { const nLeft = cff[p]; p += 1; for (let k = 0; k <= nLeft; k += 1) { charsetSids.push(first + k); gid += 1; } }
        else { const nLeft = cff.readUInt16BE(p); p += 2; for (let k = 0; k <= nLeft; k += 1) { charsetSids.push(first + k); gid += 1; } }
        if (gid > 200) break;
      }
    }
  }

  // Private DICT + local subrs.
  // NOTE the operand order: the CFF spec writes Private as [size, offset],
  // NOT [offset, size].
  let priv = {};
  let localSubrs = { items: [], count: 0 };
  if (top.Private) {
    const privSize = top.Private[0];
    const privOff = top.Private[1];
    priv = parseDict(cff.subarray(privOff, privOff + privSize));
    if (priv.Subrs) {
      p = privOff + priv.Subrs[0];
      localSubrs = readIndex();
    }
  }

  // CharStrings.
  p = top.CharStrings[0];
  const charStrings = readIndex();

  return {
    name: nameIndex.items[0] ? nameIndex.items[0].toString('latin1').replace(/\0+$/, '') : '',
    top, priv, localSubrs, charStrings, charsetSids, gsubr: gsubrIndex,
  };
}

// ── Type 2 charstring interpreter ───────────────────────────────────────────
function bias(count) {
  if (count < 1240) return 107;
  if (count < 33900) return 1131;
  return 32768;
}

function interpretCharstring(cs, font) {
  const gsubBias = bias(font.gsubr.count);
  const lsubBias = bias(font.localSubrs.count);
  const defaultWidthX = font.priv.defaultWidthX !== undefined ? font.priv.defaultWidthX : 0;
  const nominalWidthX = font.priv.nominalWidthX !== undefined ? font.priv.nominalWidthX : 0;

  const stack = [];
  const stems = [];
  let x = 0;
  let y = 0;
  let nStems = 0;
  let width = null;
  let open = false;
  const path = [];
  let trans = [];       // pending rmoveto
  const out = [];       // finished contours

  const MOVETO = (nx, ny) => { x = nx; y = ny; };

  const moveTo = () => {
    if (open) { out.push(trans.join(' ')); trans = []; }
    trans.push(`M${round(x)} ${round(y)}`);
    open = true;
  };
  const lineTo = () => { trans.push(`L${round(x)} ${round(y)}`); };
  const curveTo = (x1, y1, x2, y2, x3, y3) => {
    trans.push(`C${round(x1)} ${round(y1)} ${round(x2)} ${round(y2)} ${round(x3)} ${round(y3)}`);
  };
  const round = (v) => Math.round(v * 100) / 100;

  function pushWidth(v) {
    if (width === null) width = v;
  }

  function run(code, subrs, subBias, depth) {
    if (depth > 10) throw new Error('subroutine recursion too deep');
    let i = 0;
    while (i < code.length) {
      const b = code[i];
      if (b >= 32 || b === 28) {
        // number
        let v;
        if (b === 28) { v = code.readInt16BE(i + 1); i += 3; }
        else if (b <= 246) { v = b - 139; i += 1; }
        else if (b <= 250) { v = (b - 247) * 256 + code[i + 1] + 108; i += 2; }
        else if (b <= 254) { v = -(b - 251) * 256 - code[i + 1] - 108; i += 2; }
        else { v = code.readInt32BE(i + 1) / 65536; i += 5; }
        stack.push(v);
        continue;
      }

      i += 1;
      switch (b) {
        case 1: { // hstem
          if (stack.length % 2 !== 0) { pushWidth(stack[0]); stack.shift(); }
          nStems += stack.length >> 1;
          stack.length = 0;
          break;
        }
        case 3: { // vstem
          if (stack.length % 2 !== 0) { pushWidth(stack[0]); stack.shift(); }
          nStems += stack.length >> 1;
          stack.length = 0;
          break;
        }
        case 18: { // hstemhm
          if (stack.length % 2 !== 0) { pushWidth(stack[0]); stack.shift(); }
          nStems += stack.length >> 1;
          stack.length = 0;
          break;
        }
        case 23: { // vstemhm
          if (stack.length % 2 !== 0) { pushWidth(stack[0]); stack.shift(); }
          nStems += stack.length >> 1;
          stack.length = 0;
          break;
        }
        case 19:   // hintmask
        case 20: { // cntrmask
          if (stack.length % 2 !== 0) { pushWidth(stack[0]); stack.shift(); }
          nStems += stack.length >> 1;
          stack.length = 0;
          i += (nStems + 7) >> 3;
          break;
        }
        case 21: { // rmoveto
          if (stack.length > 2) { pushWidth(stack[0]); stack.shift(); }
          MOVETO(x + stack[0], y + stack[1]);
          stack.length = 0;
          moveTo();
          break;
        }
        case 22: { // hmoveto
          if (stack.length > 1) { pushWidth(stack[0]); stack.shift(); }
          MOVETO(x + stack[0], y);
          stack.length = 0;
          moveTo();
          break;
        }
        case 4: { // vmoveto
          if (stack.length > 1) { pushWidth(stack[0]); stack.shift(); }
          MOVETO(x, y + stack[0]);
          stack.length = 0;
          moveTo();
          break;
        }
        case 5: { // rlineto
          for (let k = 0; k + 1 < stack.length; k += 2) {
            MOVETO(x + stack[k], y + stack[k + 1]);
            lineTo();
          }
          stack.length = 0;
          break;
        }
        case 6: { // hlineto
          for (let k = 0; k < stack.length; k += 1) {
            if (k % 2 === 0) MOVETO(x + stack[k], y);
            else MOVETO(x, y + stack[k]);
            lineTo();
          }
          stack.length = 0;
          break;
        }
        case 7: { // vlineto
          for (let k = 0; k < stack.length; k += 1) {
            if (k % 2 === 0) MOVETO(x, y + stack[k]);
            else MOVETO(x + stack[k], y);
            lineTo();
          }
          stack.length = 0;
          break;
        }
        case 8: { // rrcurveto
          for (let k = 0; k + 5 < stack.length; k += 6) {
            const x1 = x + stack[k]; const y1 = y + stack[k + 1];
            const x2 = x1 + stack[k + 2]; const y2 = y1 + stack[k + 3];
            const x3 = x2 + stack[k + 4]; const y3 = y2 + stack[k + 5];
            curveTo(x1, y1, x2, y2, x3, y3);
            MOVETO(x3, y3);
          }
          stack.length = 0;
          break;
        }
        case 24: { // rcurveline
          let k = 0;
          for (; k + 5 < stack.length - 2; k += 6) {
            const x1 = x + stack[k]; const y1 = y + stack[k + 1];
            const x2 = x1 + stack[k + 2]; const y2 = y1 + stack[k + 3];
            const x3 = x2 + stack[k + 4]; const y3 = y2 + stack[k + 5];
            curveTo(x1, y1, x2, y2, x3, y3);
            MOVETO(x3, y3);
          }
          MOVETO(x + stack[k], y + stack[k + 1]);
          lineTo();
          stack.length = 0;
          break;
        }
        case 25: { // rlinecurve
          let k = 0;
          for (; k + 1 < stack.length - 6; k += 2) {
            MOVETO(x + stack[k], y + stack[k + 1]);
            lineTo();
          }
          const x1 = x + stack[k]; const y1 = y + stack[k + 1];
          const x2 = x1 + stack[k + 2]; const y2 = y1 + stack[k + 3];
          const x3 = x2 + stack[k + 4]; const y3 = y2 + stack[k + 5];
          curveTo(x1, y1, x2, y2, x3, y3);
          MOVETO(x3, y3);
          stack.length = 0;
          break;
        }
        case 26: { // vvcurveto
          let k = 0;
          let d1 = 0;
          if (stack.length % 4 === 1) { d1 = stack[0]; k = 1; }
          for (; k + 3 < stack.length; k += 4) {
            const x1 = x + d1; const y1 = y + stack[k];
            const x2 = x1 + stack[k + 1]; const y2 = y1 + stack[k + 2];
            const x3 = x2; const y3 = y2 + stack[k + 3];
            curveTo(x1, y1, x2, y2, x3, y3);
            MOVETO(x3, y3);
            d1 = 0;
          }
          stack.length = 0;
          break;
        }
        case 27: { // hhcurveto
          let k = 0;
          let d1 = 0;
          if (stack.length % 4 === 1) { d1 = stack[0]; k = 1; }
          for (; k + 3 < stack.length; k += 4) {
            const x1 = x + stack[k]; const y1 = y + d1;
            const x2 = x1 + stack[k + 1]; const y2 = y1 + stack[k + 2];
            const x3 = x2 + stack[k + 3]; const y3 = y2;
            curveTo(x1, y1, x2, y2, x3, y3);
            MOVETO(x3, y3);
            d1 = 0;
          }
          stack.length = 0;
          break;
        }
        case 30: { // vhcurveto
          let k = 0;
          while (k + 3 < stack.length) {
            let x1; let y1; let x2; let y2; let x3; let y3;
            const last = k + 8 > stack.length;
            if (last) {
              x1 = x; y1 = y + stack[k]; x2 = x1 + stack[k + 1]; y2 = y1 + stack[k + 2];
              x3 = x2 + stack[k + 3]; y3 = y2;
            } else {
              x1 = x; y1 = y + stack[k]; x2 = x1 + stack[k + 1]; y2 = y1 + stack[k + 2];
              x3 = x2 + stack[k + 3]; y3 = y2 + stack[k + 4];
            }
            curveTo(x1, y1, x2, y2, x3, y3);
            MOVETO(x3, y3);
            k += 4;
          }
          stack.length = 0;
          break;
        }
        case 31: { // hvcurveto
          let k = 0;
          while (k + 3 < stack.length) {
            let x1; let y1; let x2; let y2; let x3; let y3;
            const last = k + 8 > stack.length;
            if (last) {
              x1 = x + stack[k]; y1 = y; x2 = x1 + stack[k + 1]; y2 = y1 + stack[k + 2];
              x3 = x2; y3 = y2 + stack[k + 3];
            } else {
              x1 = x + stack[k]; y1 = y; x2 = x1 + stack[k + 1]; y2 = y1 + stack[k + 2];
              x3 = x2 + stack[k + 3]; y3 = y2 + stack[k + 4];
            }
            curveTo(x1, y1, x2, y2, x3, y3);
            MOVETO(x3, y3);
            k += 4;
          }
          stack.length = 0;
          break;
        }
        case 10: { // callsubr
          const n = stack.pop();
          const idx = n + lsubBias;
          const sub = font.localSubrs.items[idx];
          if (sub) run(sub, font.localSubrs, lsubBias, depth + 1);
          break;
        }
        case 29: { // callgsubr
          const n = stack.pop();
          const idx = n + gsubBias;
          const sub = font.gsubr.items[idx];
          if (sub) run(sub, font.gsubr, gsubBias, depth + 1);
          break;
        }
        case 11: return; // return
        case 14: { // endchar
          if (open) { out.push(trans.join(' ')); trans = []; open = false; }
          stack.length = 0;
          return;
        }
        case 12: { // escape
          const b2 = code[i]; i += 1;
          switch (b2) {
            case 35: { // flex
              const s = stack;
              const startX = x; const startY = y;
              const c1x = startX + s[0]; const c1y = startY + s[1];
              const c2x = c1x + s[2]; const c2y = c1y + s[3];
              const jx = c2x + s[4]; const jy = c2y + s[5];
              curveTo(c1x, c1y, c2x, c2y, jx, jy);
              const c3x = jx + s[6]; const c3y = jy + s[7];
              const c4x = c3x + s[8]; const c4y = c3y + s[9];
              const endX = c4x + s[10]; const endY = c4y + s[11];
              curveTo(c3x, c3y, c4x, c4y, endX, endY);
              MOVETO(endX, endY);
              stack.length = 0;
              break;
            }
            case 34: { // hflex
              const s = stack;
              const startY = y;
              const c1x = x + s[0]; const c1y = y;
              const c2x = c1x + s[1]; const c2y = c1y + s[2];
              const jx = c2x + s[3]; const jy = c2y;
              curveTo(c1x, c1y, c2x, c2y, jx, jy);
              const c3x = jx + s[4]; const c3y = jy;
              const c4x = c3x + s[5]; const c4y = c3y;
              const endX = c4x + s[6]; const endY = c4y;
              curveTo(c3x, c3y, c4x, c4y, endX, endY);
              MOVETO(endX, endY);
              stack.length = 0;
              break;
            }
            case 36: { // hflex1
              const s = stack;
              const startY = y;
              const c1x = x + s[0]; const c1y = y;
              const c2x = c1x + s[1]; const c2y = c1y + s[2];
              const jx = c2x + s[3]; const jy = c2y + s[4];
              curveTo(c1x, c1y, c2x, c2y, jx, jy);
              const c3x = jx + s[5]; const c3y = c2y;
              const c4x = c3x + s[6]; const c4y = c3y;
              const endX = c4x + s[7]; const endY = startY;
              curveTo(c3x, c3y, c4x, c4y, endX, endY);
              MOVETO(endX, endY);
              stack.length = 0;
              break;
            }
            case 37: { // flex1
              const s = stack;
              const startX = x; const startY = y;
              const dx = 0; const dy = 0;
              let c1x; let c1y; let c2x; let c2y; let jx; let jy; let c3x; let c3y; let c4x; let c4y; let endX; let endY;
              const a = s[0]; const b = s[1]; const cc = s[2]; const d = s[3]; const e = s[4]; const f = s[5];
              const g = s[6]; const h = s[7];
              if (Math.abs(dx) > Math.abs(dy)) {
                c1x = startX + a; c1y = startY;
                c2x = c1x + b; c2y = c1y + cc;
                jx = c2x + d; jy = c2y;
                c3x = jx + e; c3y = jy;
                c4x = c3x + f; c4y = c3y + g;
                endX = c4x + h; endY = startY;
              } else {
                c1x = startX; c1y = startY + a;
                c2x = c1x + b; c2y = c1y + cc;
                jx = c2x; jy = c2y + d;
                c3x = jx + e; c3y = jy + f;
                c4x = c3x; c4y = c3y + g;
                endX = c4x; endY = c4y + h;
              }
              curveTo(c1x, c1y, c2x, c2y, jx, jy);
              curveTo(c3x, c3y, c4x, c4y, endX, endY);
              MOVETO(endX, endY);
              stack.length = 0;
              break;
            }
            default:
              stack.length = 0;
          }
          break;
        }
        default:
          stack.length = 0;
      }
    }
  }

  run(cs, font.localSubrs, lsubBias, 0);
  if (open) out.push(trans.join(' '));

  return {
    path: out.join(' '),
    advance: width === null ? nominalWidthX + 0 : width + nominalWidthX,
  };
}

// ── main ────────────────────────────────────────────────────────────────────
const pdfPath = process.argv[2];
const outPath = process.argv[3];

const cff = extractType1C(pdfPath);
const font = parseCff(cff);
console.log(`font: ${font.name}`);
console.log(`glyphs in charstrings: ${font.charStrings.count}`);
console.log(`top dict: ${JSON.stringify(font.top)}`);
console.log(`private: ${JSON.stringify(font.priv)}`);
console.log(`local subrs: ${font.localSubrs.count}, global subrs: ${font.gsubr.count}`);

// The PDF's /Differences maps CODE -> glyph name. The charset maps GID -> SID.
// We need the SID -> standard-string-name mapping to match names.
const STD_STRINGS = ['.notdef', 'space', 'exclam', 'quotedbl', 'numbersign', 'dollar',
  'percent', 'ampersand', 'quoteright', 'parenleft', 'parenright', 'asterisk', 'plus',
  'comma', 'hyphen', 'period', 'slash', 'zero', 'one', 'two', 'three', 'four', 'five',
  'six', 'seven', 'eight', 'nine', 'colon', 'semicolon', 'less', 'equal', 'greater',
  'question', 'at', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'K', 'L', 'M',
  'N', 'O', 'P', 'Q', 'R', 'S', 'T', 'U', 'V', 'W', 'X', 'Y', 'Z', 'bracketleft',
  'backslash', 'bracketright', 'asciicircum', 'underscore', 'quoteleft', 'a', 'b',
  'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l', 'm', 'n', 'o', 'p', 'q', 'r',
  's', 't', 'u', 'v', 'w', 'x', 'y', 'z', 'braceleft', 'bar', 'braceright',
  'asciitilde'];
const customStrings = font.top && font.stringIndexItems ? null : null;

// SID -> name: standard strings first, then the CFF String INDEX.
const sidName = (sid) => {
  if (sid < STD_STRINGS.length) return STD_STRINGS[sid];
  return null;
};

// gid -> name from the charset.
const gidName = [];
gidName[0] = '.notdef';
for (let i = 0; i < font.charsetSids.length; i += 1) {
  const sid = font.charsetSids[i];
  gidName[i + 1] = sidName(sid) || `sid${sid}`;
}
console.log('\ngid -> name');
for (let g = 0; g < gidName.length; g += 1) console.log(`  gid ${String(g).padStart(2)} = ${gidName[g]}`);

// Extract the glyphs we need.
const { interpret } = require('./_type2.cjs');
const WANT = new Set(['a', 'c', 'd', 'y', 'n', 'e', 'x']);
const out = {};
for (let g = 0; g < font.charStrings.count; g += 1) {
  const name = gidName[g];
  if (!name || !WANT.has(name)) continue;
  const res = interpret(font.charStrings.items[g], font);
  out[name] = res;
  console.log(`\n--- ${name} (gid ${g}) ---`);
  console.log(`  path: ${res.path.slice(0, 200)}${res.path.length > 200 ? '…' : ''}`);
}

// Advances come from the PDF /Widths, keyed by character CODE.
const WIDTHS = [645, 391, 646, 515, 592, 929, 899, 578, 236, 470, 249, 249, 596, 735,
  378, 586, 643, 565, 568, 638, 578, 541, 573, 612, 611, 569, 648, 601, 646];
const CODE_OF = { g: 3, t: 4, p: 5, seven: 6, eight: 7, m: 8, M: 9, S: 10, space: 11,
  s: 12, i: 13, l: 14, u: 15, N: 16, one: 17, four: 18, B: 19, two: 20, six: 21,
  zero: 22, five: 23, F: 24, x: 25, e: 26, n: 27, y: 28, d: 29, c: 30, a: 31 };
for (const [name, res] of Object.entries(out)) {
  res.advance = WIDTHS[CODE_OF[name] - 3];
}

fs.writeFileSync(outPath, JSON.stringify(out, null, 2));
console.log(`\nwrote ${Object.keys(out).length} glyph(s) to ${outPath}`);
