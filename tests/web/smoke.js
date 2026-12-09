#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
//
// Browser smoke test of the browser build (doc/browser-port/PLAN.md, C2 acceptance 1-3 and 5).
//
//   node tests/web/smoke.js
//   SMOKE_SABOTAGE=blank node tests/web/smoke.js   # blacks out the picture after the map loaded: the picture check must FAIL
//   SMOKE_SABOTAGE=noquit node tests/web/smoke.js  # the page ignores the game's exit: the end-state checks must FAIL
//
// Serves build-web/release (WASM_DIR=DIR for another build) and testdata/ (scripts/fetch-test-data.sh), loads the
// page with ?test=1 and the demo's pak0.pak, and in one game:
//   1. plays the demo q2demo1.dm2 as a timedemo, driven by the MessageChannel pacing (fast=1, Module.q2Fast), until
//      it prints its "N frames, S seconds: F fps" summary; the game module baseq2/game.wasm is loaded;
//   2. `map demo1` from the console: the picture is not black (more than 10% of the canvas lit); the check is first
//      shown to fail on the canvas before the game started;
//   3. `map doesnotexist`: the error is printed and the loop keeps running (a later command is still executed);
//   4. `quit`: the page shows its end state ("The game has ended.", the reload button), exit status 0, the loop
//      has stopped;
//   5. (another page) a fatal error, Sys_Error, ends in the page's error state with the game's message;
// and that there is no "Aborted", no uncaught page error and no exception from the game anywhere.
'use strict';
const t = require('./lib.js');

const SAB = process.env.SMOKE_SABOTAGE || '';
// noquit: the page's Module.onExit does nothing (set as page.js hands Module to createQuake2).
const INIT = SAB === 'noquit' ? () => {
  let f;
  Object.defineProperty(window, 'createQuake2', { configurable: true, get() { return f && ((m) => { m.onExit = function () {}; return f(m); }); }, set(v) { f = v; } });
} : undefined;

const LIT_MIN = 0.10;
const TIMEDEMO_RE = /^\d+ frames, [\d.]+ seconds: [\d.]+ fps/;

