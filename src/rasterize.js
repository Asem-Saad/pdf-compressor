/*
 * src/rasterize.js — Engineer 2
 * Fallback compression engine: renders every page with pdf.js to a canvas, encodes it
 * as JPEG and builds a brand-new PDF with pdf-lib (one full-page image per page).
 * Text and vectors become pixels, but it works on any PDF pdf.js can open, including
 * encrypted PDFs that only have an owner password (no password needed to open).
 *
 * window.Rasterize = {
 *   prepare(bytes, onProgress?)          -> ctx  (ctx.info = { pageCount })
 *   build(ctx, level 0..1, onProgress?)  -> Uint8Array (a valid PDF)
 *   estimate(ctx, level, onProgress?)    -> number (estimated output bytes; see below)
 *   thumb(bytes, pageIndex, cssWidth)    -> HTMLCanvasElement
 *   dispose(ctx)
 * }
 * level 0 = 200 dpi, JPEG q 0.9 ; level 1 = 50 dpi, JPEG q 0.3 (linear in between).
 * prepare() rejects with an Error whose message says "needs a password" for
 * user-password-protected PDFs, and with a plain Error for files pdf.js can't parse.
 * Callers keep their bytes: pdf.js is always given a copy (it detaches the buffer).
 */
(function () {
  'use strict';

  var MAX_PIXELS = 16e6;   // per-page canvas cap (~16 MP)
  var MAX_SIDE = 16384;    // browser canvas side limit safety
  var PDF_OVERHEAD = 1200; // fixed bytes of a pdf-lib document (header, catalog, xref…)
  var PER_PAGE_OVERHEAD = 350; // page dict + image XObject dict + content stream

  function lib() {
    var pdfjs = window.pdfjsLib;
    if (!pdfjs) throw new Error('pdf.js (window.pdfjsLib) is not loaded');
    if (!pdfjs.GlobalWorkerOptions.workerSrc) {
      pdfjs.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';
    }
    return pdfjs;
  }

  function clamp01(x) {
    x = Number(x);
    if (!isFinite(x)) return 0;
    return x < 0 ? 0 : x > 1 ? 1 : x;
  }

  function settingsFor(level) {
    level = clamp01(level);
    return { dpi: 200 - 150 * level, quality: 0.9 - 0.6 * level };
  }

  function yieldToUI() {
    return new Promise(function (r) { setTimeout(r, 0); });
  }

  function report(onProgress, fraction, label) {
    if (typeof onProgress === 'function') {
      try { onProgress(fraction, label); } catch (e) { /* UI errors must not break us */ }
    }
  }

  async function openDoc(bytes) {
    if (!(bytes instanceof Uint8Array)) {
      if (bytes instanceof ArrayBuffer) bytes = new Uint8Array(bytes);
      else throw new Error('Expected PDF bytes as a Uint8Array');
    }
    var pdfjs = lib();
    var task = pdfjs.getDocument({
      data: bytes.slice(0),          // pdf.js transfers the buffer — never give it the caller's
      isEvalSupported: false,
      disableFontFace: false,
      useSystemFonts: false
    });
    // pdf.js 3.x: if onPassword is set it waits for us; we refuse immediately instead.
    task.onPassword = function () {
      task.destroy();
      task._e2PasswordNeeded = true;
    };
    try {
      return await task.promise;
    } catch (err) {
      if (task._e2PasswordNeeded || (err && err.name === 'PasswordException')) {
        throw new Error('This PDF needs a password to open. Remove the password and try again.');
      }
      var msg = (err && err.message) || String(err);
      throw new Error('Could not read this PDF: ' + msg);
    }
  }

  // One shared canvas, reused across pages and builds; shrunk to 0x0 when idle.
  var sharedCanvas = null;
  function getCanvas() {
    if (!sharedCanvas) sharedCanvas = document.createElement('canvas');
    return sharedCanvas;
  }
  function releaseCanvas() {
    if (sharedCanvas) { sharedCanvas.width = 0; sharedCanvas.height = 0; }
  }

  function canvasToJpeg(canvas, quality) {
    return new Promise(function (resolve, reject) {
      canvas.toBlob(function (blob) {
        if (!blob) { reject(new Error('JPEG encoding failed (canvas too large?)')); return; }
        blob.arrayBuffer().then(function (ab) { resolve(new Uint8Array(ab)); }, reject);
      }, 'image/jpeg', quality);
    });
  }

  // Render page (1-based) to the shared canvas at the given dpi; return JPEG bytes and the
  // page size in points (rotation applied).
  async function renderPageJpeg(pdf, pageNo, dpi, quality) {
    var page = await pdf.getPage(pageNo);
    try {
      var base = page.getViewport({ scale: 1, rotation: page.rotate });
      var wPt = base.width, hPt = base.height;
      var scale = dpi / 72;
      var px = wPt * hPt * scale * scale;
      if (px > MAX_PIXELS) scale *= Math.sqrt(MAX_PIXELS / px);
      var maxSide = Math.max(wPt, hPt) * scale;
      if (maxSide > MAX_SIDE) scale *= MAX_SIDE / maxSide;
      var vp = page.getViewport({ scale: scale, rotation: page.rotate });
      var canvas = getCanvas();
      canvas.width = Math.max(1, Math.round(vp.width));
      canvas.height = Math.max(1, Math.round(vp.height));
      var c2d = canvas.getContext('2d', { alpha: false });
      c2d.setTransform(1, 0, 0, 1, 0, 0);
      c2d.fillStyle = '#ffffff';
      c2d.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({
        canvasContext: c2d,
        viewport: vp,
        background: 'rgb(255,255,255)',
        intent: 'print',
        annotationMode: lib().AnnotationMode ? lib().AnnotationMode.ENABLE_FORMS : undefined
      }).promise;
      var jpg = await canvasToJpeg(canvas, quality);
      return { jpg: jpg, wPt: wPt, hPt: hPt, pxW: canvas.width, pxH: canvas.height };
    } finally {
      page.cleanup();
    }
  }

  async function prepare(bytes, onProgress) {
    report(onProgress, 0, 'Opening PDF');
    var pdf = await openDoc(bytes);
    var title = null;
    try {
      var meta = await pdf.getMetadata();
      title = (meta && meta.info && meta.info.Title) || null;
      if (typeof title !== 'string' || !title.trim()) title = null;
    } catch (e) { /* metadata is optional */ }
    report(onProgress, 1, 'PDF opened');
    return {
      pdf: pdf,
      title: title,
      info: { pageCount: pdf.numPages },
      _estimates: {}
    };
  }

  async function build(ctx, level, onProgress) {
    if (!ctx || !ctx.pdf) throw new Error('Rasterize.build: invalid or disposed context');
    var PDFLib = window.PDFLib;
    if (!PDFLib) throw new Error('pdf-lib (window.PDFLib) is not loaded');
    var s = settingsFor(level);
    var n = ctx.pdf.numPages;
    var out = await PDFLib.PDFDocument.create();
    if (ctx.title) { try { out.setTitle(ctx.title); } catch (e) { /* ignore */ } }
    out.setProducer('In-browser PDF compressor (rasterized)');
    out.setCreator('In-browser PDF compressor');
    try {
      for (var i = 1; i <= n; i++) {
        report(onProgress, (i - 1) / n, 'Rendering page ' + i + ' of ' + n);
        var r = await renderPageJpeg(ctx.pdf, i, s.dpi, s.quality);
        var img = await out.embedJpg(r.jpg);
        var page = out.addPage([r.wPt, r.hPt]);
        page.drawImage(img, { x: 0, y: 0, width: r.wPt, height: r.hPt });
        await yieldToUI();
      }
    } finally {
      releaseCanvas();
    }
    report(onProgress, 0.99, 'Saving PDF');
    var bytes = await out.save({ useObjectStreams: true });
    report(onProgress, 1, 'Done');
    return bytes;
  }

  /*
   * estimate(ctx, level, onProgress?) -> Promise<number>
   * Cheap size prediction for the UI's target search: renders only up to 2 sample pages
   * (first page and, when there are 3+ pages, the middle one) at the level's dpi/quality,
   * averages their JPEG sizes and extrapolates to all pages plus pdf-lib overhead.
   * Typically within ±25% for uniform documents; less reliable when pages vary a lot.
   * Results are cached per level on ctx.
   */
  async function estimate(ctx, level, onProgress) {
    if (!ctx || !ctx.pdf) throw new Error('Rasterize.estimate: invalid or disposed context');
    var key = clamp01(level).toFixed(4);
    if (ctx._estimates[key] != null) return ctx._estimates[key];
    var s = settingsFor(level);
    var n = ctx.pdf.numPages;
    var samples = n >= 3 ? [1, Math.ceil(n / 2)] : n === 2 ? [1, 2] : [1];
    var total = 0;
    try {
      for (var k = 0; k < samples.length; k++) {
        report(onProgress, k / samples.length, 'Estimating (page ' + samples[k] + ')');
        var r = await renderPageJpeg(ctx.pdf, samples[k], s.dpi, s.quality);
        total += r.jpg.length;
        await yieldToUI();
      }
    } finally {
      releaseCanvas();
    }
    var est = Math.round(PDF_OVERHEAD + n * (total / samples.length + PER_PAGE_OVERHEAD));
    ctx._estimates[key] = est;
    report(onProgress, 1, 'Estimate ready');
    return est;
  }

  // Thumbnails: cache one pdf.js document per bytes object.
  var thumbDocs = new WeakMap();

  async function thumb(bytes, pageIndex, cssWidth) {
    var p = thumbDocs.get(bytes);
    if (!p) {
      p = openDoc(bytes);
      thumbDocs.set(bytes, p);
      p.catch(function () { thumbDocs.delete(bytes); });
    }
    var pdf = await p;
    var idx = Math.max(0, Math.min(pdf.numPages - 1, (pageIndex | 0)));
    var page = await pdf.getPage(idx + 1);
    try {
      var dpr = Math.min(2, window.devicePixelRatio || 1);
      var cw = Math.max(1, Number(cssWidth) || 200);
      var base = page.getViewport({ scale: 1, rotation: page.rotate });
      var scale = (cw * dpr) / base.width;
      var px = base.width * base.height * scale * scale;
      if (px > MAX_PIXELS) scale *= Math.sqrt(MAX_PIXELS / px);
      var vp = page.getViewport({ scale: scale, rotation: page.rotate });
      var canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(vp.width));
      canvas.height = Math.max(1, Math.round(vp.height));
      canvas.style.width = cw + 'px';
      canvas.style.height = Math.round(cw * base.height / base.width) + 'px';
      var c2d = canvas.getContext('2d', { alpha: false });
      c2d.fillStyle = '#ffffff';
      c2d.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: c2d, viewport: vp, background: 'rgb(255,255,255)' }).promise;
      return canvas;
    } finally {
      page.cleanup();
    }
  }

  function dispose(ctx) {
    if (ctx && ctx.pdf) {
      try { ctx.pdf.destroy(); } catch (e) { /* ignore */ }
      ctx.pdf = null;
    }
  }

  window.Rasterize = {
    prepare: prepare,
    build: build,
    estimate: estimate,
    thumb: thumb,
    dispose: dispose
  };
})();
