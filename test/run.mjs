#!/usr/bin/env node
// Headless QA harness for the in-browser PDF compressor.
// Usage: node test/run.mjs [--only=photo_jpeg,tiny] [--no-ui] [--no-engines] [--headed]
// Writes test/REPORT.md and test/results.json, prints a summary. Exit code 1 on any failure.
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TEST_DIR, '..');
const SAMPLES = path.join(TEST_DIR, 'samples');
const args = Object.fromEntries(process.argv.slice(2).map(a => {
  const m = a.match(/^--([^=]+)(?:=(.*))?$/); return m ? [m[1], m[2] ?? true] : [a, true];
}));

function loadPlaywright() {
  const cands = ['playwright', '/opt/node22/lib/node_modules/playwright', '/opt/node-tools/node_modules/playwright', 'playwright-core'];
  try { cands.push(path.join(require('node:child_process').execSync('npm root -g').toString().trim(), 'playwright')); } catch {}
  for (const c of cands) { try { return require(c); } catch {} }
  throw new Error('Playwright not found. Try: npm i -g playwright@1.63 && npx playwright install chromium');
}
function findChrome(pw) {
  const list = [];
  try { list.push(pw.chromium.executablePath()); } catch {}
  list.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  for (const dir of [process.env.PLAYWRIGHT_BROWSERS_PATH, '/opt/pw-browsers', path.join(process.env.HOME || '', '.cache/ms-playwright')].filter(Boolean)) {
    try {
      for (const d of fs.readdirSync(dir)) if (/^chromium-\d+/.test(d)) list.push(path.join(dir, d, 'chrome-linux64/chrome'), path.join(dir, d, 'chrome-linux/chrome'));
    } catch {}
  }
  return list.find(p => p && fs.existsSync(p));
}
function freePort() {
  return new Promise((res, rej) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
}
async function startServer() {
  const port = await freePort();
  const proc = spawn('python3', ['-m', 'http.server', String(port), '--bind', '127.0.0.1', '--directory', ROOT], { stdio: ['ignore', 'ignore', 'ignore'] });
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/CONTRACT.md`); if (r.ok) return { port, proc }; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  proc.kill(); throw new Error('http.server did not start');
}
const kb = n => n == null ? '-' : n >= 1048576 ? (n / 1048576).toFixed(2) + ' MB' : (n / 1024).toFixed(1) + ' KB';
const pct = (n, o) => (n == null || !o) ? '' : ` (${Math.round(n / o * 100)}%)`;

const ORDER = ['text_only', 'photo_jpeg', 'png_alpha', 'png_predictor', 'grayscale', 'cmyk_jpeg', 'scanned', 'mixed', 'rotated', 'encrypted', 'a85_filters', 'not_a_pdf', 'tiny'];
const IMAGE_HEAVY = new Set(['photo_jpeg', 'png_alpha', 'png_predictor', 'grayscale', 'cmyk_jpeg', 'scanned', 'mixed']);

async function main() {
  const pw = loadPlaywright();
  const exe = findChrome(pw);
  if (!exe) throw new Error('No chromium found (try `npx playwright install chromium`)');
  const { port, proc } = await startServer();
  const base = `http://127.0.0.1:${port}`;
  const browser = await pw.chromium.launch({ executablePath: exe, headless: !args.headed, args: ['--no-sandbox'] });
  const failures = [], warnings = [];
  const results = [];
  const ex = { recompress: fs.existsSync(path.join(ROOT, 'src/recompress.js')), rasterize: fs.existsSync(path.join(ROOT, 'src/rasterize.js')),
    app: fs.existsSync(path.join(ROOT, 'src/app.js')) && fs.existsSync(path.join(ROOT, 'index.html')) };
  console.log(`chromium: ${exe}\nserver: ${base}\nfiles present: ${JSON.stringify(ex)}`);
  try {
    // ---------------- engine tests ----------------
    if (!args['no-engines']) {
      let samples = fs.readdirSync(SAMPLES).filter(f => f.endsWith('.pdf')).map(f => f.replace(/\.pdf$/, ''));
      samples.sort((a, b) => (ORDER.indexOf(a) + 1 || 99) - (ORDER.indexOf(b) + 1 || 99));
      if (args.only) { const o = String(args.only).split(','); samples = samples.filter(s => o.includes(s)); }
      for (const s of samples) {
        // fresh page per sample so one crash/leak doesn't poison the rest
        const page = await browser.newPage();
        const pageErrors = [];
        page.on('pageerror', e => pageErrors.push('pageerror: ' + (e.stack || e.message).split('\n').slice(0, 4).join(' | ')));
        page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) pageErrors.push('console.error: ' + m.text().slice(0, 300)); });
        page.on('response', resp => { if (resp.status() >= 400 && !/favicon/.test(resp.url())) pageErrors.push(`HTTP ${resp.status()} for ${resp.url()}`); });
        page.on('crash', () => pageErrors.push('PAGE CRASHED (likely out of memory)'));
        await page.goto(`${base}/test/harness.html`);
        await page.waitForFunction(() => window.harnessReady === true, null, { timeout: 30000 });
        const t0 = Date.now();
        process.stdout.write(`- ${s} ... `);
        let r;
        try {
          r = await page.evaluate(([u]) => window.runSample(u, ['Recompress', 'Rasterize']), [`/test/samples/${s}.pdf`]);
        } catch (e) {
          r = { url: s, harnessError: String(e.message || e).split('\n').slice(0, 4).join(' | '), engines: {} };
        }
        if (s === 'photo_jpeg' || s === 'rotated') {
          try { r.thumb = await page.evaluate(u => window.thumbTest(u), `/test/samples/${s}.pdf`); } catch (e) { r.thumb = { error: { message: String(e.message) } }; }
        }
        r.sample = s; r.wallMs = Date.now() - t0; r.pageErrors = pageErrors;
        results.push(r);
        console.log(`${(r.wallMs / 1000).toFixed(1)}s`);
        await page.close().catch(() => {});
        judge(r, failures, warnings);
      }
    }
    // ---------------- UI flow ----------------
    let ui = null;
    if (!args['no-ui']) {
      if (ex.app) ui = await uiFlow(browser, base, failures, warnings);
      else ui = { skipped: 'index.html or src/app.js missing' };
      if (ex.app) ui.extra = await uiExtra(browser, base, failures, warnings);
    }
    writeReport(results, ui, failures, warnings, ex);
  } finally {
    await browser.close().catch(() => {});
    proc.kill();
  }
  console.log(`\n${failures.length} failure(s), ${warnings.length} warning(s). Report: test/REPORT.md`);
  for (const f of failures) console.log('FAIL ' + f);
  for (const w of warnings) console.log('WARN ' + w);
  process.exitCode = failures.length ? 1 : 0;
}

