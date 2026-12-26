'use strict';
/**
 * _rasterize.cjs — flatten SVG paths and fill them into an alpha mask.
 *
 * Used to render the SUPPLIED Acadynex mark into the raster launcher icons
 * (the legacy pre-API-26 mipmaps) and to validate the recovered wordmark
 * against the supplied raster.
 *
 * The flattener understands the full path grammar the supplied artwork uses:
 * absolute and relative M/L/C, and implicit repeated coordinate pairs.
 */

const fs = require('fs');
const zlib = require('zlib');

/** Parse an SVG path into absolute segments. */
function parsePath(d) {
  const tokens = d.match(/[MLCmmlcZz]|-?\d*\.?\d+(?:e[-+]?\d+)?/g) || [];
  const segs = [];
  let i = 0;
  let cmd = null;
  let cx = 0; let cy = 0; let sx = 0; let sy = 0;

  const num = () => Number(tokens[i++]);

  while (i < tokens.length) {
    const t = tokens[i];
    if (/^[MLCmmlcZz]$/.test(t)) { cmd = t; i += 1; if (t === 'Z' || t === 'z') { cx = sx; cy = sy; } continue; }
    switch (cmd) {
      case 'M': case 'm': {
        const x = num(); const y = num();
        const ax = cmd === 'M' ? x : cx + x;
        const ay = cmd === 'M' ? y : cy + y;
        segs.push({ type: 'M', x: ax, y: ay });
        cx = ax; cy = ay; sx = ax; sy = ay;
        cmd = cmd === 'M' ? 'L' : 'l';
        break;
      }
      case 'L': case 'l': {
        const x = num(); const y = num();
        const ax = cmd === 'L' ? x : cx + x;
        const ay = cmd === 'L' ? y : cy + y;
        segs.push({ type: 'L', x: ax, y: ay });
        cx = ax; cy = ay;
        break;
      }
      case 'C': case 'c': {
        const x1 = num(); const y1 = num();
        const x2 = num(); const y2 = num();
        const x3 = num(); const y3 = num();
        const ax1 = cmd === 'C' ? x1 : cx + x1;
        const ay1 = cmd === 'C' ? y1 : cy + y1;
        const ax2 = cmd === 'C' ? x2 : cx + x2;
        const ay2 = cmd === 'C' ? y2 : cy + y2;
        const ax3 = cmd === 'C' ? x3 : cx + x3;
        const ay3 = cmd === 'C' ? y3 : cy + y3;
        segs.push({ type: 'C', x1: ax1, y1: ay1, x2: ax2, y2: ay2, x: ax3, y: ay3 });
        cx = ax3; cy = ay3;
        break;
      }
      default:
        i += 1;
    }
  }
  return segs;
}

/** Flatten segments into polylines (one per subpath). */
function toPolylines(segs, steps = 20) {
  const lines = [];
  let cur = null;
  let cx = 0; let cy = 0;
  for (const s of segs) {
    if (s.type === 'M') {
      if (cur && cur.length > 1) lines.push(cur);
      cur = [[s.x, s.y]];
      cx = s.x; cy = s.y;
    } else if (s.type === 'L') {
      cur.push([s.x, s.y]);
      cx = s.x; cy = s.y;
    } else {
      const x0 = cx; const y0 = cy;
      for (let i = 1; i <= steps; i += 1) {
        const t = i / steps; const mt = 1 - t;
        cur.push([
          mt * mt * mt * x0 + 3 * mt * mt * t * s.x1 + 3 * mt * t * t * s.x2 + t * t * t * s.x,
          mt * mt * mt * y0 + 3 * mt * mt * t * s.y1 + 3 * mt * t * t * s.y2 + t * t * t * s.y,
        ]);
      }
      cx = s.x; cy = s.y;
    }
  }
  if (cur && cur.length > 1) lines.push(cur);
  return lines;
}

/** The ink bounding box of a path, in its own coordinate space. */
function inkBox(d) {
  const segs = parsePath(d);
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (const s of segs) {
    const pts = s.type === 'M' || s.type === 'L' ? [[s.x, s.y]] : [[s.x1, s.y1], [s.x2, s.y2], [s.x, s.y]];
    for (const [x, y] of pts) {
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
  }
  return { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY };
}

/**
 * Scanline-fill a set of closed polylines into an 8-bit coverage mask
 * (non-zero winding), at the requested pixel size.
 */
function fill(polylines, width, height, scale, offsetX, offsetY) {
  const mask = new Uint8Array(width * height);
  let minY = Infinity; let maxY = -Infinity;
  for (const line of polylines) {
    for (const [, y] of line) { if (y < minY) minY = y; if (y > maxY) maxY = y; }
  }
  const y0 = Math.max(0, Math.floor(minY));
  const y1 = Math.min(height - 1, Math.ceil(maxY));
  const xs = [];

  for (let y = y0; y <= y1; y += 1) {
    const sy = y + 0.5;
    xs.length = 0;
    for (const line of polylines) {
      const n = line.length;
      for (let i = 0; i < n; i += 1) {
        const [ax, ay] = line[i];
        const [bx, by] = line[(i + 1) % n];
        if ((ay <= sy && by > sy) || (by <= sy && ay > sy)) {
          const t = (sy - ay) / (by - ay);
          xs.push({ x: (ax + t * (bx - ax)) * scale + offsetX, dir: by > ay ? 1 : -1 });
        }
      }
    }
    if (!xs.length) continue;
    xs.sort((a, b) => a.x - b.x);
    let wind = 0;
    for (let i = 0; i < xs.length - 1; i += 1) {
      wind += xs[i].dir;
      if (wind !== 0) {
        const xa = Math.max(0, Math.ceil(xs[i].x - 0.5));
        const xb = Math.min(width - 1, Math.ceil(xs[i + 1].x - 0.5) - 1);
        for (let x = xa; x <= xb; x += 1) mask[y * width + x] = 255;
      }
    }
  }
  return mask;
}

// ── PNG encoding ─────────────────────────────────────────────────────────────
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** Encode an RGBA8 buffer as a PNG. */
function encodePng(rgba, width, height) {
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Box-filter a coverage mask down to a smaller square (for the launcher). */
function downsample(mask, from, to) {
  const out = new Uint8Array(to * to);
  const r = from / to;
  for (let y = 0; y < to; y += 1) {
    for (let x = 0; x < to; x += 1) {
      let sum = 0; let n = 0;
      const y0 = Math.floor(y * r); const y1 = Math.min(from, Math.ceil((y + 1) * r));
      const x0 = Math.floor(x * r); const x1 = Math.min(from, Math.ceil((x + 1) * r));
      for (let sy = y0; sy < y1; sy += 1) {
        for (let sx = x0; sx < x1; sx += 1) { sum += mask[sy * from + sx]; n += 1; }
      }
      out[y * to + x] = n ? Math.round(sum / n) : 0;
    }
  }
  return out;
}

module.exports = { parsePath, toPolylines, inkBox, fill, encodePng, downsample };
