#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
//
// Browser smoke test of the browser build (doc/browser-port/PLAN.md, C2 acceptance 1-3 and 5).
// Adapted from doomlegacy-browser tests/web/smoke.js and exits.js (structure, picture check, sabotage modes).
//
//   node tests/web/smoke.js
//   SMOKE_SABOTAGE=blank node tests/web/smoke.js   # blacks out the picture after the map loaded: the picture check must FAIL
//   SMOKE_SABOTAGE=noquit node tests/web/smoke.js  # the page ignores the game's exit: the end-state checks must FAIL
//
// Serves build-web/release (WASM_DIR=DIR for another build) and testdata/ (scripts/fetch-test-data.sh), loads the
// page with ?test=1 and the demo's pak0.pak, and in one game:
//   1. plays the demo q2demo1.dm2 as a timedemo with the page's test pacing (fast=1): the page runs every frame from
//      a MessageChannel message (counted: MessagePort posts, frames the page ran, and no animation frames used),
//      until the demo prints its "N frames, S seconds: F fps" summary; the game module baseq2/game.wasm is loaded;
//   2. `map demo1` from the console: the picture is not black (more than 10% of the canvas lit); the check is first
//      shown to fail on the canvas before the game started;
//   3. `map doesnotexist`: the error is printed and the loop keeps running (a later command is still executed);
//   4. `quit`: the page shows its end state ("The game has ended.", the reload button), exit status 0, the loop
//      has stopped;
// in a second game, without test pacing (what players get):
//   5. the main loop runs from animation frames (requestAnimationFrame), never from setTimeout(0), with r_vsync 0
//      and 1 and after a vid_restart (SDL turns a swap interval into a change of the loop's timing), and the picture
//      is drawn after the vid_restart;
// in a third:
//   6. a fatal error, Sys_Error, ends in the page's error state with the game's message;
// and that there is no "Aborted", no uncaught page error and no exception from the game anywhere.
'use strict';
const t = require('./lib.js');