function judge(r, failures, warnings) {
  const s = r.sample;
  if (r.harnessError) failures.push(`[${s}] harness/page error: ${r.harnessError}`);
  for (const e of r.pageErrors || []) failures.push(`[${s}] ${e}`);
  for (const e of r.loadErrors || []) if (!/missing/.test(e)) failures.push(`[${s}] script load error: ${e}`);
  if (r.thumb && (r.thumb.error || r.thumb.ok === false)) failures.push(`[${s}] Rasterize.thumb failed: ${JSON.stringify(r.thumb)}`);
  if (r.thumb && r.thumb.inputDetached) warnings.push(`[${s}] Rasterize.thumb detached the caller's Uint8Array (pdf.js transfer) - caller can't reuse bytes`);
  for (const [name, e] of Object.entries(r.engines || {})) {
    if (!e.present) continue;
    const tag = `[${s}] ${name}`;
    if (e.badInput) {
      if (e.prepare?.error && /TIMEOUT/.test(e.prepare.error.message)) failures.push(`${tag}.prepare hung on garbage input`);
      else if (e.prepare?.error && name === 'Recompress') failures.push(`${tag}.prepare threw on garbage input (contract: return null): ${e.prepare.error.message}`);
      else if (e.prepare && !e.prepare.error && !e.prepare.returnedNull) failures.push(`${tag}.prepare returned a ctx for a non-PDF`);
      continue;
    }
    if (e.prepare?.error) { failures.push(`${tag}.prepare threw: ${e.prepare.error.message}\n    ${(e.prepare.error.stack || '').replace(/\n/g, '\n    ')}`); continue; }
    if (e.inputDetached) warnings.push(`${tag}.prepare detached the caller's Uint8Array (byteLength 0 afterwards) - caller must pass a copy`);
    if (e.skipped === 'prepare returned null') {
      if (name === 'Rasterize') failures.push(`${tag}.prepare returned null for a valid PDF`);
      else if (s !== 'encrypted') failures.push(`${tag}.prepare returned null for a valid unencrypted PDF`);
      continue;
    }
    const lv = e.levels || {};
    for (const [L, x] of Object.entries(lv)) {
      if (x.error) failures.push(`${tag}.build(level ${L}) threw: ${x.error.message}\n    ${(x.error.stack || '').replace(/\n/g, '\n    ')}`);
      else if (x.returnedNull) failures.push(`${tag}.build(level ${L}) returned null`);
      else if (x.valid && !x.valid.ok) failures.push(`${tag}.build(level ${L}) invalid output: ${x.valid.problems.join('; ')}`);
    }
    const sz = ['0', '0.5', '1'].map(k => lv[k]?.size);
    if (sz.every(v => v != null)) {
      if (sz[1] > sz[0] * 1.02 || sz[2] > sz[1] * 1.02) warnings.push(`${tag} sizes not decreasing with level: L0=${sz[0]} L0.5=${sz[1]} L1=${sz[2]}`);
      if (IMAGE_HEAVY.has(s) && sz[2] >= r.size) failures.push(`${tag} level 1 output (${sz[2]}) not smaller than original (${r.size}) on image-heavy sample`);
      if (name === 'Recompress' && sz[0] > r.size * 1.05) warnings.push(`${tag} level 0 (lossless) output ${sz[0]} > original ${r.size} by >5%`);
    }
    if (e.progress && e.progress.calls === 0) warnings.push(`${tag} never called onProgress`);
    if (e.progress && e.progress.bad) warnings.push(`${tag} onProgress called with ${e.progress.bad} out-of-range fraction(s)`);
    if (e.disposeError) failures.push(`${tag}.dispose threw: ${e.disposeError.message}`);
  }
}

