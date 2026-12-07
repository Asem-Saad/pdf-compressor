# PDF Compressor

Shrink a PDF to the size you choose, entirely in your browser. Nothing is uploaded.

1. Open `index.html` (or the GitHub Pages site).
2. Drop in a PDF and drag the slider to the target size.
3. Press **Compress**, compare page 1 before and after, then **Download**.

## How it works
- **Keep text sharp (default):** embedded images are re-encoded as JPEG at the highest quality that fits your target. Text, fonts and vector drawings stay untouched (`src/recompress.js`, using pdf-lib).
- **Keep text sharp off:** if the target still can't be reached, pages are re-rendered as images with pdf.js (`src/rasterize.js`). Much smaller, but text is no longer selectable.
- `src/app.js` binary-searches the compression level to find the best quality under your target.

## Limits
- Mostly-text PDFs barely shrink: text is already compact.
- CMYK images only shrink with "Keep text sharp" off.

## Tests
```
python3 test/make_samples.py   # builds the sample PDFs
node test/run.mjs              # headless Chromium via Playwright
```

Libraries: pdf-lib 1.17.1 (MIT), pdf.js 3.11.174 (Apache-2.0), vendored in `lib/`.
