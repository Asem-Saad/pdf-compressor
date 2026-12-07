/*
 * Recompress — shrinks a PDF by re-encoding its embedded raster images as JPEG,
 * leaving text, vector graphics, fonts and structure untouched.
 *
 * API (see CONTRACT.md):
 *   await Recompress.prepare(bytes, onProgress) -> ctx | null
 *   await Recompress.build(ctx, level 0..1, onProgress) -> Uint8Array
 *
 * Requires window.PDFLib (pdf-lib 1.17.1).
 */
(function () {
  'use strict';

  var MIN_STREAM_BYTES = 10 * 1024; // skip images whose stream is smaller than this
  var MIN_SIDE = 64;                // skip images smaller than 64x64
  var MAX_PIXELS = 80e6;            // skip images too large to decode safely
  var CACHE_MAX_SIDE = 4000;        // decoded bitmaps are stored at most this large
  var PLAIN_FILTERS = ['FlateDecode', 'LZWDecode', 'ASCII85Decode', 'ASCIIHexDecode', 'RunLengthDecode'];

  function yieldToUI() { return new Promise(function (r) { setTimeout(r, 0); }); }
  function report(cb, f, label) { try { if (cb) cb(Math.max(0, Math.min(1, f)), label); } catch (e) { /* ignore UI errors */ } }

  // ---- small pdf-lib helpers -------------------------------------------------

  function L() { return window.PDFLib; }
  function nm(s) { return L().PDFName.of(s); }

  // Value of a dict key, following indirect references.
  function getv(ctx, dict, key) {
    var v = dict.get(nm(key));
    return v instanceof L().PDFRef ? ctx.lookup(v) : v;
  }
  function nameOf(v) { return v instanceof L().PDFName ? v.decodeText() : null; }
  function numOf(v) { return v instanceof L().PDFNumber ? v.asNumber() : null; }

  // Filter list as array of names (null if malformed).
  function filtersOf(ctx, dict) {
    var f = getv(ctx, dict, 'Filter');
    if (f === undefined || f === null) return [];
    if (f instanceof L().PDFName) return [f.decodeText()];
    if (f instanceof L().PDFArray) {
      var out = [];
      for (var i = 0; i < f.size(); i++) {
        var n = nameOf(f.lookup(i));
        if (!n) return null;
        out.push(n);
      }
      return out;
    }
    return null;
  }

  // DecodeParms dict for the last filter (where predictors apply), or null.
  function lastParms(ctx, dict) {
    var p = getv(ctx, dict, 'DecodeParms');
    if (p instanceof L().PDFArray) p = p.size() ? p.lookup(p.size() - 1) : null;
    return p instanceof L().PDFDict ? p : null;
  }

  // Number of colour components for a supported colour space, else 0.
  function componentsOf(ctx, dict) {
    var cs = getv(ctx, dict, 'ColorSpace');
    var n = nameOf(cs);
    if (n === 'DeviceRGB' || n === 'CalRGB') return 3;
    if (n === 'DeviceGray' || n === 'CalGray') return 1;
    if (cs instanceof L().PDFArray && cs.size() >= 1) {
      var fam = nameOf(cs.lookup(0));
      if (fam === 'CalRGB') return 3;
      if (fam === 'CalGray') return 1;
      if (fam === 'ICCBased' && cs.size() >= 2) {
        var icc = cs.lookup(1);
        var iccDict = icc && icc.dict;
        var N = iccDict ? numOf(getv(ctx, iccDict, 'N')) : null;
        if (N === 1 || N === 3) return N;
      }
    }
    return 0; // Indexed, CMYK, Lab, Separation, DeviceN, Pattern... -> skip
  }

  // ---- decoding ----------------------------------------------------------------

  // Undo PNG (>=10) or TIFF (2) predictors for 8-bit samples.
  function unpredict(data, parms, ctx, width, comps) {
    if (!parms) return data;
    var pred = numOf(getv(ctx, parms, 'Predictor')) || 1;
    if (pred === 1) return data;
    var colors = numOf(getv(ctx, parms, 'Colors')) || 1;
    var bpc = numOf(getv(ctx, parms, 'BitsPerComponent')) || 8;
    var cols = numOf(getv(ctx, parms, 'Columns')) || 1;
    if (bpc !== 8 || colors !== comps || cols !== width) throw new Error('unsupported predictor params');
    var bpp = colors, rowLen = colors * cols, out, r, i;

    if (pred === 2) { // TIFF horizontal differencing
      out = new Uint8Array(data);
      var rows = Math.floor(out.length / rowLen);
      for (r = 0; r < rows; r++) {
        var base = r * rowLen;
        for (i = bpp; i < rowLen; i++) out[base + i] = (out[base + i] + out[base + i - bpp]) & 255;
      }
      return out;
    }
    if (pred < 10) throw new Error('unsupported predictor ' + pred);

    var nRows = Math.floor(data.length / (rowLen + 1));
    out = new Uint8Array(nRows * rowLen);
    var prev = new Uint8Array(rowLen);
    for (r = 0; r < nRows; r++) {
      var src = r * (rowLen + 1), type = data[src], dst = r * rowLen;
      src++;
      for (i = 0; i < rowLen; i++) {
        var x = data[src + i];
        var a = i >= bpp ? out[dst + i - bpp] : 0;
        var b = prev[i];
        var c = i >= bpp ? prev[i - bpp] : 0;
        var v;
        switch (type) {
          case 0: v = x; break;
          case 1: v = x + a; break;
          case 2: v = x + b; break;
          case 3: v = x + ((a + b) >> 1); break;
          case 4: {
            var p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
            v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c);
            break;
          }
          default: throw new Error('bad PNG filter type ' + type);
        }
        out[dst + i] = v & 255;
      }
      prev = out.subarray(dst, dst + rowLen);
    }
    return out;
  }

  // Return JPEG bytes without APP1 (Exif/XMP) segments; on any parse doubt return input.
  function stripExif(b) {
    if (b[0] !== 0xFF || b[1] !== 0xD8) return b;
    var parts = [b.subarray(0, 2)], pos = 2, changed = false;
    while (pos + 4 <= b.length && b[pos] === 0xFF) {
      var m = b[pos + 1];
      if (m === 0xDA || m === 0xD9) break;          // start of scan: rest is image data
      if (m === 0xFF) { parts.push(b.subarray(pos, pos + 1)); pos += 1; continue; } // fill byte
      if (m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { parts.push(b.subarray(pos, pos + 2)); pos += 2; continue; }
      var len = (b[pos + 2] << 8) | b[pos + 3];
      if (len < 2 || pos + 2 + len > b.length) return b;
      if (m === 0xE1) changed = true; else parts.push(b.subarray(pos, pos + 2 + len));
      pos += 2 + len;
    }
    if (!changed) return b;
    parts.push(b.subarray(pos));
    var total = 0, i;
    for (i = 0; i < parts.length; i++) total += parts[i].length;
    var out = new Uint8Array(total), o = 0;
    for (i = 0; i < parts.length; i++) { out.set(parts[i], o); o += parts[i].length; }
    return out;
  }

  // Downscale a decoded bitmap for caching if it is huge.
  async function limitBitmap(bmp) {
    var long = Math.max(bmp.width, bmp.height);
    if (long <= CACHE_MAX_SIDE) return bmp;
    var s = CACHE_MAX_SIDE / long;
    var small = await createImageBitmap(bmp, {
      resizeWidth: Math.max(1, Math.round(bmp.width * s)),
      resizeHeight: Math.max(1, Math.round(bmp.height * s)),
      resizeQuality: 'high'
    });
    bmp.close();
    return small;
  }

  // Analyse one image XObject. Returns {kind, comps, parms} if we can handle it, else null.
  function classify(ctx, stream, maskRefs, ref) {
    var dict = stream.dict;
    if (maskRefs.has(ref.toString())) return null;                 // used as SMask/Mask of another image
    var im = getv(ctx, dict, 'ImageMask');
    if (im && String(im) === 'true') return null;
    if (dict.has(nm('Decode'))) return null;
    if (dict.get(nm('Mask')) instanceof L().PDFArray) return null;  // colour-key masking needs exact colours
    var w = numOf(getv(ctx, dict, 'Width')), h = numOf(getv(ctx, dict, 'Height'));
    if (!w || !h || w < MIN_SIDE || h < MIN_SIDE || w * h > MAX_PIXELS) return null;
    if (stream.contents.length < MIN_STREAM_BYTES) return null;
    if (numOf(getv(ctx, dict, 'BitsPerComponent')) !== 8) return null;
    var comps = componentsOf(ctx, dict);
    if (!comps) return null;
    var filters = filtersOf(ctx, dict);
    if (!filters) return null;
    var last = filters[filters.length - 1];
    var pre = filters.slice(0, -1); // e.g. [/ASCII85Decode /DCTDecode] as written by ReportLab
    if (last === 'DCTDecode' && pre.every(function (f) { return PLAIN_FILTERS.indexOf(f) >= 0; })) {
      var dp = lastParms(ctx, dict);
      var ct = dp ? numOf(getv(ctx, dp, 'ColorTransform')) : null;
      if (ct === 0 && comps === 3) return null; // RGB JPEG without YCC transform: rare, skip
      return { kind: 'jpeg', comps: comps, w: w, h: h, pre: pre };
    }
    for (var i = 0; i < filters.length; i++) if (PLAIN_FILTERS.indexOf(filters[i]) < 0) return null;
    return { kind: 'raw', comps: comps, w: w, h: h };
  }

  async function decodeImage(ctx, stream, info) {
    var bmp;
    if (info.kind === 'jpeg') {
      // PDF viewers ignore EXIF orientation, so strip it before the browser applies it.
      var jpeg = stream.contents;
      if (info.pre.length) { // undo ASCII85/Flate/... wrappers around the JPEG data
        var tmp = L().PDFRawStream.of(L().PDFDict.withContext(ctx), jpeg);
        tmp.dict.set(nm('Filter'), ctx.obj(info.pre));
        jpeg = L().decodePDFRawStream(tmp).decode();
      }
      bmp = await createImageBitmap(new Blob([stripExif(jpeg)], { type: 'image/jpeg' }),
        { colorSpaceConversion: 'none' });
      // Dimension mismatch (e.g. EXIF rotation applied, corrupt header): leave it alone.
      if (bmp.width !== info.w || bmp.height !== info.h) { bmp.close(); return null; }
    } else {
      var data = info.kind === 'raw' && filtersOf(ctx, stream.dict).length === 0
        ? stream.contents
        : L().decodePDFRawStream(stream).decode();
      data = unpredict(data, lastParms(ctx, stream.dict), ctx, info.w, info.comps);
      var n = info.w * info.h;
      if (data.length < n * info.comps) return null;
      var rgba = new Uint8ClampedArray(n * 4);
      var i, j;
      if (info.comps === 3) {
        for (i = 0, j = 0; i < n; i++, j += 3) {
          rgba[i * 4] = data[j]; rgba[i * 4 + 1] = data[j + 1]; rgba[i * 4 + 2] = data[j + 2]; rgba[i * 4 + 3] = 255;
        }
      } else {
        for (i = 0; i < n; i++) {
          var g = data[i];
          rgba[i * 4] = g; rgba[i * 4 + 1] = g; rgba[i * 4 + 2] = g; rgba[i * 4 + 3] = 255;
        }
      }
      bmp = await createImageBitmap(new ImageData(rgba, info.w, info.h),
        { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    }
    return limitBitmap(bmp);
  }

  // ---- encoding ----------------------------------------------------------------

  function paramsFor(level) {
    var scale = 1 - 0.55 * level;              // linear downscale factor
    var quality = 0.92 - 0.67 * level;         // JPEG quality
    var maxSide = Math.round(CACHE_MAX_SIDE - 2800 * level); // cap absurd resolutions
    return { scale: scale, quality: quality, maxSide: maxSide };
  }

  async function encodeJpeg(bmp, tw, th, quality) {
    var canvas, blob;
    if (typeof OffscreenCanvas !== 'undefined') {
      canvas = new OffscreenCanvas(tw, th);
    } else {
      canvas = document.createElement('canvas');
      canvas.width = tw; canvas.height = th;
    }
    var g = canvas.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, tw, th);
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = 'high';
    g.drawImage(bmp, 0, 0, tw, th);
    if (canvas.convertToBlob) {
      blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: quality });
    } else {
      blob = await new Promise(function (res) { canvas.toBlob(res, 'image/jpeg', quality); });
    }
    if (canvas.width) { canvas.width = 0; canvas.height = 0; } // release memory early
    return new Uint8Array(await blob.arrayBuffer());
  }

  // New image stream for an entry at the given level, or null if it would not shrink.
  async function streamFor(ctx, entry, level) {
    var p = paramsFor(level);
    var s = Math.min(p.scale, p.maxSide / Math.max(entry.w, entry.h));
    var tw = Math.max(1, Math.round(entry.w * s)), th = Math.max(1, Math.round(entry.h * s));
    var q = Math.round(p.quality * 100) / 100;
    var key = tw + 'x' + th + '@' + q;
    if (entry.cache.has(key)) return entry.cache.get(key);

    var bytes = await encodeJpeg(entry.bitmap, tw, th, q);
    var result = null;
    if (bytes.length < entry.origLen) {
      var d = { Type: 'XObject', Subtype: 'Image', Width: tw, Height: th,
        ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'DCTDecode' };
      var newStream = ctx.stream(bytes, d);
      // Keep transparency / rendering hints pointing at the original objects.
      ['SMask', 'Mask', 'Interpolate', 'Intent', 'OC', 'Metadata', 'StructParent'].forEach(function (k) {
        var v = entry.orig.dict.get(nm(k));
        if (v !== undefined) newStream.dict.set(nm(k), v);
      });
      result = newStream;
    }
    entry.cache.set(key, result);
    return result;
  }

  // ---- public API --------------------------------------------------------------

  async function prepare(bytes, onProgress) {
    var PDFLib = L();
    var doc;
    report(onProgress, 0, 'Reading PDF');
    try {
      doc = await PDFLib.PDFDocument.load(bytes, {
        ignoreEncryption: true, updateMetadata: false, throwOnInvalidObject: false
      });
      if (doc.isEncrypted) return null;
    } catch (e) {
      console.warn('Recompress: cannot parse PDF', e);
      return null;
    }
    try {
      var ctx = doc.context;
      var objects = ctx.enumerateIndirectObjects();
      var images = [];
      var maskRefs = new Set();
      var imageCount = 0;

      // First pass: find image XObjects and refs used as masks of other images.
      objects.forEach(function (pair) {
        var obj = pair[1];
        if (!(obj instanceof PDFLib.PDFRawStream)) return;
        if (nameOf(obj.dict.get(nm('Subtype'))) !== 'Image') return;
        imageCount++;
        images.push(pair);
        ['SMask', 'Mask'].forEach(function (k) {
          var v = obj.dict.get(nm(k));
          if (v instanceof PDFLib.PDFRef) maskRefs.add(v.toString());
        });
      });

      var entries = [];
      var recompressibleBytes = 0;
      for (var i = 0; i < images.length; i++) {
        var ref = images[i][0], stream = images[i][1];
        report(onProgress, 0.05 + 0.95 * i / images.length, 'Decoding image ' + (i + 1) + ' of ' + images.length);
        try {
          var info = classify(ctx, stream, maskRefs, ref);
          if (!info) continue;
          var bmp = await decodeImage(ctx, stream, info);
          if (!bmp) continue;
          entries.push({ ref: ref, orig: stream, origLen: stream.contents.length,
            w: info.w, h: info.h, bitmap: bmp, cache: new Map() });
          recompressibleBytes += stream.contents.length;
        } catch (e) {
          console.warn('Recompress: skipping image', ref.toString(), e);
        }
        await yieldToUI();
      }
      report(onProgress, 1, 'Ready');
      return {
        doc: doc,
        entries: entries,
        info: { imageCount: imageCount, recompressibleBytes: recompressibleBytes,
          totalBytes: bytes.length, pageCount: doc.getPageCount() }
      };
    } catch (e) {
      console.warn('Recompress: prepare failed', e);
      return null;
    }
  }

  async function build(ctx, level, onProgress) {
    level = Math.max(0, Math.min(1, Number(level) || 0));
    var doc = ctx.doc, pctx = doc.context, entries = ctx.entries;
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      report(onProgress, 0.9 * i / entries.length, 'Compressing image ' + (i + 1) + ' of ' + entries.length);
      var replacement = null;
      if (level > 0) {
        try { replacement = await streamFor(pctx, e, level); }
        catch (err) { console.warn('Recompress: encode failed', e.ref.toString(), err); }
      }
      // Always (re)assign so each build is independent of previous ones.
      pctx.assign(e.ref, replacement || e.orig);
      if (level > 0) await yieldToUI();
    }
    report(onProgress, 0.9, 'Saving PDF');
    await yieldToUI();
    var out = await doc.save({ useObjectStreams: true, addDefaultPage: false, updateFieldAppearances: false });
    report(onProgress, 1, 'Done');
    return out;
  }

  window.Recompress = { prepare: prepare, build: build };
})();
