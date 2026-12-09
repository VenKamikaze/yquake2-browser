#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
//
// Config and saved games survive a reload (PLAN.md, C7 acceptance 3): IDBFS at the game's home folder
// (~/.yq2). Adapted from doomlegacy-browser tests/web/persist.js.
//
//   node tests/web/persist.js
//   PERSIST_SABOTAGE=nosync node tests/web/persist.js   # nothing is ever written to IndexedDB: the checks must FAIL
//
// Run 1 (a browser profile, ?persist on): start `map demo1`, change an archived cvar (sensitivity), save the game into
// slot "slot1", and `disconnect` (the engine writes config.cfg then). The game asks the page to write to IndexedDB after the
// save and after the config write (Sys_SyncPersistent, counted in window.q2SyncRequests); the page does it a moment later
// without the test calling anything. Then the page is reloaded (no quit: a page can be closed at any moment) and, in run 2,
//   - config.cfg and the saved game are in the game's home folder when the game starts,
//   - the game uses them: `sensitivity` prints the changed value, and `load slot1` loads the saved game.
// The control run is the same with persist=0 (no IDBFS): the reload loses both.
'use strict';
const t = require('./lib.js');

const SABOTAGE = process.env.PERSIST_SABOTAGE === 'nosync';
const HOME = '/home/web_user/.yq2/baseq2';

async function session(env, context, persist, args) {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(env.base + '?test=1&audio=dummy&nolock=1&fast=1' + (persist ? '' : '&persist=0') + '&args=' + encodeURIComponent(JSON.stringify(args || [])));
  await t.waitState(page, 'ready');
  if (SABOTAGE) { await page.evaluate(() => { window.q2Test.FS.syncfs = function (populate, cb) { if (cb) cb(null); }; }); }
  await page.click('#start');
  await t.waitState(page, 'running');
  return { page, errors };
}
const readHome = (page, name) => page.evaluate((p) => { const b = window.q2Test.readFile(p); return b ? new TextDecoder().decode(b) : null; }, HOME + '/' + name);
const exists = (page, name) => page.evaluate((p) => window.q2Test.readFile(p) !== null, HOME + '/' + name);

async function run(env, persist) {
  const label = persist ? 'with persistence' : 'control, persist=0';
  const context = await env.browser.newContext({ viewport: { width: 900, height: 700 } });
  // run 1
  const a = await session(env, context, persist, ['+map', 'demo1']);
  await t.waitOut(a.page, /^Spawn|^Map: demo1|ClientBegin|Done loading/i, 60000).catch(() => {});
  await a.page.waitForFunction(() => window.q2Stats && window.q2Stats.frames > 100, null, { timeout: 60000 }).catch(() => {});
  await a.page.waitForTimeout(1500);
  const cmd = (c) => a.page.evaluate((x) => window.q2Test.command(x), c);
  const req0 = await a.page.evaluate(() => window.q2SyncRequests);
  await cmd('sensitivity 7.3');
  await cmd('save slot1');
  await t.waitOut(a.page, /^Saving game\.\.\./, 20000);
  await t.waitOut(a.page, /^Done\./, 20000);
  await a.page.waitForTimeout(500);
  const req1 = await a.page.evaluate(() => window.q2SyncRequests);
  await cmd('disconnect');
  await a.page.waitForFunction((n) => window.q2SyncRequests > n, req1, { timeout: 20000 }).catch(() => {});
  const req2 = await a.page.evaluate(() => window.q2SyncRequests);
  if (persist) { await a.page.waitForTimeout(800); }
  const syncs = await a.page.evaluate(() => window.q2Syncs);
  t.check(req1 > req0, `${label}: the game asked the page to write after the save (${req0} -> ${req1} requests)`);
  t.check(req2 > req1, `${label}: ... and after the config write (disconnect) (${req1} -> ${req2})`);
  t.check(!persist || syncs >= 1, `${label}: the page wrote to IndexedDB by itself (${syncs} writes, no call from the test)`);
  t.check((await exists(a.page, 'save/slot1/server.ssv')) && (await readHome(a.page, 'config.cfg') || '').includes('sensitivity "7.3"'), `${label}: run 1 has the save and the config in its folder`);
  t.check(a.errors.length === 0, `${label}: no page error in run 1`, a.errors.join(' | '));
  await a.page.close();

  // run 2: a new page in the same browser profile; the files are there before the game starts
  const b = await session(env, context, persist, []);
  const cfgText = await readHome(b.page, 'config.cfg');
  const hasSave = await exists(b.page, 'save/slot1/server.ssv');
  if (persist) {
    t.check(!!cfgText && cfgText.includes('sensitivity "7.3"'), 'run 2: config.cfg came back from IndexedDB with the changed cvar');
    t.check(hasSave, 'run 2: the saved game came back');
    await b.page.waitForTimeout(1500);
    const from = await t.outLength(b.page);
    await b.page.evaluate(() => window.q2Test.command('sensitivity'));
    const line = await t.waitOut(b.page, /^"sensitivity" is "/, 10000, from).catch(() => '');
    t.check(/is "7\.3"/.test(line), `run 2: the game uses the saved setting (${line})`);
    const from2 = await t.outLength(b.page);
    await b.page.evaluate(() => window.q2Test.command('load slot1'));
    const ok = await t.waitOut(b.page, /^Map: demo1|Loading game|ClientBegin/i, 30000, from2).then(() => true, () => false);
    t.check(ok, 'run 2: `load slot1` loads the saved game');
    const err = (await t.allOut(b.page)).match(/Couldn't open|No such|Can't find save/);
    t.check(!err, 'run 2: and found its files');
  } else {
    t.check(!cfgText || !cfgText.includes('sensitivity "7.3"'), `${label}: run 2 has not got the changed cvar back (${cfgText ? 'config.cfg without it' : 'no config.cfg'})`);
    t.check(!hasSave, `${label}: ... nor the saved game`);
  }
  t.check(b.errors.length === 0, `${label}: no page error in run 2`, b.errors.join(' | '));
  await context.close();
}

async function main() {
  const env = await t.start();
  try {
    console.log('== persistence');
    await run(env, true);
    if (!SABOTAGE) { console.log('== control (persist=0)'); await run(env, false); }
  } finally { await t.stop(env); }
  return t.summary('persist');
}
main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
