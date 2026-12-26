/**
 * Allowlist sanitiser for teacher-authored H5P content.
 *
 * H5P questions and answers are stored as HTML and rendered with
 * dangerouslySetInnerHTML. A teacher account could therefore run script with
 * an admin's session (stored XSS). The renderer keeps the formatting a content
 * author actually needs and drops everything executable.
 */

const ALLOWED_TAGS = new Set([
  'p', 'br', 'hr', 'div', 'span', 'strong', 'b', 'em', 'i', 'u', 's', 'small',
  'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'sub', 'sup',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'a', 'img',
]);

const SAFE_URL = /^(https?:|mailto:|tel:|\/|#)/i;
const SAFE_IMAGE_DATA = /^data:image\/(png|jpe?g|gif|webp);base64,/i;

export function sanitizeHtml(input) {
  if (input === null || input === undefined) return '';
  const html = String(input);
  if (!html) return '';

  const doc = new DOMParser().parseFromString(`<div>${html}</div>`, 'text/html');
  const root = doc.body.firstElementChild;
  if (!root) return '';

  const walk = (node) => {
    for (const child of Array.from(node.children)) {
      if (!ALLOWED_TAGS.has(child.tagName.toLowerCase())) {
        child.replaceWith(...Array.from(child.childNodes));
        continue;
      }

      for (const attr of Array.from(child.attributes)) {
        const name = attr.name.toLowerCase();
        const value = attr.value.trim();

        if (name.startsWith('on')) {
          child.removeAttribute(attr.name);
          continue;
        }
        if (name === 'href') {
          if (!SAFE_URL.test(value)) child.removeAttribute(attr.name);
          else {
            child.setAttribute('target', '_blank');
            child.setAttribute('rel', 'noopener noreferrer');
          }
          continue;
        }
        if (name === 'src') {
          const isImage = child.tagName.toLowerCase() === 'img';
          if (!isImage || !(SAFE_URL.test(value) || SAFE_IMAGE_DATA.test(value))) {
            child.removeAttribute(attr.name);
          }
          continue;
        }
        if (name === 'class') continue;
        // style, srcset, formaction, sandbox, etc. are not needed inside a
        // question stem and are the usual bypasses.
        child.removeAttribute(attr.name);
      }

      walk(child);
    }
  };

  walk(root);
  return root.innerHTML;
}
