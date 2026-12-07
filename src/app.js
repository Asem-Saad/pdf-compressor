/* PDF compressor UI: file intake, target-size slider, size search, preview, download. */
(function () {
  'use strict';

  var KB = 1024, MB = 1024 * 1024;
  var SEARCH_STEPS = 6;

  function $(id) { return document.getElementById(id); }
  var el = {
    drop: $('drop'), dropBig: $('dropBig'), file: $('file'), err: $('err'), tool: $('tool'),
    fname: $('fname'), fmeta: $('fmeta'), bigNum: $('bigNum'), targetOf: $('targetOf'),
    num: $('num'), unit: $('unit'), slider: $('slider'), mark: $('mark'), markLabel: $('markLabel'),
    scale: $('scale'), scaleMin: $('scaleMin'), scaleMax: $('scaleMax'), presets: $('presets'),
    sharp: $('sharp'), go: $('go'), progress: $('progress'), pfill: $('pfill'), plabel: $('plabel'),
    pattempt: $('pattempt'), cancel: $('cancel'), result: $('result'), rSize: $('rSize'), rPct: $('rPct'),
    rMethod: $('rMethod'), rNotice: $('rNotice'), thBefore: $('thBefore'), thAfter: $('thAfter'),
    dl: $('dl'), dlOrig: $('dlOrig'), dlNote: $('dlNote')
  };

  try {
    if (window.pdfjsLib && window.pdfjsLib.GlobalWorkerOptions && !window.pdfjsLib.GlobalWorkerOptions.workerSrc) {
      window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';
    }
  } catch (e) { /* pdf.js missing; engines will report */ }

  /* ---------- downloads capability (lazy, never blocks load) ---------- */
  var dlPromise = null;
  function getDownloads() {
    if (!dlPromise) {
      try {
        var c = window.claude;
        var p = c && typeof c.use === 'function' ? c.use('downloads') : null;
        dlPromise = Promise.resolve(p).catch(function () { return null; });
      } catch (e) {
        dlPromise = Promise.resolve(null);
      }
    }
    return dlPromise;
  }
  getDownloads();

  /* ---------- formatting ---------- */
  function parts(b) {
    if (b < KB) return [String(Math.round(b)), 'bytes'];
    if (b < MB) { var k = b / KB; return [k.toFixed(k < 10 ? 2 : 1), 'KB']; }
    var m = b / MB; return [m.toFixed(m < 10 ? 2 : 1), 'MB'];
  }
  function fmt(b) { var p = parts(b); return p[0] + ' ' + p[1]; }

  /* ---------- state ---------- */
  var S = {
    name: '', bytes: null, size: 0, pages: null,
    min: 0, target: 0,
    rcCtx: undefined, rsCtx: undefined,   // undefined = not prepared yet; null = unavailable
    beforeThumb: null,
    out: null, outIsOriginal: false,
    running: null
  };

  function showError(msg) { el.err.textContent = msg; el.err.classList.remove('hidden'); }
  function clearError() { el.err.textContent = ''; el.err.classList.add('hidden'); }

  /* ---------- file intake ---------- */
  function looksLikePdf(bytes) {
    var n = Math.min(bytes.length, 1024);
    for (var i = 0; i + 4 < n; i++) {
      if (bytes[i] === 0x25 && bytes[i + 1] === 0x50 && bytes[i + 2] === 0x44 && bytes[i + 3] === 0x46 && bytes[i + 4] === 0x2D) return true;
    }
    return false;
  }

  function countPages(bytes) {
    var lib = window.pdfjsLib;
    var viaPdfLib = function () {
      if (!window.PDFLib) return null;
      return window.PDFLib.PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })
        .then(function (d) { return d.getPageCount(); })
        .catch(function () { return null; });
    };
    if (!lib) return Promise.resolve(viaPdfLib());
    var task;
    try { task = lib.getDocument({ data: bytes.slice(), isEvalSupported: false }); }
    catch (e) { return Promise.resolve(viaPdfLib()); }
    return task.promise.then(function (doc) {
      var n = doc.numPages; try { doc.destroy(); } catch (e) {}
      return n;
    }).catch(function () { try { task.destroy(); } catch (e) {} return viaPdfLib(); });
  }

  function disposeContexts() {
    try { if (S.rsCtx && window.Rasterize && window.Rasterize.dispose) window.Rasterize.dispose(S.rsCtx); } catch (e) {}
    S.rcCtx = undefined; S.rsCtx = undefined; S.beforeThumb = null;
  }

  function handleFile(file) {
    clearError();
    if (!file) return;
    if (S.running) { showError('Wait for the current compression to finish, or cancel it first.'); return; }
    var nameOk = /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
    if (file.size === 0) { showError('That file is empty.'); return; }
    file.arrayBuffer().then(function (buf) {
      var bytes = new Uint8Array(buf);
      if (!looksLikePdf(bytes)) {
        showError(nameOk ? 'That file is named .pdf but isn’t a valid PDF inside.' : 'That doesn’t look like a PDF. Choose a file ending in .pdf.');
        return;
      }
      disposeContexts();
      S.name = file.name.replace(/\.pdf$/i, '') || 'document';
      S.bytes = bytes; S.size = bytes.length; S.pages = null;
      S.out = null; S.outIsOriginal = false;
      el.fname.textContent = file.name;
      el.fmeta.textContent = fmt(S.size);
      el.result.classList.add('hidden');
      el.mark.classList.add('hidden');
      el.scale.classList.remove('has-mark');
      el.drop.classList.add('compact');
      el.dropBig.textContent = 'Choose another PDF';
      el.tool.classList.remove('hidden');
      setupTarget();
      countPages(bytes).then(function (n) {
        if (S.bytes !== bytes) return;
        S.pages = n;
        el.fmeta.textContent = (n ? n + (n === 1 ? ' page' : ' pages') + ' · ' : '') + fmt(S.size);
      });
    }).catch(function () { showError('Couldn’t read that file. Try choosing it again.'); });
  }

  el.file.addEventListener('change', function () {
    handleFile(el.file.files && el.file.files[0]);
    el.file.value = '';
  });
  ['dragenter', 'dragover'].forEach(function (t) {
    el.drop.addEventListener(t, function (e) { e.preventDefault(); el.drop.classList.add('over'); });
  });
  ['dragleave', 'dragend'].forEach(function (t) {
    el.drop.addEventListener(t, function () { el.drop.classList.remove('over'); });
  });
  el.drop.addEventListener('drop', function (e) {
    e.preventDefault(); el.drop.classList.remove('over');
    var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    handleFile(f);
  });
  // Dropping anywhere else on the page shouldn't navigate away.
  window.addEventListener('dragover', function (e) { e.preventDefault(); });
  window.addEventListener('drop', function (e) {
    e.preventDefault();
    if (!el.drop.contains(e.target)) handleFile(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]);
  });

  /* ---------- target selection ---------- */
  function setupTarget() {
    // Floor: 3% of the original, but at least 30 KB (or a quarter of the file, for files under 120 KB).
    S.min = Math.max(1, Math.round(S.size * 0.03), Math.min(30 * KB, Math.round(S.size * 0.25)));
    el.unit.value = S.size >= MB ? 'MB' : 'KB';
    el.scaleMin.textContent = fmt(S.min);
    el.scaleMax.textContent = fmt(S.size) + ' (original)';
    buildPresets();
    setTarget(Math.max(S.min, Math.round(S.size * 0.5)), 'init');
  }

  function buildPresets() {
    el.presets.textContent = '';
    var list = [];
    if (S.size > 10 * MB) list.push({ label: 'Email (under 10 MB)', bytes: Math.round(9.5 * MB) });
    [0.75, 0.5, 0.25].forEach(function (f) {
      var b = Math.round(S.size * f);
      if (b >= S.min) list.push({ label: Math.round(f * 100) + '%', bytes: b });
    });
    list.forEach(function (p) {
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'chip'; b.textContent = p.label;
      b.dataset.bytes = String(p.bytes);
      b.setAttribute('aria-pressed', 'false');
      b.addEventListener('click', function () { setTarget(p.bytes, 'preset'); });
      el.presets.appendChild(b);
    });
  }

  function setTarget(bytes, source) {
    if (!S.size) return;
    bytes = Math.round(Math.min(S.size, Math.max(S.min, bytes)));
    S.target = bytes;
    var frac = bytes / S.size;
    if (source !== 'slider') el.slider.value = String(Math.round(frac * 1000));
    el.slider.style.setProperty('--p', (frac * 100).toFixed(2) + '%');
    el.slider.setAttribute('aria-valuetext', fmt(bytes));
    var p = parts(bytes);
    el.bigNum.textContent = p[0];
    var u = document.createElement('small'); u.textContent = p[1]; el.bigNum.appendChild(u);
    el.targetOf.textContent = Math.round(frac * 100) + '% of ' + fmt(S.size);
    if (source !== 'num') {
      var div = el.unit.value === 'MB' ? MB : KB;
      el.num.value = (bytes / div).toFixed(div === MB ? 2 : 0);
    }
    Array.prototype.forEach.call(el.presets.children, function (c) {
      c.setAttribute('aria-pressed', String(Math.abs(Number(c.dataset.bytes) - bytes) < 1));
    });
  }

  el.slider.addEventListener('input', function () {
    var frac = Number(el.slider.value) / 1000;
    var minFrac = S.min / S.size;
    if (frac < minFrac) { frac = minFrac; el.slider.value = String(Math.ceil(minFrac * 1000)); }
    setTarget(frac >= 0.999 ? S.size : frac * S.size, 'slider');
  });
  el.num.addEventListener('input', function () {
    var v = parseFloat(el.num.value);
    if (!isFinite(v) || v <= 0) return;
    setTarget(v * (el.unit.value === 'MB' ? MB : KB), 'num');
  });
  el.num.addEventListener('change', function () { setTarget(S.target, 'blur'); });
  el.unit.addEventListener('change', function () { setTarget(S.target, 'unit'); });

  /* ---------- progress ---------- */
  function setProgress(frac, label, attempt) {
    el.pfill.style.width = (Math.max(0, Math.min(1, frac)) * 100).toFixed(1) + '%';
    if (label != null) el.plabel.textContent = label;
    if (attempt != null) el.pattempt.textContent = attempt ? 'Attempt ' + attempt : '';
  }

  /* ---------- search ---------- */
  function Cancelled() { this.cancelled = true; }

  function rasterDpi(level) { return Math.round((200 - 150 * level) / 10) * 10; }

  function runSearch(token) {
    var target = S.target, orig = S.size;
    var allowRaster = !el.sharp.checked;
    var R = window.Recompress, Z = window.Rasterize;
    var best = null, smallest = null, attempt = 0;
    var tried = { recompress: false, rasterize: false };
    var est = (R ? SEARCH_STEPS + 2 : 0) + (allowRaster && Z ? SEARCH_STEPS + 2 : 0) || 1;

    function check() { if (token.cancelled) throw new Cancelled(); }
    function record(engine, level, out) {
      var r = { engine: engine, level: level, out: out, size: out.length };
      if (!smallest || r.size < smallest.size) smallest = r;
      if (r.size <= target && (!best || best.engine !== engine || level < best.level)) best = r;
      return r.size <= target;
    }
    function build(engine, api, ctx, level, label) {
      check();
      attempt++;
      var n = attempt;
      setProgress((n - 1) / est, label, n);
      return Promise.resolve(api.build(ctx, level, function (f, l) {
        setProgress((n - 1 + (f || 0)) / est, (l || label), n);
      })).then(function (out) {
        check();
        return record(engine, level, out);
      });
    }

    // Level 0 first; if that fits, done. Else level 1; if that fits, binary-search the lowest level that fits.
    function searchEngine(engine, api, ctx, label) {
      tried[engine] = true;
      return build(engine, api, ctx, 0, label).then(function (fits) {
        if (fits) return true;
        return build(engine, api, ctx, 1, label).then(function (fits1) {
          if (!fits1) return false;
          var lo = 0, hi = 1, i = 0;
          function step() {
            if (i++ >= SEARCH_STEPS) return Promise.resolve(true);
            var mid = (lo + hi) / 2;
            return build(engine, api, ctx, mid, label).then(function (ok) {
              if (ok) hi = mid; else lo = mid;
              return step();
            });
          }
          return step();
        });
      });
    }

    function prepRecompress() {
      if (S.rcCtx !== undefined) return Promise.resolve(S.rcCtx);
      if (!R) return Promise.resolve(null);
      setProgress(0, 'Reading the PDF', 0);
      return Promise.resolve(R.prepare(S.bytes, function (f, l) { setProgress(0, l || 'Reading the PDF', 0); }))
        .catch(function () { return null; })
        .then(function (ctx) { S.rcCtx = ctx || null; return S.rcCtx; });
    }
    function prepRasterize() {
      if (S.rsCtx !== undefined) return Promise.resolve(S.rsCtx);
      if (!Z) return Promise.resolve(null);
      setProgress(attempt / est, 'Opening pages for rendering', attempt);
      return Promise.resolve(Z.prepare(S.bytes.slice(), function (f, l) { setProgress(attempt / est, l || 'Opening pages for rendering', attempt); }))
        .catch(function () { return null; })
        .then(function (ctx) { S.rsCtx = ctx || null; return S.rsCtx; });
    }

    var outcome = function () {
      return { best: best, smallest: smallest, tried: tried, allowRaster: allowRaster, target: target, orig: orig };
    };

    return prepRecompress().then(function (ctx) {
      check();
      if (!ctx) return false;
      return searchEngine('recompress', R, ctx, 'Recompressing images');
    }).then(function (done) {
      if (done || !allowRaster) return;
      return prepRasterize().then(function (ctx) {
        check();
        if (!ctx) return;
        return searchEngine('rasterize', Z, ctx, 'Rendering pages as images');
      });
    }).then(outcome, function (e) {
      if (e && e.cancelled) { var o = outcome(); o.cancelled = true; return o; }
      throw e;
    });
  }

  function explain(o) {
    var msgs = [];
    var info = S.rcCtx && S.rcCtx.info;
    if (o.tried.rasterize) {
      msgs.push('Even with pages turned into low-resolution images, this PDF can’t get below ' + fmt(o.smallest.size) + '.');
    } else if (!o.tried.recompress) {
      msgs.push('This PDF couldn’t be opened for image recompression. It may be encrypted or damaged.');
    } else if (info && (!info.imageCount || info.recompressibleBytes < 0.2 * (info.totalBytes || S.size))) {
      msgs.push('This PDF is mostly text and fonts, which are already compact.');
    } else {
      msgs.push('Its images are already compressed about as far as they can go while keeping text sharp.');
    }
    if (!o.allowRaster && window.Rasterize) msgs.push('Turn off “Keep text sharp” to reach smaller sizes.');
    return msgs;
  }

  function methodText(r) {
    if (r.engine === 'original') return 'Original file, unchanged';
    if (r.engine === 'recompress') return r.level === 0 ? 'Re-saved more efficiently; text and images untouched' : 'Images recompressed, text kept sharp';
    return 'Pages converted to images at ~' + rasterDpi(r.level) + ' dpi';
  }

  function setBusy(b) {
    el.go.disabled = b; el.file.disabled = b; el.sharp.disabled = b;
    el.progress.classList.toggle('hidden', !b);
    el.cancel.disabled = false;
    el.cancel.textContent = 'Cancel';
  }

  el.cancel.addEventListener('click', function () {
    if (!S.running) return;
    S.running.cancelled = true;
    el.cancel.disabled = true;
    el.cancel.textContent = 'Stopping after this attempt…';
  });

  el.go.addEventListener('click', function () {
    if (!S.bytes || S.running) return;
    clearError();
    if (!window.Recompress && !window.Rasterize) { showError('The compression engine didn’t load. Reload the page and try again.'); return; }
    var token = { cancelled: false };
    S.running = token;
    setBusy(true);
    setProgress(0, 'Starting', 0);
    runSearch(token).then(function (o) {
      S.running = null; setBusy(false);
      showResult(o);
    }, function (e) {
      S.running = null; setBusy(false);
      try { console.error(e); } catch (x) {}
      showError('Something went wrong while compressing this PDF. Try a different target, or another file.');
    });
  });

  /* ---------- result ---------- */
  function showResult(o) {
    var notes = [];
    var r = o.best;
    if (o.cancelled) {
      if (!r) { notes.push('Cancelled.'); setNotice(notes); el.result.classList.toggle('hidden', !S.out); return; }
      notes.push('Cancelled. Showing the best result found so far.');
    }
    if (!r) {
      if (!o.smallest) {
        el.result.classList.add('hidden');
        showError(!o.allowRaster && window.Rasterize
          ? 'This PDF can’t be compressed while keeping text sharp. It may be encrypted or damaged. Turn off “Keep text sharp” to try converting its pages to images instead.'
          : 'This PDF couldn’t be processed. It may be encrypted or damaged.');
        return;
      }
      notes.push('Couldn’t reach ' + fmt(o.target) + '. The smallest this file got was ' + fmt(o.smallest.size) + '.');
      notes = notes.concat(explain(o));
      r = o.smallest;
      if (r.size >= o.orig) {
        notes.push('That’s no smaller than the original, so the original is offered unchanged.');
        r = { engine: 'original', level: 0, out: S.bytes, size: S.size };
      }
    }
    S.out = r.out; S.outIsOriginal = r.engine === 'original';
    el.rSize.textContent = fmt(r.size);
    var pct = (1 - r.size / o.orig) * 100;
    el.rPct.textContent = pct > 0 ? (pct < 10 ? pct.toFixed(1) : Math.round(pct)) + '%' : '0%';
    el.rMethod.textContent = methodText(r);
    setNotice(notes);
    el.dlOrig.classList.toggle('hidden', S.outIsOriginal || r.size < o.orig);
    el.dlNote.classList.add('hidden');
    el.result.classList.remove('hidden');

    var frac = Math.min(1, r.size / o.orig);
    el.mark.classList.remove('hidden', 'edge-l', 'edge-r');
    if (frac < 0.12) el.mark.classList.add('edge-l');
    if (frac > 0.88) el.mark.classList.add('edge-r');
    el.markLabel.textContent = 'Result ' + fmt(r.size);
    el.scale.classList.add('has-mark');
    requestAnimationFrame(function () { el.mark.style.left = (frac * 100).toFixed(2) + '%'; });

    renderPreviews(r.out);
  }

  function setNotice(lines) {
    el.rNotice.textContent = '';
    lines.forEach(function (t) { var p = document.createElement('p'); p.textContent = t; el.rNotice.appendChild(p); });
    el.rNotice.classList.toggle('hidden', !lines.length);
  }

  function thumbInto(box, promise) {
    box.textContent = 'Rendering…';
    return promise.then(function (canvas) {
      if (!canvas || !canvas.getContext) throw new Error('no canvas');
      box.textContent = ''; box.appendChild(canvas);
    }).catch(function () { box.textContent = 'Preview unavailable'; });
  }

  function renderPreviews(out) {
    var Z = window.Rasterize;
    if (!Z || typeof Z.thumb !== 'function') {
      el.thBefore.textContent = 'Preview unavailable'; el.thAfter.textContent = 'Preview unavailable';
      return;
    }
    var w = Math.min(600, Math.max(160, Math.round((el.thBefore.clientWidth || 300))));
    var src = S.bytes;
    if (!S.beforeThumb) S.beforeThumb = Promise.resolve().then(function () { return Z.thumb(src.slice(), 0, w); });
    var before = S.beforeThumb;
    thumbInto(el.thBefore, before);
    // Render the "after" once the "before" is done so both don't compete for the pdf.js worker.
    thumbInto(el.thAfter, before.catch(function () {}).then(function () { return Z.thumb(out.slice(), 0, w); }));
  }

  /* ---------- download ---------- */
  function note(text, linkUrl, linkName) {
    el.dlNote.textContent = text;
    if (linkUrl) {
      el.dlNote.appendChild(document.createTextNode(' '));
      var a = document.createElement('a');
      a.href = linkUrl; a.download = linkName; a.textContent = 'Save with this link';
      el.dlNote.appendChild(a);
    }
    el.dlNote.classList.remove('hidden');
  }

  function blobDownload(blob, filename, asLink) {
    var url = URL.createObjectURL(blob);
    setTimeout(function () { URL.revokeObjectURL(url); }, 5 * 60 * 1000);
    if (asLink) { note('The download didn’t start.', url, filename); return; }
    var a = document.createElement('a');
    a.href = url; a.download = filename; a.rel = 'noopener';
    document.body.appendChild(a); a.click(); a.remove();
  }

  function download(bytes, filename) {
    el.dlNote.classList.add('hidden');
    var blob = new Blob([bytes], { type: 'application/pdf' });
    getDownloads().then(function (dl) {
      if (!dl && window.claude && typeof window.claude.use === 'function') { dlPromise = null; return getDownloads(); }
      return dl;
    }).then(function (dl) {
      if (!dl || typeof dl.save !== 'function') { blobDownload(blob, filename, false); return; }
      return Promise.resolve(dl.save({ filename: filename, data: blob })).catch(function (e) {
        var code = e && e.code;
        if (code === 'declined') note('Download cancelled.');
        else if (code === 'rate_limited') note('Too many downloads just now. Try again in a moment.');
        else blobDownload(blob, filename, true);
      });
    });
  }

  el.dl.addEventListener('click', function () {
    if (!S.out) return;
    download(S.out, S.outIsOriginal ? S.name + '.pdf' : S.name + '-compressed.pdf');
  });
  el.dlOrig.addEventListener('click', function () {
    if (S.bytes) download(S.bytes, S.name + '.pdf');
  });

  // Re-run is just pressing Compress again; changing the target hides nothing, so the old result stays for comparison.
})();