// ---------------- full UI flow on index.html ----------------
async function uiFlow(browser, base, failures, warnings) {
  const ui = { steps: [] };
  const ctx = await browser.newContext({ acceptDownloads: true });
  const page = await ctx.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push('pageerror: ' + (e.stack || e.message).split('\n').slice(0, 4).join(' | ')));
  page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errs.push('console.error: ' + m.text().slice(0, 300)); });
  page.on('response', resp => { if (resp.status() >= 400 && !/favicon/.test(resp.url())) errs.push(`HTTP ${resp.status()} for ${resp.url()}`); });
  page.on('dialog', d => { errs.push('dialog opened: ' + d.type() + ' ' + d.message()); d.dismiss().catch(() => {}); });
  const step = m => { ui.steps.push(m); console.log('  ui: ' + m); };
  const file = path.join(SAMPLES, 'photo_jpeg.pdf');
  const orig = fs.statSync(file).size;
  ui.original = orig;
  try {
    console.log('- UI flow (index.html, photo_jpeg.pdf, target 30%)');
    await page.goto(`${base}/index.html`);
    await page.waitForLoadState('load');
    step('loaded index.html');
    const input = page.locator('input[type=file]').first();
    if (!(await input.count())) throw new Error('no <input type=file> on page');
    await input.setInputFiles(file);
    step('file set');
    await page.waitForTimeout(500);
    // wait for analysis to settle (slider enabled)
    const target = Math.round(orig * 0.30);
    ui.targetBytes = target;
    const num = page.locator('input[type=number]:visible').first();
    const range = page.locator('input[type=range]').first();
    await page.waitForFunction(() => { const r = document.querySelector('input[type=range]'); const n = document.querySelector('input[type=number]'); return (r && !r.disabled) || (n && !n.disabled); }, null, { timeout: 120000 }).catch(() => {});
    const unitSel = page.locator('select#unit, select[aria-label=Unit]').first();
    if (await unitSel.count()) { await unitSel.selectOption('MB').catch(() => {}); }
    if (await num.count()) {
      // Units unknown: infer from current value vs original size.
      const cur = parseFloat(await num.inputValue() || '0');
      const unitHint = (await page.evaluate(el => (el.closest('label,div,section')?.textContent || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.title || ''), await num.elementHandle()));
      let val;
      if (/%/.test(unitHint) && !/MB|KB/i.test(unitHint)) val = 30;
      else if (/\bKB\b/i.test(unitHint) && !/\bMB\b/i.test(unitHint)) val = (target / 1024).toFixed(0);
      else if (cur > 0 && cur <= 100 && /%/.test(unitHint)) val = 30;
      else val = (target / 1048576).toFixed(2);
      ui.numberInputHint = unitHint.replace(/\s+/g, ' ').trim().slice(0, 160);
      await num.fill(String(val));
      await num.press('Enter').catch(() => {});
      await num.dispatchEvent('change');
      step(`number input set to ${val} (hint: "${ui.numberInputHint.slice(0, 60)}")`);
    } else if (await range.count()) {
      await range.evaluate((el, frac) => {
        const min = +el.min || 0, max = +el.max || 100;
        el.value = String(min + (max - min) * frac);
        el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
      }, 0.30);
      step('range slider set to 30% of its span');
    } else throw new Error('no target-size control (input[type=number] / input[type=range])');
    const btn = page.getByRole('button', { name: /compress/i }).first();
    if (!(await btn.count())) throw new Error('no button named /compress/i');
    const t0 = Date.now();
    await btn.click({ timeout: 60000 });
    step('clicked compress');
    const dlBtn = page.locator('button:visible, a:visible').filter({ hasText: /download/i }).first();
    await dlBtn.waitFor({ state: 'visible', timeout: 240000 });
    ui.compressMs = Date.now() - t0;
    step(`download control visible after ${(ui.compressMs / 1000).toFixed(1)}s`);
    const text = await page.evaluate(() => document.body.innerText);
    ui.pageTextExcerpt = text.replace(/\s+/g, ' ').slice(0, 600);
    // Try the actual download (outside viewer: <a download> fallback)
    try {
      const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), dlBtn.click()]);
      const p = await dl.path();
      ui.downloadName = dl.suggestedFilename();
      ui.downloadSize = fs.statSync(p).size;
      const head = fs.readFileSync(p).subarray(0, 5).toString();
      step(`downloaded ${ui.downloadName} = ${ui.downloadSize} bytes (${Math.round(ui.downloadSize / orig * 100)}% of original), header ${JSON.stringify(head)}`);
      if (head !== '%PDF-') failures.push(`[UI] downloaded file is not a PDF (header ${JSON.stringify(head)})`);
      if (ui.downloadSize > target * 1.0) failures.push(`[UI] result ${ui.downloadSize} bytes > target ${target} bytes (30% of ${orig})`);
      if (!/\.pdf$/i.test(ui.downloadName)) warnings.push(`[UI] download filename ${ui.downloadName} lacks .pdf`);
    } catch (e) {
      failures.push(`[UI] clicking download did not produce a download: ${String(e.message).split('\n')[0]}`);
    }
    // Is a size <= target shown anywhere in the text?
    const shown = [...text.matchAll(/(\d+(?:[.,]\d+)?)\s*(KB|MB|kB|B)\b/g)].map(m => parseFloat(m[1].replace(',', '.')) * (/^MB$/i.test(m[2]) ? 1048576 : /^KB$/i.test(m[2]) ? 1024 : 1));
    ui.sizesShown = shown.map(Math.round);
    if (!shown.some(v => v <= target * 1.05 && v > 0)) failures.push(`[UI] no displayed size <= target (${kb(target)}) found in page text; sizes shown: ${shown.map(v => kb(v)).join(', ')}`);
  } catch (e) {
    failures.push(`[UI] flow failed: ${String(e.message).split('\n').slice(0, 3).join(' | ')}`);
    ui.error = String(e.message).split('\n')[0];
    try { ui.pageTextExcerpt = (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').slice(0, 600); } catch {}
  }
  try { await page.screenshot({ path: path.join(TEST_DIR, 'ui_result.png'), fullPage: true }); ui.screenshot = 'test/ui_result.png'; } catch {}
  ui.errors = errs;
  for (const e of errs) failures.push('[UI] ' + e);
  await ctx.close().catch(() => {});
  return ui;
}


// Extra UI scenarios: garbage file, unreachable target, encrypted file. Fail only on errors/hangs.
async function uiExtra(browser, base, failures, warnings) {
  const out = [];
  const scen = [
    { file: 'not_a_pdf.pdf', frac: null, expectError: true },
    { file: 'text_only.pdf', frac: 0.10 },
    { file: 'encrypted.pdf', frac: 0.30, allowError: /keep(ing)? text sharp/i },
    { file: 'encrypted.pdf', frac: 0.30, sharpOff: true },
    { file: 'scanned.pdf', frac: 0.15, sharpOff: true },
  ];
  for (const sc of scen) {
    const ctx = await browser.newContext({ acceptDownloads: true });
    const page = await ctx.newPage();
    const errs = [];
    page.on('pageerror', e => errs.push('pageerror: ' + (e.stack || e.message).split('\n').slice(0, 4).join(' | ')));
    page.on('console', m => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errs.push('console.error: ' + m.text().slice(0, 300)); });
    page.on('dialog', d => { errs.push('dialog opened: ' + d.message()); d.dismiss().catch(() => {}); });
    const r = { file: sc.file, frac: sc.frac, sharpOff: !!sc.sharpOff };
    const orig = fs.statSync(path.join(SAMPLES, sc.file)).size;
    console.log(`- UI extra: ${sc.file}${sc.frac ? ' target ' + sc.frac * 100 + '%' : ''}${sc.sharpOff ? ' (Keep text sharp OFF)' : ''}`);
    try {
      await page.goto(`${base}/index.html`);
      await page.locator('input[type=file]').first().setInputFiles(path.join(SAMPLES, sc.file));
      if (sc.expectError) {
        await page.waitForTimeout(3000);
        const txt = (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ');
        r.text = txt.slice(0, 300);
        const m = txt.match(/[^.]*(not a (valid )?pdf|isn.t a valid|couldn.t|could not|can.t|cannot|error|invalid|damaged|corrupt|unable)[^.]*\.?/i);
        r.message = m ? m[0].trim().slice(0, 200) : null;
        if (!m) failures.push(`[UI ${sc.file}] no error message shown for a non-PDF file (page text: "${txt.slice(0, 160)}")`);
      } else {
        await page.waitForFunction(() => { const n = document.querySelector('input[type=number]'); return n && !n.disabled && n.value; }, null, { timeout: 120000 });
        if (sc.sharpOff) {
          const cb = page.locator('input[type=checkbox]').first();
          if (await cb.count()) { await cb.evaluate(el => { if (el.checked) el.click(); }); }
        }
        const target = Math.round(orig * sc.frac); r.target = target;
        const unitSel = page.locator('select#unit, select[aria-label=Unit]').first();
        if (await unitSel.count()) await unitSel.selectOption('KB').catch(() => {});
        const num = page.locator('input[type=number]').first();
        await num.fill(String(Math.round(target / 1024 * 10) / 10)); await num.press('Enter').catch(() => {}); await num.dispatchEvent('change');
        r.typed = Math.round(target / 1024 * 10) / 10;
        r.effective = await num.inputValue();
        r.effectiveUnit = (await unitSel.count()) ? await unitSel.inputValue() : '';
        const effBytes = parseFloat(r.effective) * (r.effectiveUnit === 'MB' ? 1048576 : 1024);
        if (Math.abs(effBytes - target) > Math.max(1024, target * 0.05)) {
          warnings.push(`[UI ${sc.file}] typed target ${r.typed} KB was silently changed to ${r.effective} ${r.effectiveUnit} (clamped to the slider range) with no message`);
          r.clamped = true;
        }
        const t0 = Date.now();
        await page.getByRole('button', { name: /^compress$/i }).first().click({ timeout: 30000 });
        const dl = page.locator('button:visible, a:visible').filter({ hasText: /^\s*download\s*$/i }).first();
        const ERR = /can.t be compressed|couldn.t be (processed|opened)|something went wrong|encrypted or damaged|didn.t load/i;
        const errText = () => page.evaluate(src => { const re = new RegExp(src, 'i');
          const els = [...document.querySelectorAll('[role=alert], .error, #error, p, div')].filter(e => e.offsetParent && e.children.length < 3 && re.test(e.textContent));
          return els.length ? els[els.length - 1].textContent.trim() : null; }, ERR.source);
        for (let w = 0; w < 600; w++) {
          if (await dl.isVisible()) break;
          const t = await errText(); if (t) { r.message = t.replace(/\s+/g, ' ').slice(0, 240); break; }
          await page.waitForTimeout(500);
        }
        if (!(await dl.isVisible())) {
          if (r.message && sc.allowError && sc.allowError.test(r.message)) { r.expectedError = true; throw Object.assign(new Error('expected'), { expected: true }); }
          throw new Error(r.message ? 'UI showed error instead of a result: ' + r.message : 'no result or error within 300s');
        }
        r.ms = Date.now() - t0;
        try {
          const [d] = await Promise.all([page.waitForEvent('download', { timeout: 20000 }), dl.click()]);
          r.size = fs.statSync(await d.path()).size;
        } catch (e) { failures.push(`[UI ${sc.file}] download click produced no download: ${String(e.message).split('\n')[0]}`); }
        const txt = (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ');
        const i = txt.indexOf('Result'); r.text = txt.slice(Math.max(0, txt.lastIndexOf('Result') - 10), txt.lastIndexOf('Result') + 260);
        if (r.size != null && r.size > target && !r.clamped) {
          const explained = /couldn|could not|can.t|cannot|closest|smallest|not reach|larger than|above|over/i.test(txt);
          (explained ? warnings : failures).push(`[UI ${sc.file}] result ${r.size} B > target ${target} B (${Math.round(sc.frac * 100)}%)${explained ? ' (UI explains it)' : ' and UI shows no explanation'}`);
        }
      }
    } catch (e) {
      if (e.expected) { /* clear, actionable error was the expected outcome */ } else {
      failures.push(`[UI ${sc.file}] flow failed: ${String(e.message).split('\n').slice(0, 2).join(' | ')}`);
      r.error = String(e.message).split('\n')[0]; }
      try { r.text = (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').slice(0, 300); } catch {}
    }
    try { await page.screenshot({ path: path.join(TEST_DIR, `ui_${sc.file.replace('.pdf', '')}.png`), fullPage: true }); } catch {}
    r.errors = errs; for (const e of errs) failures.push(`[UI ${sc.file}] ${e}`);
    out.push(r);
    await ctx.close().catch(() => {});
  }
  return out;
}

function writeReport(results, ui, failures, warnings, ex) {
  const L = ['# QA report — PDF compressor', '', `Generated ${new Date().toISOString()} by \`node test/run.mjs\`.`, '',
    `Files present: recompress.js=${ex.recompress}, rasterize.js=${ex.rasterize}, index.html+app.js=${ex.app}`, '',
    `**${failures.length} failure(s), ${warnings.length} warning(s).**`, '', '## Engine results', '',
    'Sizes are output bytes (percent of original). ✗ = invalid output / error, "null" = engine declined. Valid = every produced output reopened in pdf.js with same page count, page sizes within 1pt, page 1 renders and looks like the original.', '',
    '| Sample | Original | Recompress L0 | L0.5 | L1 | Raster L0 | L0.5 | L1 | Valid? | Time (s) | Page-1 diff R/Z L1 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---|---:|---|'];
  for (const r of results) {
    const cell = (e, k) => {
      if (!e || !e.present) return 'n/a';
      if (e.badInput) return e.prepare?.error ? 'threw' : e.prepare?.returnedNull ? 'null ✓' : 'ctx?!';
      if (e.prepare?.error) return '✗ prepare';
      if (e.skipped) return 'null';
      const x = e.levels?.[k]; if (!x) return '-';
      if (x.error) return '✗ ' + x.error.message.slice(0, 30);
      if (x.returnedNull) return 'null';
      return kb(x.size) + pct(x.size, r.size) + (x.valid?.ok ? '' : ' ✗');
    };
    const R = r.engines?.Recompress, Z = r.engines?.Rasterize;
    const allValid = [R, Z].every(e => !e || !e.levels || Object.values(e.levels).every(x => !x.error && (x.returnedNull || x.valid?.ok)))
      && ![R, Z].some(e => e?.prepare?.error && !e.badInput) && !r.harnessError && !(r.pageErrors || []).length;
    const d = e => e?.levels?.['1']?.valid?.diff ?? '-';
    L.push(`| ${r.sample} | ${kb(r.size)} | ${cell(R, '0')} | ${cell(R, '0.5')} | ${cell(R, '1')} | ${cell(Z, '0')} | ${cell(Z, '0.5')} | ${cell(Z, '1')} | ${allValid ? 'yes' : '**NO**'} | ${(r.wallMs / 1000).toFixed(1)} | ${d(R)} / ${d(Z)} |`);
  }
  L.push('', '### Timings (ms)', '', '| Sample | R.prepare | R L0 | R L0.5 | R L1 | Z.prepare | Z L0 | Z L0.5 | Z L1 | R info |', '|---|---:|---:|---:|---:|---:|---:|---:|---:|---|');
  for (const r of results) {
    const R = r.engines?.Recompress || {}, Z = r.engines?.Rasterize || {};
    const t = (e, k) => e.levels?.[k]?.ms ?? '-';
    L.push(`| ${r.sample} | ${R.prepare?.ms ?? '-'} | ${t(R, '0')} | ${t(R, '0.5')} | ${t(R, '1')} | ${Z.prepare?.ms ?? '-'} | ${t(Z, '0')} | ${t(Z, '0.5')} | ${t(Z, '1')} | ${R.prepare?.info ? JSON.stringify(R.prepare.info) : ''} |`);
  }
  L.push('', '## UI flow (index.html, photo_jpeg.pdf, target 30%)', '');
  if (!ui) L.push('not run');
  else if (ui.skipped) L.push('Skipped: ' + ui.skipped);
  else {
    L.push(`- Original: ${ui.original} bytes; target: ${ui.targetBytes} bytes`);
    for (const s of ui.steps) L.push('- ' + s);
    if (ui.error) L.push('- **error:** ' + ui.error);
    if (ui.sizesShown) L.push(`- sizes found in page text: ${ui.sizesShown.map(v => kb(v)).join(', ')}`);
    if (ui.pageTextExcerpt) L.push('- page text: `' + ui.pageTextExcerpt.replace(/`/g, "'").slice(0, 400) + '`');
    if (ui.screenshot) L.push('- screenshot: ' + ui.screenshot);
    L.push(`- console/page errors: ${ui.errors?.length ? ui.errors.join(' ; ') : 'none'}`);
  }
  if (ui?.extra?.length) {
    L.push('', '### Extra UI scenarios', '', '| File | Target | Result size | Time (s) | Notes |', '|---|---:|---:|---:|---|');
    for (const r of ui.extra) {
      const note = (r.expectedError ? 'expected, actionable error shown: ' : '') + (r.clamped ? `typed ${r.typed} KB, UI clamped to ${r.effective} ${r.effectiveUnit} — ` : '') + (r.error ? 'ERROR: ' + r.error + ' — ' : '') + (r.message || r.text || '').replace(/\|/g, '/').slice(0, 180) + (r.errors?.length ? ' — errors: ' + r.errors.join(' ; ') : '');
      L.push(`| ${r.file}${r.sharpOff ? ' (sharp off)' : ''} | ${r.target ? kb(r.target) + ' (' + Math.round(r.frac * 100) + '%)' : '-'} | ${r.size != null ? kb(r.size) : '-'} | ${r.ms ? (r.ms / 1000).toFixed(1) : '-'} | ${note} |`);
    }
  }
  L.push('', '## Failures', '', ...(failures.length ? failures.map(f => '- ' + f.replace(/\n/g, '\n  ')) : ['none']));
  L.push('', '## Warnings', '', ...(warnings.length ? warnings.map(w => '- ' + w) : ['none']), '');
  fs.writeFileSync(path.join(TEST_DIR, 'REPORT.md'), L.join('\n'));
  fs.writeFileSync(path.join(TEST_DIR, 'results.json'), JSON.stringify({ results, ui, failures, warnings }, null, 1));
}

main().catch(e => { console.error(e); process.exit(2); });
