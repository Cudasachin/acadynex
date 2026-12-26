'use strict';
// Find className strings that put a light text colour on an accent fill.
// In the Acadynex dark theme the accent is a LIGHTENED navy, so `text-white`
// on it fails contrast; the correct token is `text-on-acc`.
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..', 'src');
const hits = [];

function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { walk(p); continue; }
    if (!/\.(jsx|js)$/.test(e.name)) continue;
    const src = fs.readFileSync(p, 'utf8');
    // Every className string literal in the file.
    const re = /className\s*=\s*(?:"([^"]*)"|'([^']*)'|\{`([^`]*)`\})/g;
    let m;
    while ((m = re.exec(src)) !== null) {
      const value = m[1] || m[2] || m[3] || '';
      if (!/bg-(acc|primary)/.test(value)) continue;
      if (!/text-white|text-\[#fff|text-neutral-50/.test(value)) continue;
      const line = src.slice(0, m.index).split('\n').length;
      hits.push({ file: path.relative(root, p), line, value: value.replace(/\s+/g, ' ').trim().slice(0, 190) });
    }
  }
}
walk(root);

console.log(`${hits.length} className(s) with a light text on an accent fill:\n`);
for (const h of hits) console.log(`  ${h.file}:${h.line}\n    ${h.value}`);
