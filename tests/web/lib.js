// SPDX-License-Identifier: GPL-2.0-or-later
//
// Shared helpers for the browser tests (Playwright + Chromium; never run `playwright install`).
// Adapted from doomlegacy-browser tests/web/lib.js (which follows jfsw-browser's, the user's own work).
'use strict';
const { chromium } = require('../tools/playwright.js');
const path = require('path');
const fs = require('fs');
const { serve } = require('../tools/serve.js');

const root = path.resolve(__dirname, '..', '..');
const BUILD = process.env.WASM_DIR ? path.resolve(process.env.WASM_DIR) : path.join(root, 'build-web', 'release');
const PAK0 = path.join(root, 'testdata', 'baseq2', 'pak0.pak');

let checks = 0, failures = 0;
function check(ok, what, detail) {
  checks++;
  if (ok) { console.log('  ok   ' + what); } else { failures++; console.log('  FAIL ' + what + (detail ? ' (' + detail + ')' : '')); }
  return !!ok;
}
function summary(name) {
  console.log(`${name}: ${checks - failures} passed, ${failures} failed`);
  return failures === 0 ? 0 : 1;
}

// Serves the build and testdata/. `mounts` maps more URL paths to local files.
async function start(mounts) {
  if (!fs.existsSync(path.join(BUILD, 'quake2.wasm'))) { throw new Error(`${BUILD}/quake2.wasm not found: run scripts/build-wasm.sh`); }
  if (!fs.existsSync(PAK0)) { throw new Error(`${PAK0} not found: run scripts/fetch-test-data.sh`); }
  // The tests that are not about the game data take the demo's pak0 as a plain file (config.js's data.files, for
  // development); tests/web/data.js and the lobby's own config use the real thing.
  // The file lives in a directory of its own that stop() removes (and the process's exit, if a test dies first).
  const cfgDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'q2-test-config-'));
  const cfg = path.join(cfgDir, 'config.js');
  const rmCfg = () => { try { fs.rmSync(cfgDir, { recursive: true, force: true }); } catch (e) { /* gone */ } };
  process.on('exit', rmCfg);
  fs.writeFileSync(cfg, "window.Q2_CONFIG = { data: { files: [ { url: 'baseq2/pak0.pak', path: 'baseq2/pak0.pak' } ] }, relay: '', testMode: false };\n");
  const server = await serve(BUILD, Object.assign({ '/config.js': cfg }, mounts || {}), 0);
  server.on('close', rmCfg);
  const browser = await chromium.launch();
  return { server, browser, rmCfg, base: `http://127.0.0.1:${server.address().port}/index.html` };
}
async function stop(env) {
  try { await env.browser.close(); } catch (e) { /* already gone */ }
  await new Promise((r) => env.server.close(r));
  if (env.rmCfg) { env.rmCfg(); }
}

// Opens the page; collects uncaught page errors and dialogs. Returns { page, context, errors, consoleErrors }.
async function open(env, query, opts, init) {
  const context = await env.browser.newContext(Object.assign({ viewport: { width: 1000, height: 800 }, deviceScaleFactor: 1 }, opts || {}));
  const page = await context.newPage();
  if (init) { await page.addInitScript(init); }
  const errors = [];
  const consoleErrors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('dialog', (d) => { errors.push('dialog: ' + d.message()); d.dismiss().catch(() => {}); });
  page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
  await page.goto(env.base + (query || ''));
  return { page, context, errors, consoleErrors };
}

async function waitState(page, states, timeout) {
  const list = [].concat(states);
  await page.waitForFunction((l) => l.indexOf(window.q2State) >= 0, list, { timeout: timeout || 60000, polling: 100 });
  return page.evaluate(() => window.q2State);
}

// Waits until a line of the game's output matches `re` (a RegExp), returns the line. `from` skips the lines
// before that index of window.q2Out (see outLength).
async function waitOut(page, re, timeout, from) {
  const h = await page.waitForFunction(([src, flags, start]) => {
    const r = new RegExp(src, flags);
    const out = window.q2Out;
    for (let i = start || 0; i < out.length; i++) { if (r.test(out[i])) return out[i]; }
    return false;
  }, [re.source, re.flags, from || 0], { timeout: timeout || 60000, polling: 100 });
  return h.jsonValue();
}
const outLength = (page) => page.evaluate(() => window.q2Out.length);
const allOut = (page) => page.evaluate(() => window.q2Out.join('\n') + '\n' + window.q2Err.join('\n'));

// What the canvas shows, as the browser composites it (an element screenshot: reading a WebGL canvas directly
// gives a blank picture). Returns { pixels, lit, colors, width, height }: lit is the share of pixels that are not
// black (a colour channel above 24), colors the number of distinct RGB values.
async function canvasStats(page) {
  const png = await page.locator('#canvas').screenshot({ type: 'png' });
  return analysePng(page, png);
}
async function analysePng(page, png) {
  const side = await page.context().newPage();
  try {
    return await side.evaluate(async (data) => {
      const bmp = await createImageBitmap(await (await fetch('data:image/png;base64,' + data)).blob());
      const c = document.createElement('canvas');
      c.width = bmp.width; c.height = bmp.height;
      const g = c.getContext('2d');
      g.drawImage(bmp, 0, 0);
      const px = g.getImageData(0, 0, c.width, c.height).data;
      const seen = new Set();
      let lit = 0;
      for (let i = 0; i < px.length; i += 4) {
        seen.add((px[i] << 16) | (px[i + 1] << 8) | px[i + 2]);
        if (Math.max(px[i], px[i + 1], px[i + 2]) > 24) lit++;
      }
      const n = c.width * c.height;
      return { pixels: n, lit: lit / n, colors: seen.size, width: c.width, height: c.height };
    }, png.toString('base64'));
  } finally { await side.close(); }
}

// A key press the game's polling is sure to see (a plain press() can be down and up between two frames).
async function tap(page, key, ms) { await page.keyboard.down(key); await page.waitForTimeout(ms || 100); await page.keyboard.up(key); }

// Types a command into the game's console, which must be open, and runs it.
async function typeCommand(page, text) {
  await page.keyboard.type(text, { delay: 20 });
  await tap(page, 'Enter');
}
// Opens the console (the key left of 1).
async function openConsole(page) {
  await tap(page, 'Backquote');
  await page.waitForTimeout(600);
}
// Runs a console command by typing it: opens the console if the command is not echoed (the console echoes
// "]command"), up to three times. Returns the index of window.q2Out where the command's output starts, or -1.
async function command(page, text) {
  for (let i = 0; i < 3; i++) {
    const from = await outLength(page);
    await typeCommand(page, text);
    try {
      await waitOut(page, new RegExp('^\\]' + text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'), 3000, from);
      return from;
    } catch (e) {
      await openConsole(page);            // it was closed
    }
  }
  return -1;
}

module.exports = {
  root, BUILD, PAK0, check, summary, start, stop, open, waitState, waitOut, outLength, allOut,
  canvasStats, analysePng, tap, typeCommand, openConsole, command,
};
