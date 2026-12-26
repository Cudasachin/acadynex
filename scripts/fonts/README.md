# Inter fallback TTFs (for resvg)

These are the **Inter v12 Latin** outlines used by
`Acadynex/scripts/generate_brand_exports.cjs` when it rasterises supporting copy
(kicker, headline, domain, pills, video copy). **No logo/wordmark text uses
this font** — the wordmark is always the recovered Neulis Sans vector outlines.

| File | Weight | Source (same outlines) |
|---|---|---|
| `inter-v12-latin-300.ttf` | 300 | `frontend/public/fonts/inter-v12-latin-300.woff2` |
| `inter-v12-latin-regular.ttf` | 400 | `frontend/public/fonts/inter-v12-latin-regular.woff2` |
| `inter-v12-latin-500.ttf` | 500 | `frontend/public/fonts/inter-v12-latin-500.woff2` |
| `inter-v12-latin-600.ttf` | 600 | `frontend/public/fonts/inter-v12-latin-600.woff2` |
| `inter-v12-latin-700.ttf` | 700 | `frontend/public/fonts/inter-v12-latin-700.woff2` |
| `inter-v12-latin-800.ttf` | 800 | `frontend/public/fonts/inter-v12-latin-800.woff2` |

## Why there are TTFs as well as the self-hosted WOFF2

- The **HTML stings** embed the self-hosted `frontend/public/fonts/*.woff2`
  directly (base64 `@font-face`), so they stay self-contained and small.
- **resvg** (`@resvg/resvg-js` 2.6.2) did not load the WOFF2 files via
  `font.fontFiles` (text rendered empty), but loads TTF outlines correctly.
  These TTFs were therefore decompressed from the same WOFF2 files with
  [`wawoff2`](https://www.npmjs.com/package/wawoff2) so the rasters and the
  stings use the exact same Inter v12 Latin outlines and metrics.

Only the export script reads this folder; the TTFs are not served to the app.

## Licence

Inter is by Rasmus Andersson and is licensed under the **SIL Open Font
License 1.1** — https://github.com/rsms/inter/blob/master/LICENSE.txt .
Redistributing these converted outlines keeps that licence; see
`Acadynex/frontend/public/fonts/` for the original WOFF2 copies.

## Regenerate (only if the self-hosted Inter files change)

```bash
npm install --no-save wawoff2
node -e "const fs=require('fs'),path=require('path'),w=require('wawoff2');(async()=>{for(const f of fs.readdirSync('Acadynex/frontend/public/fonts').filter(x=>x.endsWith('.woff2'))){fs.writeFileSync(path.join('Acadynex/scripts/fonts',f.replace('.woff2','.ttf')),Buffer.from(await w.decompress(fs.readFileSync(path.join('Acadynex/frontend/public/fonts',f)))));}})();"
```
