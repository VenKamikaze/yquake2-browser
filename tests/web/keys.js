#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
//
// The page's keys, mouse and screen (PLAN.md, C7 acceptance 4). Adapted from doomlegacy-browser tests/web/fullscreen.js
// and the page's key handling (web/page.js).
//
//   node tests/web/keys.js
//   KEYS_SABOTAGE=nokeys node tests/web/keys.js      # the page's key handler is switched off: the key checks must FAIL
//   KEYS_SABOTAGE=noescape node tests/web/keys.js    # no Escape from a lost pointer lock: the Escape check must FAIL
//
//   keys        while the game runs, Tab, F1, Backspace (keydown) and the apostrophe (keypress) are stopped from doing what
//               the browser does with them (their default is prevented), focus stays on the picture after Tab, F12 and
//               Ctrl+R are left to the browser, and before the game runs the page does not touch Tab
//   escape      the browser takes Escape to leave pointer lock and does not deliver it: the page gives the game the Escape
//               (the lock stub below stands in for the browser, whose real lock stalls headless Chromium), and the game's
//               menu opens; a lock the game let go of itself is not an Escape
//   fullscreen  F11 and the button put the stage in full screen at 4:3, F11 never reaches the game, and F11 again leaves
//   audio       the audio context is created inside the click on the start button and runs
'use strict';
const t = require('./lib.js');

const SAB = process.env.KEYS_SABOTAGE || '';
const INIT = `(() => {
  window.__keys = [];
  window.addEventListener('DOMContentLoaded', () => {
    // bubbling, after the page's own capturing handler on window
    for (const type of ['keydown', 'keypress']) {
      document.addEventListener(type, (e) => window.__keys.push({ type, code: e.code, key: e.key, prevented: e.defaultPrevented, ctrl: e.ctrlKey, running: window.q2State === 'running' }), false);
    }
  });
  window.__audio = [];
  const AC = window.AudioContext;
  if (AC) {
    window.AudioContext = function (...a) {
      const c = new AC(...a);
      window.__audio.push({ active: navigator.userActivation && navigator.userActivation.isActive, state: c.state, ctx: c });
      return c;
    };
    window.AudioContext.prototype = AC.prototype;
  }
  if (${JSON.stringify(SAB)} === 'noescape') {
    // the page's Escape for the game never gets to the game
    const d = EventTarget.prototype.dispatchEvent;
    EventTarget.prototype.dispatchEvent = function (e) { if (e instanceof KeyboardEvent && e.code === 'Escape') return true; return d.call(this, e); };
  }
  if (${JSON.stringify(SAB)} === 'nokeys') {
    window.addEventListener('DOMContentLoaded', () => {
      // the page's handler is the first on window (capturing); stopping the event before it ends the sabotage
      for (const type of ['keydown', 'keyup', 'keypress']) window.addEventListener(type, (e) => { if (window.q2State === 'running' && e.code !== 'Escape') { e.stopImmediatePropagation(); window.__keys.push({ type, code: e.code, key: e.key, prevented: false, running: true }); } }, true);
    });
  }
})();`;

async function stats(page) { return page.evaluate(() => window.q2Stats ? Object.assign({}, window.q2Test.stats) : window.q2Test.stats); }
async function waitStats(page, pred, timeout) {
  const t0 = Date.now();
  for (;;) {
    const s = await page.evaluate(() => window.q2Test.stats);
    if (s && pred(s)) return s;
    if (Date.now() - t0 > timeout) return s;
    await page.waitForTimeout(100);
  }
}