const SAB = process.env.SMOKE_SABOTAGE || '';
// Counts what schedules work in the page: animation frames, setTimeout(0) and MessagePort posts (window.__pace).
// noquit: the page's Module.onExit does nothing (set as page.js hands Module to createQuake2).
const INIT = `(() => {
  const p = window.__pace = { raf: 0, timeout0: 0, posts: 0 };
  const raf = window.requestAnimationFrame;
  window.requestAnimationFrame = function (f) { p.raf++; return raf.call(window, f); };
  const st = window.setTimeout;
  window.setTimeout = function (f, d, ...a) { if (!d) p.timeout0++; return st.call(window, f, d, ...a); };
  const pm = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (...a) { p.posts++; return pm.apply(this, a); };
  if (${JSON.stringify(SAB === 'noquit')}) {
    let f;
    Object.defineProperty(window, 'createQuake2', { configurable: true, get() { return f && ((m) => { m.onExit = function () {}; return f(m); }); }, set(v) { f = v; } });
  }
})();`;
const pace = (page) => page.evaluate(() => Object.assign({ at: performance.now(), frames: window.q2Test.pacedFrames || 0 }, window.__pace));
// What ran per second between two pace() readings.
function rates(a, b) {
  const s = (b.at - a.at) / 1000;
  const r = (k) => (b[k] - a[k]) / s;
  return { raf: r('raf'), timeout0: r('timeout0'), posts: r('posts'), frames: r('frames'), text: `${r('raf').toFixed(0)} animation frames/s, ${r('timeout0').toFixed(0)} setTimeout(0)/s, ${r('posts').toFixed(0)} MessagePort posts/s, ${r('frames').toFixed(0)} page-run frames/s` };
}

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
    // (before the game starts the page keeps the canvas out of sight: show it, as it is while the game runs)
    await page.evaluate(() => { document.getElementById('overlay').hidden = true; document.getElementById('stage').classList.add('running'); });
    const before = await t.canvasStats(page);
    t.check(before.lit <= LIT_MIN, `picture check: the canvas before the game starts counts as black (${(100 * before.lit).toFixed(1)}% lit)`);
    await page.evaluate(() => { document.getElementById('overlay').hidden = false; document.getElementById('stage').classList.remove('running'); });

    // 1. the timedemo
    const p0 = await pace(page);
    await page.click('#start');
    const started = Date.now();
    let line = '';
    try { line = await t.waitOut(page, TIMEDEMO_RE, 240000); } catch (e) { line = ''; }
    const p1 = await pace(page);
    t.check(!!line, `the timedemo of q2demo1.dm2 played to its end: "${line}" (${((Date.now() - started) / 1000).toFixed(1)} s)`);
    const demoFrames = +(/^(\d+) frames/.exec(line) || [0, 0])[1];
    const fp = rates(p0, p1);
    t.check(demoFrames > 0 && p1.frames - p0.frames >= demoFrames && p1.posts - p0.posts >= p1.frames - p0.frames,
      `fast=1: the page ran the frames from MessageChannel messages: ${p1.frames - p0.frames} frames, ${p1.posts - p0.posts} MessagePort posts for the ${demoFrames} demo frames`);
    t.check(fp.raf < 5, `fast=1: ... and not from animation frames (${fp.text})`);
    let out = await t.allOut(page);
    t.check(/^Loaded game module: \/q2\/baseq2\/game\.wasm$/m.test(out), 'baseq2/game.wasm was loaded ("Loaded game module: /q2/baseq2/game.wasm")');
    t.check(/Game is baseq2/.test(out), '... and its GetGameAPI and Init ran ("Game is baseq2 ...")');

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

    // 5. normal pacing: animation frames, whatever r_vsync says, also after vid_restart
    {
      const n = await t.open(env, '?test=1&persist=0&audio=dummy&nolock=1&args=' + encodeURIComponent(JSON.stringify(['+set', 'r_vsync', '0', '+map', 'demo1'])), undefined, INIT);
      await t.waitState(n.page, ['ready', 'error'], 120000);
      await n.page.click('#start');
      try { await t.waitOut(n.page, /^Loaded game module: /, 60000); } catch (x) { /* checked below */ }
      await n.page.waitForTimeout(2000);
      const measure = async (what) => {
        const a = await pace(n.page);
        await n.page.waitForTimeout(3000);
        const r = rates(a, await pace(n.page));
        t.check(r.raf >= 20 && r.timeout0 <= 3 && r.frames === 0, `normal pacing, ${what}: the main loop runs from animation frames (${r.text})`);
      };
      await measure('r_vsync 0');
      for (const v of ['1', '0']) {
        await t.command(n.page, 'r_vsync ' + v);
        const from = await t.command(n.page, 'vid_restart');
        let restarted = '';
        if (from >= 0) { try { restarted = await t.waitOut(n.page, /^Successfully loaded ref_gles3/, 30000, from); } catch (x) { restarted = ''; } }
        t.check(!!restarted, `\`r_vsync ${v}; vid_restart\` restarted the renderer`);
        await t.tap(n.page, 'Backquote');       // close the console
        await n.page.waitForTimeout(1500);
        await measure(`r_vsync ${v} after vid_restart`);
      }
      const st = await t.canvasStats(n.page);
      t.check(st.lit > LIT_MIN && st.width > 0, `... and the picture is drawn after the vid_restarts: ${(100 * st.lit).toFixed(1)}% lit, ${st.width}x${st.height}`);
      t.check(n.errors.length === 0, '... and no uncaught page error', n.errors.join(' | '));
      await n.context.close();
    }

    // 6a. no game data (no pak0.pak: only license.txt is given): the page does not start the game, it asks for files
    {
      const e = await t.open(env, '?test=1&persist=0&audio=dummy&nolock=1&files=/license.txt', undefined, INIT);
      await t.waitState(e.page, ['ready', 'needdata', 'error'], 120000);
      const r = await e.page.evaluate(() => ({ state: window.q2State, start: !document.getElementById('start').hidden,
        panel: document.getElementById('datapanel').open, status: document.getElementById('status').textContent }));
      t.check(r.state === 'needdata' && !r.start && r.panel && /pak0\.pak/.test(r.status), `without pak0.pak the page offers no start button and opens its data panel (state ${r.state}, "${r.status.replace(/\n/g, ' / ')}")`);
      await e.context.close();
    }

    // 6. a fatal error (a pak0.pak that is not a pak: license.txt in its place): Sys_Error ends the game and the page shows the error
    {
      const e = await t.open(env, '?test=1&persist=0&audio=dummy&nolock=1&files=/license.txt=baseq2/pak0.pak', undefined, INIT);
      await t.waitState(e.page, ['ready', 'error'], 120000);
      await e.page.click('#start');
      let st;
      try { st = await t.waitState(e.page, ['ended', 'error'], 60000); } catch (x) { st = 'timeout'; }
      const r = await e.page.evaluate(() => ({ exit: window.q2Exit, status: document.getElementById('status').textContent,
        reload: !document.getElementById('reload').hidden }));
      t.check(st === 'error' && r.reload, `a fatal error (no game data) ends the game in the page's error state (state ${st}, reload button ${r.reload})`);
      t.check(r.exit && r.exit.code === 1 && /not a pack file/.test(r.status), `... with the game's error on the page: "${r.status.replace(/\n/g, ' / ')}"`);
      t.check(e.errors.length === 0, '... and no uncaught page error', e.errors.join(' | '));
      await e.context.close();
    }
  } finally { await t.stop(env); }
  return t.summary('smoke');
}
main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
