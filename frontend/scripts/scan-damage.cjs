'use strict';
// Scan for the signatures of the codemod damage across the frontend source:
//   - a line that starts with '>' (a dropped JSX fragment)
//   - a className string with a stray '">' or a doubled first character
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', 'src');
const hits = [];

function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { walk(p); continue; }
    if (!/\.(jsx|js)$/.test(e.name)) continue;
    const lines = fs.readFileSync(p, 'utf8').split('\n');
    lines.forEach((l, i) => {
      // NOTE: a line beginning with '>' is NORMAL JSX — it is how a
      // multi-line tag is closed:
      //     <div
      //       className="x"
      //     >
      // So it is not a damage signal. ESLint's parser is the authoritative
      // check for structural damage; this scanner covers the class strings
      // that a parser cannot see.

      // The damage moved a className's closing quote onto the NEXT line, so
      // the attribute is left unterminated and the quote + '>' land on their
      // own line.
      const q = l.indexOf('className="');
      if (q !== -1 && l.indexOf('"', q + 12) === -1) {
        const next = (lines[i + 1] || '').trim();
        if (next.startsWith('">')) {
          hits.push(`${path.relative(ROOT, p)}:${i + 1}  unterminated className + stranded quote`);
        }
      }

      // A doubled first character of a class token: two identical letters at
      // the start of a token where a single letter is expected.
      const m = l.match(/className="([a-z]{2})-/);
      if (m && ['ww', 'hh', 'ff', 'mm', 'pp', 'tt', 'bb', 'll', 'rr', 'ii', 'ee', 'gg', 'xx', 'yy', 'ss', 'nn', 'cc', 'dd', 'oo', 'aa'].includes(m[1])) {
        hits.push(`${path.relative(ROOT, p)}:${i + 1}  doubled first char: ${m[1]}-`);
      }
    });
  }
}
walk(ROOT);

if (!hits.length) console.log('✅ no codemod-damage signatures found in frontend/src');
else {
  console.log(`${hits.length} possible damage site(s):`);
  hits.forEach((h) => console.log('  ' + h));
  process.exitCode = 1;
}
