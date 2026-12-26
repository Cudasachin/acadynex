import 'katex/dist/katex.min.css';
import katex from 'katex';

// Splits plain prose from LaTeX segments ($...$, $$...$$, \(...\), \[...\]),
// rendering math safely via KaTeX without dangerouslySetInnerHTML on arbitrary text.
const TOKEN_PATTERN = '(\\$\\$[\\s\\S]+?\\$\\$|\\\\\\[[\\s\\S]+?\\\\\\]|\\\\\\([\\s\\S]+?\\\\\\)|\\$(?!\\s)([^$\\n]+?)(?<!\\s)\\$)';

export default function MathText({ text, className = '' }) {
  if (text === null || text === undefined) return null;
  const src = String(text);
  if (!src.includes('$') && !src.includes('\\(') && !src.includes('\\[')) {
    return className ? <span className={className}>{src}</span> : src;
  }

  const parts = [];
  let lastIdx = 0;
  let match;
  const tokenRe = new RegExp(TOKEN_PATTERN, 'g');
  while ((match = tokenRe.exec(src)) !== null) {
    if (match.index > lastIdx) {
      parts.push({ kind: 'text', value: src.slice(lastIdx, match.index) });
    }
    const raw = match[0];
    let displayMode = false;
    let tex = raw;
    if (raw.startsWith('$$') && raw.endsWith('$$')) {
      displayMode = true;
      tex = raw.slice(2, -2);
    } else if (raw.startsWith('\\[') && raw.endsWith('\\]')) {
      displayMode = true;
      tex = raw.slice(2, -2);
    } else if (raw.startsWith('\\(') && raw.endsWith('\\)')) {
      tex = raw.slice(2, -2);
    } else if (raw.startsWith('$') && raw.endsWith('$')) {
      tex = raw.slice(1, -1);
    }
    parts.push({ kind: 'math', value: tex, displayMode });
    lastIdx = tokenRe.lastIndex;
  }
  if (lastIdx < src.length) {
    parts.push({ kind: 'text', value: src.slice(lastIdx) });
  }

  return (
    <span className={className}>
      {parts.map((part, idx) => {
        if (part.kind === 'text') return <span key={idx}>{part.value}</span>;
        try {
          const html = katex.renderToString(part.value, {
            displayMode: part.displayMode,
            throwOnError: false,
            strict: false,
          });
          return (
            <span
              key={idx}
              className={part.displayMode ? 'block my-1.5 overflow-x-auto' : 'inline-block align-middle'}
              dangerouslySetInnerHTML={{ __html: html }}
            />
          );
        } catch {
          return <span key={idx}>{part.value}</span>;
        }
      })}
    </span>
  );
}