async function main() {
  const env = await t.start();
  try {
    const args = ['+map', 'demo1'];
    // audio is NOT the dummy driver here: the page makes the AudioContext in the click
    const o = await t.open(env, '?test=1&nolock=1&args=' + encodeURIComponent(JSON.stringify(args)), undefined, INIT);
    const { page, errors } = o;
    await t.waitState(page, 'ready');

    // before the game runs the page leaves Tab alone
    await page.evaluate(() => { document.activeElement && document.activeElement.blur(); });
    await page.keyboard.press('Tab');
    const idle = await page.evaluate(() => document.activeElement && document.activeElement !== document.body ? document.activeElement.tagName + '#' + document.activeElement.id : '');
    t.check(idle !== '', `before the game runs, Tab keeps its job: it moves the focus between the page's buttons (to ${idle})`);

    // 1. audio, inside the click
    await page.click('#start');
    await t.waitState(page, 'running');
    await page.waitForTimeout(500);
    const dim = await page.evaluate(() => ({ w: document.getElementById('canvas').width, h: document.getElementById('canvas').height }));
    t.check(dim.w === 640 && dim.h === 480, `the picture is the game's 640x480 video mode (a border or padding on the canvas would shrink it: ${dim.w}x${dim.h})`);
    const au = await page.evaluate(() => window.__audio.map((a) => ({ active: a.active, state: a.ctx.state })));
    t.check(au.length >= 1 && au[0].active === true, `the AudioContext is made inside the click (${au.length} made, user activation active: ${au[0] && au[0].active})`);
    t.check(au.length >= 1 && au.some((a) => a.state === 'running'), `... and it runs (${au.map((a) => a.state).join(',')})`);

    await waitStats(page, (s) => s.keyDest === 'game' && s.frames > 150, 60000);
    await page.waitForTimeout(1000);
    await page.evaluate(() => { document.getElementById('canvas').focus(); window.__keys.length = 0; });

    // 2. Escape from a lost pointer lock reaches the menu
    let s = await waitStats(page, (x) => x.keyDest === 'game', 10000);
    t.check(s && s.keyDest === 'game' && s.menuDepth === 0, `the game is playing, no menu (${s && s.keyDest}, ${s && s.menuDepth})`);
    const lockStub = (on) => page.evaluate((v) => {
      Object.defineProperty(document, 'pointerLockElement', { configurable: true, get: () => (v ? document.getElementById('canvas') : null) });
      document.dispatchEvent(new Event('pointerlockchange'));
    }, on);
    await lockStub(true);
    // the game lets go of the lock itself (exitPointerLock): not an Escape
    const n0 = await page.evaluate(() => window.q2EscapesFromLock);
    await page.evaluate(() => { document.exitPointerLock(); });
    await lockStub(false);
    await page.waitForTimeout(400);
    t.check((await page.evaluate(() => window.q2EscapesFromLock)) === n0, 'a lock the game let go of itself is not taken for Escape');
    s = await stats(page);
    t.check(s.keyDest === 'game', 'and the game is still playing');
    // the browser takes the lock away (Escape pressed)
    await lockStub(true);
    await page.evaluate(() => { window.__escapeSeen = 0; window.addEventListener('keydown', (e) => { if (e.code === 'Escape') window.__escapeSeen++; }); });
    await page.waitForTimeout(500);
    await lockStub(false);
    s = await waitStats(page, (x) => x.keyDest === 'menu' && x.menuDepth >= 1, 5000);
    t.check(s && s.keyDest === 'menu' && s.menuDepth >= 1, `Escape under pointer lock reaches the game: its menu opens (${s && s.keyDest}, depth ${s && s.menuDepth})`);
    t.check((await page.evaluate(() => window.q2EscapesFromLock)) === n0 + 1, 'the page gave the game exactly one Escape');
    await page.waitForTimeout(400);
    await t.tap(page, 'Escape');                                // Escape closes the menu again
    s = await waitStats(page, (x) => x.keyDest === 'game', 5000);
    t.check(s && s.keyDest === 'game', 'a real Escape closes it again');

    // typing in a page field while the game runs: the page's key handling leaves it alone (a keypress default stopped there
    // would eat the letters), and Tab moves the focus out of it
    await page.evaluate(() => {
      const i = document.createElement('input'); i.id = 'probefield'; i.type = 'text';
      document.body.appendChild(i); i.focus();
    });
    await page.keyboard.type('Ana it\'s');
    const typed = await page.evaluate(() => document.getElementById('probefield').value);
    t.check(typed === "Ana it's", `typing into a page field while the game runs works (${typed})`);
    await page.keyboard.press('Tab');
    t.check(await page.evaluate(() => document.activeElement.id !== 'probefield'), 'and Tab leaves the field (keyboard users reach the page buttons this way)');
    await page.evaluate(() => { document.getElementById('probefield').remove(); document.getElementById('canvas').focus(); window.__keys.length = 0; });

    // 3. keys (F1 opens the game's help screen and Tab its inventory; they come last, before the full screen part)
    for (const k of ['Tab', 'F1', 'Backspace', 'ArrowLeft']) { await page.keyboard.down(k); await page.waitForTimeout(80); await page.keyboard.up(k); }
    await page.keyboard.press('Quote');                       // the apostrophe: a keypress as well
    await page.keyboard.press('Control+KeyR').catch(() => {});
    await page.keyboard.press('F12').catch(() => {});
    const keys = await page.evaluate(() => window.__keys.slice());
    const down = (code) => keys.filter((k) => k.type === 'keydown' && k.code === code);
    for (const code of ['Tab', 'F1', 'Backspace', 'ArrowLeft']) {
      const e = down(code);
      t.check(e.length >= 1 && e.every((k) => k.prevented), `${code}: the browser's own action is stopped (keydown default prevented: ${e.map((k) => k.prevented)})`);
    }
    const ap = keys.filter((k) => k.type === 'keypress' && k.key === "'");
    t.check(ap.length >= 1 && ap.every((k) => k.prevented), `the apostrophe is stopped at keypress, where quick find starts (${ap.map((k) => k.prevented)})`);
    const f12 = down('F12'), cr = keys.filter((k) => k.type === 'keydown' && k.code === 'KeyR' && k.ctrl);
    t.check(f12.every((k) => !k.prevented) && cr.every((k) => !k.prevented), `F12 and Ctrl+R are left to the browser (F12 ${f12.length}, Ctrl+R ${cr.length} seen, none prevented)`);
    t.check(await page.evaluate(() => document.activeElement && document.activeElement.id === 'canvas'), 'after Tab the focus is still on the picture');
    t.check(page.url().includes('test=1'), 'and the page did not navigate (Backspace)');

    // the console key and typing still work through the page's key handler: `echo` typed into the console
    const from = await t.outLength(page);
    await t.openConsole(page);
    await t.typeCommand(page, 'echo it\'s typed');
    const echoed = await t.waitOut(page, /^it's typed\s*$/, 5000, from).catch(() => '');
    t.check(/^it's typed/.test(echoed), `typing in the game's console (the apostrophe and a space included) still works (${echoed})`);
    await t.tap(page, 'Backquote');
    await page.waitForTimeout(500);

    // 4. full screen
    const state = () => page.evaluate(() => {
      const r = document.getElementById('canvas').getBoundingClientRect();
      return { fs: document.fullscreenElement ? document.fullscreenElement.id : null, w: r.width, h: r.height, winW: innerWidth, winH: innerHeight,
        btn: !document.getElementById('fullscreen').hidden, f11: window.__keys.filter((k) => k.code === 'F11').length, st: window.q2State };
    });
    await page.evaluate(() => { window.__keys.length = 0; });
    const s0 = await state();
    t.check(s0.btn && s0.fs === null, 'while the game runs the page offers a "Full screen" button');
    await page.keyboard.press('F11');
    await page.waitForTimeout(1200);
    const s1 = await state();
    t.check(s1.fs === 'stage', `F11 puts the game alone on the screen (${s1.fs})`);
    t.check(Math.abs(s1.w / s1.h - 4 / 3) < 0.02 && (s1.w >= s1.winW - 2 || s1.h >= s1.winH - 2), `... the picture is 4:3 and fills the screen in one direction (${s1.w} x ${s1.h} of ${s1.winW} x ${s1.winH})`);
    t.check(s1.f11 === 0 && s1.st === 'running', `... F11 does not reach the game (${s1.f11} events) and the game runs`);
    await page.keyboard.press('F11');
    await page.waitForTimeout(1200);
    const s2 = await state();
    t.check(s2.fs === null && (s2.w < s1.w || s2.h < s1.h), `F11 again leaves full screen (${s2.fs}, ${s2.w} x ${s2.h})`);
    await page.click('#fullscreen');
    await page.waitForTimeout(1200);
    t.check((await state()).fs === 'stage', 'the button does the same');
    await page.evaluate(() => document.exitFullscreen());
    await page.waitForTimeout(800);
    const s4 = await state();
    t.check(s4.fs === null && s4.st === 'running', 'leaving full screen the browser\'s way leaves the game running');
    t.check(errors.length === 0, 'no uncaught page error', errors.join(' | '));
    await o.context.close();
  } finally { await t.stop(env); }
  return t.summary('keys');
}
main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