async function main() {
  const env = await t.start();
  try {
    const args = ['+set', 'timedemo', '1', '+demomap', 'q2demo1.dm2'];
    const q = '?test=1&persist=0&audio=dummy&nolock=1&fast=1&args=' + encodeURIComponent(JSON.stringify(args));
    const o = await t.open(env, q, undefined, INIT);
    const { page } = o;
    await t.waitState(page, ['ready', 'error'], 120000);
    t.check((await page.evaluate(() => window.q2State)) === 'ready', 'the page loaded the build and the data and offers the start button');

    // The picture check must be able to fail: the canvas before the game starts is black.
    await page.evaluate(() => { document.getElementById('overlay').hidden = true; });
    const before = await t.canvasStats(page);
    t.check(before.lit <= LIT_MIN, `picture check: the canvas before the game starts counts as black (${(100 * before.lit).toFixed(1)}% lit)`);
    await page.evaluate(() => { document.getElementById('overlay').hidden = false; });

    // 1. the timedemo
    await page.click('#start');
    const started = Date.now();
    let line = '';
    try { line = await t.waitOut(page, TIMEDEMO_RE, 240000); } catch (e) { line = ''; }
    t.check(!!line, `the timedemo of q2demo1.dm2 played to its end: "${line}" (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    let out = await t.allOut(page);
    t.check(/^Loaded game module: \/q2\/baseq2\/game\.wasm$/m.test(out), 'baseq2/game.wasm was loaded ("Loaded game module: /q2/baseq2/game.wasm")');
    t.check(/Game is baseq2/.test(out), '... and its GetGameAPI and Init ran ("Game is baseq2 ...")');
    t.check((await page.evaluate(() => window.q2Test.pacing)) === 'message', 'the main loop ran from MessageChannel messages (fast=1: Module.q2Pacing is "message")');

    // 2. map demo1, the picture
    await page.waitForTimeout(500);
    let from = await t.command(page, 'map demo1');
    let loaded = '';
    if (from >= 0) { try { loaded = await t.waitOut(page, /^Loaded game module: /, 60000, from); } catch (e) { loaded = ''; } }
    t.check(!!loaded, '`map demo1` started a game (the game module is loaded again)');
    await page.waitForTimeout(3000);
    if (SAB === 'blank') { await page.evaluate(() => { document.getElementById('canvas').style.filter = 'brightness(0)'; }); }
    const stats = await t.canvasStats(page);
    t.check(stats.lit > LIT_MIN, `after \`map demo1\` the canvas is not black: ${(100 * stats.lit).toFixed(1)}% lit, ${stats.colors} colours, ${stats.width}x${stats.height}`);
    if (process.env.SMOKE_SHOT) { await page.screenshot({ path: process.env.SMOKE_SHOT }); }

    // 3. a map that does not exist
    from = await t.command(page, 'map doesnotexist');
    let err = '';
    if (from >= 0) { try { err = await t.waitOut(page, /Can't find maps\/doesnotexist\.bsp|Couldn't load maps\/doesnotexist\.bsp/, 20000, from); } catch (e) { err = ''; } }
    t.check(!!err, `\`map doesnotexist\` prints the error: "${err}"`);
    const word = 'still-running-' + Date.now();
    from = await t.command(page, 'echo ' + word);
    let echoed = '';
    if (from >= 0) { try { echoed = await t.waitOut(page, new RegExp('^' + word), 20000, from); } catch (e) { echoed = ''; } }
    t.check(!!echoed, '... and the main loop keeps running (a later `echo` is executed)');
    t.check((await page.evaluate(() => window.q2State)) === 'running', '... the page still shows the game');

    // 4. quit
    await t.command(page, 'quit');
    let state;
    try { state = await t.waitState(page, ['ended', 'error'], 20000); } catch (e) { state = 'timeout (' + await page.evaluate(() => window.q2State) + ')'; }
    const end = await page.evaluate(() => ({
      exit: window.q2Exit, status: document.getElementById('status').textContent,
      reload: !document.getElementById('reload').hidden, overlay: !document.getElementById('overlay').hidden,
      lines: window.q2Out.length,
    }));
    t.check(state === 'ended' && end.reload && end.overlay, `\`quit\` ends the game and the page shows its end state (state ${state}, overlay ${end.overlay}, reload button ${end.reload})`);
    t.check(/The game has ended\./.test(end.status), `... with its message: "${end.status.replace(/\n/g, ' / ')}"`);
    t.check(end.exit && end.exit.code === 0, `... exit status 0 (${JSON.stringify(end.exit)})`);
    await page.waitForTimeout(1500);
    const after = await page.evaluate(() => window.q2Out.length);
    t.check(after === end.lines, `... and the loop has stopped (no output after the end: ${after - end.lines} lines)`);

    out = await t.allOut(page);
    t.check(!/Aborted|RuntimeError|TypeError|is not a function/.test(out), 'no "Aborted" and no JavaScript or WebAssembly exception in the game\'s output',
      (out.match(/.*(Aborted|RuntimeError|TypeError|is not a function).*/) || [''])[0]);
    t.check(o.errors.length === 0, 'no uncaught page error', o.errors.join(' | '));
    t.check(o.consoleErrors.length === 0, 'no error in the browser console', o.consoleErrors.slice(0, 3).join(' | '));
    await o.context.close();

    // 5. a fatal error (no pak0.pak: only license.txt is given): Sys_Error ends the game and the page shows the error
    {
      const e = await t.open(env, '?test=1&persist=0&audio=dummy&nolock=1&files=/license.txt', undefined, INIT);
      await t.waitState(e.page, ['ready', 'error'], 120000);
      await e.page.click('#start');
      let st;
      try { st = await t.waitState(e.page, ['ended', 'error'], 60000); } catch (x) { st = 'timeout'; }
      const r = await e.page.evaluate(() => ({ exit: window.q2Exit, status: document.getElementById('status').textContent,
        reload: !document.getElementById('reload').hidden }));
      t.check(st === 'error' && r.reload, `a fatal error (no game data) ends the game in the page's error state (state ${st}, reload button ${r.reload})`);
      t.check(r.exit && r.exit.code === 1 && /colormap\.pcx/.test(r.status), `... with the game's error on the page: "${r.status.replace(/\n/g, ' / ')}"`);
      t.check(e.errors.length === 0, '... and no uncaught page error', e.errors.join(' | '));
      await e.context.close();
    }
  } finally { await t.stop(env); }
  return t.summary('smoke');
}
main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
