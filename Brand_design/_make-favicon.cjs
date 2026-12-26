'use strict';
/**
 * _make-favicon.cjs — build the Acadynex favicon and app icon from the
 * SUPPLIED mark artwork.
 *
 * The mark is used verbatim (its three paths, copied out of the supplied SVG);
 * only the framing is added — a navy rounded square for the app icon, and a
 * transparent square for the favicon.
 *
 * Outputs:
 *   frontend/public/favicon.svg        — the mark on a transparent field
 *   frontend/public/brand/acadynex-appicon.svg — the light mark on navy
 *   frontend/public/apple-touch-icon.png — rasterised app icon (from the
 *                                        supplied PNG mark, recoloured by
 *                                        compositing the alpha channel over
 *                                        navy — NOT a CSS filter)
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const NAVY = '#2b4162';
const LIGHT = '#f5f0f6';

const src = fs.readFileSync(path.join(__dirname, 'Asset 2acadynexlogo.svg'), 'utf8');
const markPaths = [...src.matchAll(/<path class="cls-1" d="([^"]+)"/g)].map((m) => m[1]);
if (markPaths.length !== 3) throw new Error(`expected 3 mark paths, got ${markPaths.length}`);

const MARK_W = 604.4;
const MARK_H = 398.49;

// ── favicon: the mark alone, on a transparent field ─────────────────────────
// The mark's own aspect ratio (1.517) is preserved inside a 64x64 square, with
// the padding the brand sheet uses.
{
  const inner = 52;
  const scale = inner / MARK_W;
  const h = MARK_H * scale;
  const dx = (64 - inner) / 2;
  const dy = (64 - h) / 2;
  const g = markPaths.map((d) => `    <path d="${d}"/>`).join('\n');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" role="img" aria-label="Acadynex">
  <title>Acadynex</title>
  <g transform="translate(${dx.toFixed(3)} ${dy.toFixed(3)}) scale(${scale.toFixed(6)})" fill="${NAVY}">
${g}
  </g>
</svg>
`;
  fs.writeFileSync(path.join(__dirname, '..', 'frontend', 'public', 'favicon.svg'), svg);
  console.log('wrote frontend/public/favicon.svg');
}

// ── app icon: the light mark on a navy rounded square ───────────────────────
{
  const pad = 10;
  const inner = 64 - pad * 2;
  const scale = inner / MARK_W;
  const h = MARK_H * scale;
  const dx = pad;
  const dy = (64 - h) / 2;
  const g = markPaths.map((d) => `    <path d="${d}"/>`).join('\n');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64" role="img" aria-label="Acadynex">
  <title>Acadynex</title>
  <rect width="64" height="64" rx="14" fill="${NAVY}"/>
  <g transform="translate(${dx.toFixed(3)} ${dy.toFixed(3)}) scale(${scale.toFixed(6)})" fill="${LIGHT}">
${g}
  </g>
</svg>
`;
  fs.writeFileSync(path.join(__dirname, '..', 'frontend', 'public', 'brand', 'acadynex-appicon.svg'), svg);
  console.log('wrote frontend/public/brand/acadynex-appicon.svg');
}

// ── apple-touch-icon: the supplied PNG mark, composited over navy ───────────
// The PNG is the light-coloured mark with an alpha channel. Compositing that
// alpha over navy is the same operation a designer does when exporting the
// mark for a dark tile — NOT a CSS filter (which would also invert the
// antialiased edges and produce a halo).
{
  const file = path.join(__dirname, 'Asset 3acadynext.png');
  const b = fs.readFileSync(file);
  let off = 8; let width = 0; let height = 0; let colorType = 6;
  const idat = [];
  while (off < b.length) {
    const len = b.readUInt32BE(off);
    const type = b.subarray(off + 4, off + 8).toString('latin1');
    const data = b.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); colorType = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const ch = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  const stride = width * ch;
  const px = Buffer.alloc(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos]; pos += 1;
    const line = raw.subarray(pos, pos + stride); pos += stride;
    const cur = px.subarray(y * stride, (y + 1) * stride);
    const prev = y > 0 ? px.subarray((y - 1) * stride, y * stride) : null;
    for (let x = 0; x < stride; x += 1) {
      const a = x >= ch ? cur[x - ch] : 0;
      const bb = prev ? prev[x] : 0;
      const c = prev && x >= ch ? prev[x - ch] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += bb;
      else if (filter === 3) v += Math.floor((a + bb) / 2);
      else if (filter === 4) {
        const p = a + bb - c;
        const pa = Math.abs(p - a); const pb = Math.abs(p - bb); const pc = Math.abs(p - c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? bb : c);
      }
      cur[x] = v & 0xff;
    }
  }

  const N = 180; // the touch-icon size
  const out = Buffer.alloc(N * (N * 4 + 1));
  const navy = [0x2b, 0x41, 0x62];
  for (let y = 0; y < N; y += 1) {
    const rowStart = y * (N * 4 + 1);
    out[rowStart] = 0; // filter: none
    for (let x = 0; x < N; x += 1) {
      // sample the source (cover-fit)
      const sx = Math.min(width - 1, Math.floor((x / N) * width));
      const sy = Math.min(height - 1, Math.floor((y / N) * height));
      const i = (sy * width + sx) * ch;
      const alpha = ch === 4 ? px[i + 3] / 255 : 1;
      const o = rowStart + 1 + x * 4;
      for (let c = 0; c < 3; c += 1) {
        const light = ch === 4 ? px[i + c] : px[i];
        out[o + c] = Math.round(light * alpha + navy[c] * (1 - alpha));
      }
      out[o + 3] = 255;
    }
  }

  // PNG encode (RGBA8, filter 0)
  const rawData = out;
  const crcTable = (() => {
    const t = new Int32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c;
    }
    return t;
  })();
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(N, 0); ihdr.writeUInt32BE(N, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(rawData, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  fs.writeFileSync(path.join(__dirname, '..', 'frontend', 'public', 'apple-touch-icon.png'), png);
  console.log(`wrote frontend/public/apple-touch-icon.png (${N}x${N})`);
}
