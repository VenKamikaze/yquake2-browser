#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
//
// The page part of tests/web/missing-import.sh (run that): an engine without strtok in its exports loads baseq2's
// game.wasm, which imports strtok. Sys_GetGameAPI must name strtok and refuse the module, the server start must end
// with Quake's own error, and the game must go on running: no JavaScript TypeError, no page error.
//
//   WASM_DIR=build-web-noabi/site node tests/web/missing-import.js
'use strict';
const t = require('./lib.js');

async function main() {
  const env = await t.start();
  try {
    const q = '?test=1&persist=0&audio=dummy&nolock=1&args=' + encodeURIComponent(JSON.stringify(['+map', 'demo1']));
    const o = await t.open(env, q);
    const { page } = o;
    await t.waitState(page, ['ready', 'error'], 120000);
    await page.click('#start');
    let line = '';
    try { line = await t.waitOut(page, /game\.wasm needs \d+ symbols? this engine doesn't export/, 60000); } catch (e) { line = ''; }
    t.check(/: strtok$|: .*\bstrtok\b/.test(line), `Sys_GetGameAPI names the missing symbol: "${line}"`);
    let drop = '';
    try { drop = await t.waitOut(page, /failed to load game DLL/, 20000); } catch (e) { drop = ''; }
    t.check(!!drop, `... the server start ends with the engine's error: "${drop}"`);
    const word = 'still-running-' + Date.now();
    await page.waitForTimeout(1000);
    const from = await t.command(page, 'echo ' + word);
    let echoed = '';
    if (from >= 0) { try { echoed = await t.waitOut(page, new RegExp('^' + word), 20000, from); } catch (e) { echoed = ''; } }
    t.check(!!echoed && (await page.evaluate(() => window.q2State)) === 'running', '... and the game keeps running (a later `echo` is executed)');
    const out = await t.allOut(page);
    t.check(!/TypeError|is not a function|Aborted|RuntimeError/.test(out), 'no TypeError, no "Aborted" in the game\'s output',
      (out.match(/.*(TypeError|is not a function|Aborted|RuntimeError).*/) || [''])[0]);
    t.check(o.errors.length === 0, 'no uncaught page error', o.errors.join(' | '));
    await o.context.close();
  } finally { await t.stop(env); }
  return t.summary('missing-import');
}
main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
