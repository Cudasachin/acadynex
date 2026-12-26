/**
 * Print one element in a clean window.
 *
 * The app's print stylesheet hides every `[role="dialog"]` so the shell never
 * prints behind a page. Receipts, certificates and ID cards all render inside
 * dialogs, so `window.print()` produced a blank page. Printing the element in
 * its own document keeps the existing sheet behaviour intact and gives the
 * artefact the full page.
 */
export function printElement(elementId, { title = 'Print' } = {}) {
  const candidates = Array.from(document.querySelectorAll(`#${CSS.escape(elementId)}`));
  const el = candidates.find((node) => node.getClientRects().length > 0) || candidates[0];
  if (!el) {
    window.print();
    return;
  }

  const win = window.open('', '_blank', 'width=1024,height=768');
  if (!win) {
    window.print();
    return;
  }

  const styleTags = Array.from(document.querySelectorAll('link[rel="stylesheet"], style'))
    .map((node) => node.outerHTML)
    .join('');
  const safeTitle = String(title).replace(/[<>&"]/g, '');

  win.document.open();
  win.document.write(`<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <base href="${window.location.origin}/" />
    <title>${safeTitle}</title>
    ${styleTags}
    <style>
      html, body { background: #fff !important; margin: 0 !important; padding: 0 !important; }
      body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
      * { box-shadow: none !important; }
      @page { size: A4; margin: 12mm; }
    </style>
  </head>
  <body>${el.outerHTML}</body>
</html>`);
  win.document.close();
  win.focus();
  setTimeout(() => {
    // The sheet is painted on screen before printing; measure its final height
    // in the clean window so the footer's "Page n of n" reflects the document
    // even when the source sheet was hidden (`hidden print:block`) in the app.
    try {
      const sheet = win.document.querySelector('.print-sheet');
      if (sheet) {
        const previousDisplay = sheet.style.display;
        const previousVisibility = sheet.style.visibility;
        sheet.style.display = 'block';
        sheet.style.visibility = 'hidden';
        const printableHeightPx = ((297 - 24 - 10) / 25.4) * 96;
        const total = Math.max(1, Math.ceil((sheet.scrollHeight + 1) / printableHeightPx));
        sheet.style.display = previousDisplay;
        sheet.style.visibility = previousVisibility;
        win.document.querySelectorAll('.print-sheet-page').forEach((node) => {
          node.textContent = `Page ${total} of ${total}`;
        });
      }
    } catch {
      /* measurement is cosmetic — the print dialog still opens below */
    }
    win.print();
    win.close();
  }, 350);
}
