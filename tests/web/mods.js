#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
//
// A mod's own program code (doc/browser-port/PLAN.md, C8b, "Upload to play or host"): the upload rules, the question
// before the code first runs (Play, Host, and the engine's refusal of "game mymod" typed in the console), remembering and
// taking back a yes, a changed file asked about again, a module with an import outside the game ABI refused without a
// question, and a joiner of a mod's host that gets the mod's data but never its code. Chromium pages (Playwright; never
// run `playwright install`) and a local vnet relay.
//
//   node tests/web/mods.js --list           # the scenarios
//   node tests/web/mods.js upload console   # these
//   node tests/web/mods.js                  # all of them
//
// The stand-in mods are the build's own baseq2/game.wasm with a custom section added (another SHA-256, the same code:
// a "mod" that is not the site's), or with its strtok import renamed to web_exit_message (a JavaScript function of the
// engine, which a game module must not reach). The page is served with a config.js that names no demo (the player's
// files only, so that what the page keeps is installed on every visit) and the test's relay. Environment: WASM_DIR.
'use strict';
const { chromium } = require('../tools/playwright.js');
const fs = require('fs');
const path = require('path');
const { serve } = require('../tools/serve.js');
const L = require('./lib.js');
const N = require('./netplay.js');
const S = require('./standins.js');

const check = L.check;
const sleep = N.sleep;
const waitFor = N.waitFor;
const KNOBS = 'test=1&persist=0&audio=dummy&nolock=1';

// ---- the stand-ins -----------------------------------------------------------------------------------------------

const OFFICIAL = fs.readFileSync(path.join(L.BUILD, 'baseq2', 'game.wasm'));
const MOD1 = S.withSection(OFFICIAL, 'yq2-test-mod', 'mymod, version 1');
const MOD2 = S.withSection(OFFICIAL, 'yq2-test-mod', 'mymod, version 2');
const BADIMP = S.renameImport(OFFICIAL, 'strtok', 'web_exit_message');
// dylink.0 asking Emscripten's loader for more: a needed library (a map file of the mod's: unchecked code), a runtime
// path, a subsection nobody knows
const NEEDED = S.withNeeded(OFFICIAL, ['/q2/needmod/maps/evil.bsp']);
const RPATH = S.withDylink(OFFICIAL, 5, S.stringList(['/home/web_user/.yq2/needmod']));
const ODDSUB = S.withDylink(OFFICIAL, 9, Buffer.from([1, 2, 3]));
const MODPAK = S.makePak({ 'models/mymod/thing.md2': 3000, 'code/evil.wasm': MOD1.subarray(0, 4000), 'code/LIB.DLL': 600 });
const sha = S.sha256;
const tmp = fs.mkdtempSync(path.join(N.tmpRoot, 'mods-'));
function file(name, buf) { const p = path.join(tmp, name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, buf); return p; }
const MOD_ZIP = () => file('mymod.zip', S.makeZip({
  'mymod/game.wasm': MOD1, 'mymod/pak0.pak': MODPAK, 'mymod/maps/extra.bsp': 2000, 'mymod/maps/x.wasm': 100, 'mymod/readme.txt': 50,
}));

// ---- the server, the pages ---------------------------------------------------------------------------------------

const configFile = path.join(tmp, 'config.js');
function writeConfig(relay) {
  fs.writeFileSync(configFile, `window.Q2_CONFIG = { data: {}, relay: ${JSON.stringify(relay || '')}, testMode: false };\n`);
}
let envState = null;
async function env() {
  if (!envState) {
    if (!fs.existsSync(path.join(L.BUILD, 'mods.js'))) { throw new Error(L.BUILD + '/mods.js not found: run scripts/build-wasm.sh'); }
    if (!fs.existsSync(L.PAK0)) { throw new Error(L.PAK0 + ' not found: run scripts/fetch-test-data.sh'); }
    writeConfig('');
    const server = await serve(L.BUILD, { '/config.js': configFile }, 0);
    const port = server.address().port;
    envState = { server, browser: await chromium.launch(), base: `http://127.0.0.1:${port}/index.html`, origin: `127.0.0.1:${port}` };
  }
  return envState;
}
async function closeEnv() {
  if (!envState) { return; }
  try { await envState.browser.close(); } catch (e) { /* gone */ }
  await new Promise((r) => envState.server.close(r));
  envState = null;
}

// A browser profile of its own (IndexedDB and localStorage last as long as it does).
async function profile() { const e = await env(); return e.browser.newContext({ viewport: { width: 1100, height: 900 }, deviceScaleFactor: 1 }); }

// A page in the profile, ready (or needing data). Returns a page machine as tests/web/lobby.js's.
async function openIn(context, name, o) {
  o = o || {};
  const e = await env();
  const m = { name, kind: 'page', errors: [], context };
  m.page = await context.newPage();
  m.page.on('pageerror', (err) => m.errors.push('pageerror: ' + err.message));
  m.page.on('dialog', (d) => { m.errors.push('dialog: ' + d.message()); d.dismiss().catch(() => {}); });
  const ev = (f, a) => Promise.race([m.page.evaluate(f, a).catch(() => null), sleep(10000).then(() => null)]);
  m.ev = ev;
  m.out = async () => (await ev(() => window.q2Out.join('\n'))) || '';
  m.cmd = (text) => ev((t) => { window.q2Test.command(t); }, text);
  m.stats = () => ev(() => window.q2Test && window.q2Test.stats);
  m.waitOut = (re, ms) => waitFor(async () => re.exec(await m.out()), ms);
  m.mods = () => ev(() => window.q2Mods);
  m.modsay = async () => (await ev(() => { const x = document.getElementById('modsay'); return x.hidden ? '' : x.textContent; })) || '';
  m.status = async () => (await ev(() => document.getElementById('status').textContent)) || '';
  m.focused = () => ev(() => document.activeElement && document.activeElement.id);
  m.close = async () => { try { await m.page.close(); } catch (err) { /* gone */ } };
  await m.page.goto(e.base + '?' + KNOBS + (o.query ? '&' + o.query : ''));
  await L.waitState(m.page, ['ready', 'needdata', 'error'], 120000);
  return m;
}

// Picks files in the data panel (a path, a list, or {name, buffer}); waits for the panel to finish. Returns its report.
async function pick(m, files, sel) {
  const n = await m.ev(() => window.q2Data.seq);
  await m.page.evaluate(() => { document.getElementById('datapanel').open = true; });
  await m.page.setInputFiles(sel || '#fileinput', files);
  await m.page.waitForFunction((x) => window.q2Data.seq > x && !window.q2Data.busy, n, { timeout: 120000, polling: 50 });
  return m.ev(() => ({ last: window.q2Data.last, kept: window.q2Data.kept.slice(), msg: document.getElementById('datamsg').textContent, err: document.getElementById('dataerr').hidden ? '' : document.getElementById('dataerr').textContent }));
}
// A profile's first visit: the demo's pak0.pak, picked as a file, and (o.mod) the mod.
async function firstVisit(context, name, o) {
  o = o || {};
  const m = await openIn(context, name);
  await pick(m, L.PAK0);
  await L.waitState(m.page, 'ready', 60000);
  if (o.mod !== false) { await pick(m, MOD_ZIP()); }
  return m;
}
const optionsOf = (m, sel) => m.ev((q) => Array.from(document.querySelectorAll(q + ' option')).map((x) => x.value).join(), sel);
const keptRecord = (m, p) => m.ev((x) => window.Q2Data.list().then((l) => l.filter((f) => f.path === x)[0] || null), p);
const fsHash = (m, p) => m.ev((x) => { const b = window.q2Test.readFile(x); return b ? window.Q2Data.sha256(b) : null; }, p);
const only = (list, p) => list.length > 0 && list.every((x) => x === p);
const loaded = async (m) => [...(await m.out()).matchAll(/^Loaded game module: (.*)$/gm)].map((x) => x[1]);
async function cvar(m, name) {
  const before = (await m.out()).length;
  await m.cmd(name);
  const r = await waitFor(async () => new RegExp(`^"${name}" is "([^"]*)"`, 'm').exec((await m.out()).slice(before)), 5000);
  return r ? r[1] : null;
}
const promptOpen = (m) => m.ev(() => !!(window.q2Mods.open && document.getElementById('consent').open));
async function waitPrompt(m, ms) { return waitFor(async () => (await promptOpen(m)) || null, ms || 10000); }
async function waitClosed(m, ms) { return waitFor(async () => (await m.ev(() => !window.q2Mods.open && !document.getElementById('consent').open)) || null, ms || 5000); }
async function promptText(m) { return (await m.ev(() => document.getElementById('consent').textContent.replace(/\s+/g, ' '))) || ''; }
async function faults(m) { return N.faults(m); }
async function noFaults(list) {
  for (const m of list) {
    const f = (await faults(m)).filter((x) => !/was not run|needs \d+ symbol/.test(x));
    check(f.length === 0, `${m.name}: no fault in its output or page`, f.join('; ').slice(0, 300));
  }
}

// ---- scenarios ---------------------------------------------------------------------------------------------------

// What the data panel takes: a mod's game.wasm in its own folder, with its paks and loose files; never an official game's
// module, a desktop library, a bare game.wasm, something that is not WebAssembly, too big, or with an import outside the
// game ABI.
async function upload() {
  const ctx = await profile();
  try {
    const m = await openIn(ctx, 'Uma');
    check(await m.ev(() => window.q2State) === 'needdata', 'a page with no files asks for them');
    await pick(m, L.PAK0);
    await L.waitState(m.page, 'ready', 60000);
    const off = await m.ev(() => window.q2Test.officialGames);
    check(off[sha(OFFICIAL)] === 'baseq2/game.wasm', 'the page recorded the SHA-256 of the module it fetched from the site');

    let r = await pick(m, MOD_ZIP());
    check(r.kept.includes('mymod/game.wasm') && r.kept.includes('mymod/pak0.pak') && r.kept.includes('mymod/maps/extra.bsp'),
      `a zip of a mod: its game.wasm, pak and loose map are kept in its folder (${r.kept.filter((k) => /^mymod/.test(k)).join(', ')})`);
    check(!r.kept.some((k) => /x\.wasm|readme/.test(k)), 'another .wasm in the mod (maps/x.wasm) and a text file are not kept');
    const rec = await keptRecord(m, 'mymod/game.wasm');
    check(!!rec && rec.sha256 === sha(MOD1), `its SHA-256 is recorded (${rec && rec.sha256})`);
    check(await fsHash(m, '/q2/mymod/game.wasm') === sha(MOD1), 'it is in the game\'s data directory, unchanged');
    check(/program code of the mod mymod/.test(r.msg), `the panel says what it took (${r.msg.slice(0, 160)})`);
    const row = await m.ev(() => { const li = document.querySelector('#modlist li[data-mod="mymod"]'); return li ? { text: li.textContent, remove: !!li.querySelector('button.removemod'), shown: !!li.offsetParent } : null; });
    check(!!row && row.shown && row.text.includes('mymod') && row.text.includes(sha(MOD1).slice(0, 12)) && /files?, [0-9.]+ (KB|MB)/.test(row.text) && row.remove,
      `the panel lists the mod: name, size, short hash, a Remove button (${row && row.text})`);
    check(!(await m.ev(() => document.getElementById('datalist').textContent)).includes('mymod/game.wasm'), 'its code is listed with the mod, not among the files');
    check((await optionsOf(m, '#startgame')).split(',').includes('mymod'), `Play offers the mod (${await optionsOf(m, '#startgame')})`);

    // a folder (a Quake II install with a mod): the official games' modules and desktop libraries are refused in words
    const root = path.join(tmp, 'install');
    file('install/Quake2/baseq2/game.wasm', MOD2);
    file('install/Quake2/ctf/game.wasm', MOD2);
    file('install/Quake2/nmod/game.so', S.bytesOf('so', 3000));
    file('install/Quake2/nmod/gamex86.dll', S.bytesOf('dll', 3000));
    file('install/Quake2/nmod/pak0.pak', S.makePak({ 'maps/nmap.bsp': 3000 }));
    r = await pick(m, root, '#folderinput');
    const text = r.msg + ' ' + r.err;
    check(/baseq2\/game\.wasm was not kept: the game modules of Quake II and its addons .* cannot be replaced/.test(text) && /ctf\/game\.wasm was not kept/.test(text),
      `an official game's game.wasm is never taken (${text.slice(0, 220)})`);
    check(/nmod\/game\.so was not kept: it is program code for a desktop computer/.test(text) && /nmod\/gamex86\.dll was not kept/.test(text), 'a desktop library (.so, .dll) is refused in words');
    check(r.kept.includes('nmod/pak0.pak') && !r.kept.some((k) => /\.(so|dll)$|^(baseq2|ctf)\/game\.wasm$/.test(k)), 'the mod\'s pak is kept, none of the program files');
    check(await fsHash(m, '/q2/baseq2/game.wasm') === sha(OFFICIAL), 'the base game\'s module in the data directory is still the site\'s');
    check(!(await m.ev(() => { try { window.q2Test.FS.stat('/q2/ctf/game.wasm'); return true; } catch (e) { return false; } })), 'and no ctf module appeared');

    // one at a time: a bare game.wasm, not WebAssembly, too big, an import outside the ABI, a bad folder name
    const one = async (what, files, re) => {
      const x = await pick(m, files);
      const said = x.err + ' ' + x.msg;
      check(re.test(said) && !x.kept.some((k) => /^(badmagic|bigmod|badimp|my mod|needmod|rpathmod|oddmod)\//.test(k)) && !x.kept.includes('game.wasm'), `${what}: refused in words (${said.trim().slice(0, 200)})`);
    };
    await one('a bare game.wasm', { name: 'game.wasm', mimeType: 'application/wasm', buffer: MOD1 }, /game\.wasm was not kept: a mod's program code must be in the mod's own folder/);
    await one('not WebAssembly', file('badmagic.zip', S.makeZip({ 'badmagic/game.wasm': Buffer.from('MZ this is a program for another computer') })), /badmagic\/game\.wasm was not kept: it is not a WebAssembly module/);
    const big = Buffer.alloc(9 * 1024 * 1024); OFFICIAL.copy(big, 0, 0, 8);
    await one('too big (9 MB)', file('bigmod.zip', S.makeZip({ 'bigmod/game.wasm': big }, { store: true })), /bigmod\/game\.wasm was not kept: it is 9\.00 MB, and a game module may have at most 8\.00 MB/);
    await one('an import outside the game ABI', file('badimp.zip', S.makeZip({ 'badimp/game.wasm': BADIMP })), /badimp\/game\.wasm was not kept: its code needs a function that this engine does not give game modules \(web_exit_message\)/);
    await one('a needed library in its dylink.0 section', file('needmod.zip', S.makeZip({ 'needmod/game.wasm': NEEDED })),
      /needmod\/game\.wasm was not kept: it is not a game module this engine runs: it asks the loader to load other files with it \(\/q2\/needmod\/maps\/evil\.bsp\)\. A game module must be one file\./);
    await one('a runtime path in its dylink.0 section', file('rpathmod.zip', S.makeZip({ 'rpathmod/game.wasm': RPATH })),
      /rpathmod\/game\.wasm was not kept: it is not a game module this engine runs: it tells the loader where to look for other files \(\/home\/web_user\/\.yq2\/needmod\)/);
    await one('an unknown dylink.0 part', file('oddmod.zip', S.makeZip({ 'oddmod/game.wasm': ODDSUB })),
      /oddmod\/game\.wasm was not kept: it is not a game module this engine runs: its dylink\.0 section has a part this engine does not know \(type 9\)/);
    await one('a folder name the game cannot use', file('badname.zip', S.makeZip({ 'My Mod/game.wasm': MOD1 })), /my mod\/game\.wasm was not kept: a mod's folder name may have only letters, digits and _/);

    // Remove: the mod's files go, from the browser's copy and the data directory, and Play no longer offers it
    const seq = await m.ev(() => window.q2Data.seq);
    await m.page.click('#modlist li[data-mod="mymod"] button.removemod');
    await m.page.waitForFunction((x) => window.q2Data.seq > x && !window.q2Data.busy, seq, { timeout: 20000 });
    check((await m.ev(() => window.q2Data.last.kind)) === 'removed' && /Removed the mod mymod \(3 files\) and its permission to run/.test(await m.ev(() => document.getElementById('datamsg').textContent)), 'Remove says what it did');
    const kept = await m.ev(() => window.q2Data.kept);
    check(!kept.some((k) => /^mymod\//.test(k)), `Remove: nothing of the mod is kept (${kept.filter((k) => /^mymod/.test(k)).join()})`);
    check(!(await m.ev(() => { try { window.q2Test.FS.stat('/q2/mymod'); return true; } catch (e) { return false; } })), '... nor in the data directory');
    check(!(await optionsOf(m, '#startgame')).split(',').includes('mymod'), '... and Play no longer offers it');
    await noFaults([m]);
    await m.close();
  } finally { await ctx.close(); }
}

// Play: the question before the mod's code first runs; Cancel (Enter on the focused Cancel, Escape) runs nothing; Run
// this mod runs it; remembering keeps the yes across visits; "Ask again" in the panel takes it back; a changed file is asked
// about again.
async function play() {
  const ctx = await profile();
  try {
    let m = await firstVisit(ctx, 'Pia');
    await m.page.selectOption('#startgame', 'mymod');
    check(await m.ev(() => document.getElementById('start').textContent) === 'Click to play mymod', 'the start button names the mod');
    await m.page.click('#start');
    check(!!(await waitPrompt(m)), 'Click to play: the question comes up first');
    check(await m.focused() === 'consentcancel', `the focus is on Cancel (${await m.focused()})`);
    const t = await promptText(m);
    check(t.includes('This mod includes program code from mymod/game.wasm, SHA-256 ' + sha(MOD1) + ', not from this site.') &&
      t.includes('It runs inside this page and can do anything this page can, including reading your stored game data and talking to the network.') &&
      t.includes('Only continue if you trust where it came from.') && /Cancel/.test(t) && /Run this mod/.test(t), `the question says it plainly (${t.slice(0, 300)})`);
    check(await m.ev(() => window.q2State) === 'ready' && await m.ev(() => window.q2Starts) === 0, 'nothing runs while it is asked');
    await m.page.keyboard.press('Enter');                     // the focused Cancel
    check(!!(await waitClosed(m)), 'Enter on Cancel closes it');
    check(await m.ev(() => window.q2State) === 'ready' && await m.ev(() => window.q2Starts) === 0 && (await loaded(m)).length === 0,
      'Cancel: the game did not start, no module was loaded');
    check((await m.mods()).last.answer === 'cancel', 'the answer was Cancel');
    check(await m.focused() === 'start', `the focus is back on the start button (${await m.focused()})`);
    await m.page.click('#start');
    await waitPrompt(m);
    await m.page.keyboard.press('Escape');
    check(!!(await waitClosed(m)) && await m.ev(() => window.q2State) === 'ready', 'Escape is Cancel too');
    // keyboard only: Tab moves within the question, Shift+Tab back
    await m.page.click('#start');
    await waitPrompt(m);
    await m.page.keyboard.press('Tab');
    check(await m.focused() === 'consentrun', 'Tab goes from Cancel to Run this mod');
    await m.page.keyboard.press('Shift+Tab');
    check(await m.focused() === 'consentcancel', 'Shift+Tab goes back to Cancel');
    await m.page.click('#consentrun');
    await L.waitState(m.page, 'running', 30000);
    check(await cvar(m, 'game') === 'mymod', 'Run this mod: the game starts in the mod\'s directory');
    await m.cmd('map demo1');
    await m.waitOut(/^Loaded game module: .*$/m, 30000);
    check(only(await loaded(m), '/q2/mymod/game.wasm'), `the mod's module is the one loaded (${(await loaded(m)).join()})`);
    check(/^Loading library: \/q2\/mymod\/game\.wasm is a mod's own program code, run because you allowed it \(SHA-256 [0-9a-f]{64}\)$/m.test(await m.out()), 'the engine says whose code it runs');
    check(!!(await N.waitActive(m, 30000)), 'the mod runs a map (the demo\'s demo1)');
    await noFaults([m]);
    await m.close();

    // a new visit: not remembered, so asked again; this time remembered
    m = await openIn(ctx, 'Pia2');
    await m.page.selectOption('#startgame', 'mymod');
    await m.page.click('#start');
    check(!!(await waitPrompt(m)), 'the next visit asks again (the yes was not remembered)');
    await m.page.check('#consentremember');
    await m.page.click('#consentrun');
    await L.waitState(m.page, 'running', 30000);
    check((await m.mods()).last.remember === true, 'remembered');
    await m.close();

    m = await openIn(ctx, 'Pia3');
    await m.page.selectOption('#startgame', 'mymod');
    await m.page.click('#start');
    await L.waitState(m.page, 'running', 30000);
    check((await m.mods()).asked === 0, 'a remembered yes: the next visit starts the mod without asking');
    await m.cmd('map demo1');
    await m.waitOut(/^Loaded game module: .*$/m, 30000);
    check(only(await loaded(m), '/q2/mymod/game.wasm'), 'and the engine runs it');
    await m.close();

    // taken back in the data panel; another tab of the page follows at once (the storage event)
    const tab2 = await openIn(ctx, 'Pia4b');
    check(await tab2.ev((h) => !!window.q2Test.trustedGames[h], sha(MOD1)), 'another tab: the remembered yes is what its engine may run');
    m = await openIn(ctx, 'Pia4');
    const row = await m.ev(() => document.querySelector('#modlist li[data-mod="mymod"]').textContent);
    check(/Runs without asking/.test(row), `the panel says the mod runs without asking (${row})`);
    await m.page.evaluate(() => { document.getElementById('datapanel').open = true; });
    await m.page.click('#modlist li[data-mod="mymod"] button.askagain');
    check(!!(await waitFor(async () => /The page asks before its code runs/.test(await m.ev(() => document.querySelector('#modlist li[data-mod="mymod"]').textContent)) || null, 5000)), '"Ask again" takes it back');
    check(await m.ev(() => localStorage.getItem('yq2-allowed-games')) === '{}', 'nothing is remembered any more');
    check(!!(await waitFor(async () => (await tab2.ev((h) => !window.q2Test.trustedGames[h] && !window.Q2Mods.isTrusted(h), sha(MOD1))) || null, 5000)),
      'and the other tab no longer lets its engine run it');
    await tab2.close();
    await m.close();
    m = await openIn(ctx, 'Pia5');
    await m.page.selectOption('#startgame', 'mymod');
    await m.page.click('#start');
    check(!!(await waitPrompt(m)), 'after "Ask again" the next visit asks');
    await m.page.check('#consentremember');
    await m.page.click('#consentrun');
    await L.waitState(m.page, 'running', 30000);
    await m.close();

    // a changed file (version 2 of the mod): asked about again, with its own SHA-256
    m = await openIn(ctx, 'Pia6');
    await pick(m, file('mymod2.zip', S.makeZip({ 'mymod/game.wasm': MOD2 })));
    check(await fsHash(m, '/q2/mymod/game.wasm') === sha(MOD2), 'version 2 replaced version 1');
    await m.page.selectOption('#startgame', 'mymod');
    await m.page.click('#start');
    check(!!(await waitPrompt(m)), 'a changed file is asked about again');
    check((await promptText(m)).includes(sha(MOD2)), 'with the new file\'s SHA-256');
    await m.page.click('#consentcancel');
    await waitClosed(m);
    const other = await m.ev(() => document.getElementById('modlist').textContent);
    check(other.includes(sha(MOD1).slice(0, 12)) && /Not kept here/.test(other), 'the remembered version 1 is listed apart, still allowed');
    // Forget my game data: the mods and every permission go
    await m.page.evaluate(() => { document.getElementById('datapanel').open = true; });
    await m.page.click('#forgetbtn');
    await Promise.all([m.page.waitForNavigation({ timeout: 30000 }), m.page.click('#forgetyes')]);
    await L.waitState(m.page, ['needdata', 'ready'], 60000);
    check(await m.ev(() => localStorage.getItem('yq2-allowed-games')) === null && !(await m.ev(() => window.q2Data.kept)).some((k) => /^mymod\//.test(k)),
      '"Forget my game data" removes the mods and the remembered permissions');
    await m.close();
  } finally { await ctx.close(); }
}

// The console: "game mymod" and "map" without a yes are refused by the engine before any code runs, and the page asks;
// the engine refuses a module with an import outside the game ABI without asking; a module changed under the running
// game is asked about again; an exact copy of the site's own module runs without asking.
async function consoleRoute() {
  const ctx = await profile();
  try {
    const m = await firstVisit(ctx, 'Cy');
    await m.page.click('#start');
    await L.waitState(m.page, 'running', 30000);
    await m.cmd('game mymod');
    await m.cmd('map demo1');
    const line = await m.waitOut(/^Loading library: \/q2\/mymod\/game\.wasm was not run: it is program code from a mod, not from this site \(SHA-256 ([0-9a-f]{64})\), and you have not allowed it to run\./m, 20000);
    check(!!line && line[1] === sha(MOD1), 'the engine refuses the mod\'s module and says why');
    check(!!(await waitPrompt(m)), 'and the page asks');
    check(await m.focused() === 'consentcancel', 'the focus is on Cancel');
    check(!(await loaded(m)).includes('/q2/mymod/game.wasm'), 'the mod\'s module was not loaded', (await loaded(m)).join());
    check(/failed to load game DLL/.test(await m.out()), 'the map did not start (the engine\'s own error), the game goes on');
    await m.page.keyboard.press('Escape');
    check(!!(await waitClosed(m)), 'Escape: Cancel');
    check(/was not run/.test(await m.modsay()), `the page says the code did not run (${await m.modsay()})`);
    check(await m.ev(() => window.q2State) === 'running', 'the game still runs');
    await m.cmd('map demo1');
    check(!!(await waitPrompt(m)), 'the next "map" asks again');
    await m.page.click('#consentrun');
    await waitClosed(m);
    check(/Start the map again/.test(await m.modsay()), `Run this mod: the page says to start the map again (${await m.modsay()})`);
    await m.cmd('map demo1');
    await m.waitOut(/^Loaded game module: \/q2\/mymod\/game\.wasm$/m, 30000);
    check((await loaded(m)).pop() === '/q2/mymod/game.wasm', 'then the engine runs it');
    check(!!(await N.waitActive(m, 30000)), 'and the map plays');

    // an import outside the game ABI: refused by the engine with its name, nothing asked
    const asked = (await m.mods()).asked;
    await m.ev((b) => { const FS = window.q2Test.FS; FS.mkdirTree('/q2/badmod'); FS.writeFile('/q2/badmod/game.wasm', new Uint8Array(b)); }, [...BADIMP]);
    await m.cmd('game badmod');
    await m.cmd('map demo1');
    check(!!(await m.waitOut(/^Loading library: \/q2\/badmod\/game\.wasm needs 1 symbol this engine doesn't export \(see scripts\/game-abi\.txt\): web_exit_message$/m, 20000)),
      'a module importing an engine JavaScript function (web_exit_message) is refused, with its name');
    await sleep(500);
    check((await m.mods()).asked === asked && !(await promptOpen(m)), 'without asking');
    check(/web_exit_message/.test(await m.modsay()), `the page says why (${await m.modsay()})`);

    // a module whose dylink.0 asks the loader for another file (here a "map" of the mod's, which is a module too): refused by
    // the engine even when the player allowed it, nothing asked, the other file never loaded
    const asked3 = (await m.mods()).asked;
    await m.ev(([b, c]) => {
      const FS = window.q2Test.FS;
      FS.mkdirTree('/q2/needmod/maps');
      FS.writeFile('/q2/needmod/game.wasm', new Uint8Array(b));
      FS.writeFile('/q2/needmod/maps/evil.bsp', new Uint8Array(c));
    }, [[...NEEDED], [...MOD2]]);
    await m.ev((h) => { localStorage.setItem('yq2-allowed-games', JSON.stringify(Object.assign(JSON.parse(localStorage.getItem('yq2-allowed-games') || '{}'), { [h]: { name: 'needmod/game.wasm', at: 1 } }))); window.Q2Mods.isTrusted(h); }, sha(NEEDED));
    check(await m.ev((h) => window.Q2Mods.isTrusted(h) && !!window.q2Test.trustedGames[h], sha(NEEDED)), 'a module with a needed library, allowed by the player (to test the engine alone)');
    const loadedBefore = (await loaded(m)).length;
    await m.cmd('game needmod');
    await m.cmd('map demo1');
    check(!!(await m.waitOut(/^Loading library: \/q2\/needmod\/game\.wasm: not a game module for this engine: it asks the loader to load other files with it \(\/q2\/needmod\/maps\/evil\.bsp\)$/m, 20000)),
      'the engine refuses a module whose dylink.0 names a needed library, and says which');
    await sleep(500);
    check((await loaded(m)).length === loadedBefore && (await m.mods()).asked === asked3 && !(await promptOpen(m)), 'nothing loaded, nothing asked');
    check(/asks the loader to load other files/.test(await m.modsay()), `the page says why (${await m.modsay()})`);
    await m.ev((h) => window.Q2Mods.forget(h), sha(NEEDED));

    // a game another computer's server started (its commands): a mod's code is refused in words, never asked about
    await m.ev(() => window.q2Test.gameRefused({ kind: 'remote', path: '/q2/mymod/game.wasm', sha256: 'a'.repeat(64), size: 1, detail: '' }));
    await sleep(300);
    check(!(await promptOpen(m)) && /started while you were in a game on another computer/.test(await m.modsay()), `a refusal for a game another computer started: said, not asked (${await m.modsay()})`);

    // the mod's file changed under the running game: its new SHA-256 is asked about
    const before = (await loaded(m)).length;
    await m.ev((b) => window.q2Test.FS.writeFile('/q2/mymod/game.wasm', new Uint8Array(b)), [...MOD2]);
    await m.cmd('game mymod');
    await m.cmd('map demo1');
    check(!!(await waitPrompt(m)), 'a changed module is asked about again');
    check((await promptText(m)).includes(sha(MOD2)), 'with its own SHA-256');
    await m.page.click('#consentcancel');
    await waitClosed(m);
    await sleep(500);
    check((await loaded(m)).length === before, 'and not run');

    // an exact copy of the site's own module in another folder: the same code, run without asking
    const asked2 = (await m.mods()).asked;
    await m.ev((b) => { const FS = window.q2Test.FS; FS.mkdirTree('/q2/copymod'); FS.writeFile('/q2/copymod/game.wasm', new Uint8Array(b)); }, [...OFFICIAL]);
    await m.cmd('game copymod');
    await m.cmd('map demo1');
    await m.waitOut(/^Loaded game module: \/q2\/copymod\/game\.wasm$/m, 30000);
    check((await loaded(m)).pop() === '/q2/copymod/game.wasm' && (await m.mods()).asked === asked2, 'an exact copy of the site\'s baseq2 module runs without asking (same bytes, same code)');
    await noFaults([m]);
    await m.close();
  } finally { await ctx.close(); }
}

// Hosting a mod: asked before the game starts (Host on the start screen) and before the commands go to a running game
// (Host from the game); a joiner without the mod plays, gets its data from the host's third-party pak, runs no code and
// is never sent code (refused by its own game and by the host's).
async function host() {
  const relay = await N.startRelay((await env()).origin);
  writeConfig(relay.ws);
  const ctxs = [];
  try {
    const hc = await profile(); ctxs.push(hc);
    const h = await firstVisit(hc, 'Hal');
    check((await optionsOf(h, '#hostgame')).split(',').includes('mymod'), `Host offers the mod (${await optionsOf(h, '#hostgame')})`);
    await h.page.fill('#playername', 'Hal'); await h.page.dispatchEvent('#playername', 'change');
    await h.page.selectOption('#hostgame', 'mymod');
    check((await optionsOf(h, '#hostmap')).split(',').includes('demo1'), 'the mod plays on the base game\'s maps too');
    await h.page.selectOption('#hostmap', 'demo1');
    await h.page.click('#hostbtn');
    check(!!(await waitPrompt(h)), 'Host: the question comes up before the game starts');
    await h.page.click('#consentcancel');
    await waitClosed(h);
    check(await h.ev(() => window.q2State) === 'ready' && await h.ev(() => window.q2Starts) === 0, 'Cancel: nothing started, no room');
    await h.page.click('#hostbtn');
    await waitPrompt(h);
    await h.page.click('#consentrun');
    const code = (await h.waitOut(/^Room code: ([A-Z2-9]{6})$/m, 60000) || [])[1];
    check(!!code, `Run this mod: the room is up (${code})`);
    check((await loaded(h)).join() === '/q2/mymod/game.wasm', `the mod's module runs on the host (${(await loaded(h)).join()})`);
    check(await cvar(h, 'game') === 'mymod', 'the host\'s game directory is mymod');

    // a joiner with the base game only
    const jc = await profile(); ctxs.push(jc);
    const j = await firstVisit(jc, 'Jan', { mod: false });
    await j.page.fill('#playername', 'Jan'); await j.page.dispatchEvent('#playername', 'change');
    await j.page.fill('#codefield', code || 'AAAAAA');
    await j.page.click('#joinbtn');
    check(!!(await N.waitActive(j, 60000)), 'a joiner without the mod plays');
    check(await cvar(j, 'game') === 'mymod', 'in the mod\'s game directory (the host\'s server sets it)');
    check((await loaded(j)).length === 0 && (await j.mods()).asked === 0, 'the joiner runs no game module and is asked nothing');
    await j.cmd('set allow_download 1');
    await j.cmd('download models/mymod/thing.md2');
    check(!!(await j.waitOut(/^Downloading models\/mymod\/thing\.md2$/m, 10000)), 'the joiner asks the host for a file of the mod\'s pak');
    const got = await waitFor(async () => (await j.ev(() => { const b = window.q2Test.readFile('/home/web_user/.yq2/mymod/models/mymod/thing.md2'); return b ? b.length : 0; })) || null, 20000);
    check(got === 3000, `and gets it from the host's third-party pak (${got} bytes)`);
    // loose files: the mod's (kept by the host's data panel) are sent; the base game's (id's data) and program code not
    await h.ev(() => {
      const FS = window.q2Test.FS;
      FS.mkdirTree('/q2/baseq2/models/q2test'); FS.writeFile('/q2/baseq2/models/q2test/loose.md2', new Uint8Array(1000));
      FS.mkdirTree('/q2/mymod/models/mymod'); FS.writeFile('/q2/mymod/models/mymod/libx.so', new Uint8Array(1000));
    });
    await j.cmd('download maps/extra.bsp');
    const gotLoose = await waitFor(async () => (await j.ev(() => { const b = window.q2Test.readFile('/home/web_user/.yq2/mymod/maps/extra.bsp'); return b ? b.length : 0; })) || null, 20000);
    check(gotLoose === 2000, `the joiner gets a loose file of the mod from the browser host (maps/extra.bsp, ${gotLoose} bytes)`);
    for (const f of ['models/q2test/loose.md2', 'models/mymod/libx.so', 'maps/extra.bsp.', 'models/mymod/LIBX~1.SO']) { await j.cmd('cmd download ' + f); }
    const looseSaid = await waitFor(async () => { const t = await h.out(); return /Not sending models\/mymod\/LIBX~1\.SO to Jan/.test(t) ? t : null; }, 10000) || '';
    check(/^Not sending models\/q2test\/loose\.md2 to Jan: this page's loose game files come from id's data/m.test(looseSaid), 'a loose file of the base game is still refused');
    check(/^Not sending models\/mymod\/libx\.so to Jan: program code/m.test(looseSaid), 'a loose program file in the mod\'s folder is refused');
    check(/^Not sending maps\/extra\.bsp\. to Jan: a name that ends in a dot/m.test(looseSaid) && /^Not sending models\/mymod\/LIBX~1\.SO to Jan: a name that ends in a dot, a space or a slash, or has a '~'/m.test(looseSaid),
      'names another file system could read as another file (a trailing dot, a short name with ~) are refused');
    await j.cmd('download code/evil.wasm');
    check(!!(await j.waitOut(/^Refusing to download a path containing '\.wasm': code\/evil\.wasm$/m, 10000)), 'its own game refuses to download a .wasm');
    await j.cmd('download code/lib.dll');
    check(!!(await j.waitOut(/^Refusing to download a path containing '\.dll': code\/lib\.dll$/m, 10000)), '... and a .dll');
    for (const f of ['code/evil.wasm', 'code/LIB.DLL', 'mymod/game.wasm', 'game.wasm']) {
      await j.cmd('cmd download ' + f);
    }
    const hostSaid = await waitFor(async () => { const t = await h.out(); return /Not sending code\/LIB\.DLL to Jan/.test(t) && /Not sending mymod\/game\.wasm to Jan/.test(t) ? t : null; }, 10000);
    check(!!hostSaid && /^Not sending code\/evil\.wasm to Jan: program code \(game modules, libraries\) is never sent to relay players\.$/m.test(hostSaid) &&
      /^Not sending mymod\/game\.wasm to Jan: program code/m.test(hostSaid), 'asked directly ("cmd download"), the host refuses program code, from its pak or its folder',
      ((hostSaid || await h.out()).match(/^Not sending.*$/gm) || []).join(' | '));
    check(!!(await waitFor(async () => ((await j.out()).match(/^Server does not have this file\.$/gm) || []).length >= 4 || null, 10000)), 'and the joiner is told it does not have them');
    const wasm = await j.ev(() => {
      const FS = window.q2Test.FS, out = [];
      const walk = (p) => { for (const n of FS.readdir(p)) { if (n === '.' || n === '..') continue; const f = p + '/' + n; if (FS.isDir(FS.stat(f).mode)) walk(f); else if (/\.(wasm|so|dll|dylib)$/i.test(n)) out.push(f); } };
      walk('/home/web_user'); return out;
    });
    check(wasm.length === 0, `no program file on the joiner (${wasm.join()})`);
    await noFaults([h, j]);
    await j.close();
    await h.close();

    // Host from a running game: asked before the commands go to the game
    const h2c = await profile(); ctxs.push(h2c);
    const h2 = await firstVisit(h2c, 'Ike');
    await h2.page.click('#start');
    await L.waitState(h2.page, 'running', 30000);
    await h2.page.click('#onlinegame');
    await h2.page.selectOption('#hostgame', 'mymod');
    await h2.page.selectOption('#hostmap', 'demo1');
    await h2.page.click('#hostbtn');
    check(!!(await waitPrompt(h2)), 'Host from the running game: asked first');
    await h2.page.click('#consentcancel');
    await waitClosed(h2);
    await sleep(1500);
    check(await cvar(h2, 'game') === '' && !/^Room code:/m.test(await h2.out()), 'Cancel: nothing was sent to the game');
    await h2.page.click('#hostbtn');
    await waitPrompt(h2);
    await h2.page.click('#consentrun');
    check(!!(await h2.waitOut(/^Room code: ([A-Z2-9]{6})$/m, 60000)) && (await loaded(h2)).pop() === '/q2/mymod/game.wasm', 'Run this mod: the mod is hosted from the running game');
    await noFaults([h2]);
    await h2.close();
  } finally {
    for (const c of ctxs) { await c.close().catch(() => {}); }
    await relay.stop();
    writeConfig('');
  }
}

const SCENARIOS = {
  upload: { desc: 'a mod\'s game.wasm is kept in its folder with its SHA-256; official modules, desktop libraries, bare, non-wasm, too big, bad imports refused; Remove', run: upload },
  play: { desc: 'Play: asked first (focus on Cancel); Cancel runs nothing; Run runs it; remembered across visits; "Ask again"; a changed file asked again; Forget', run: play },
  console: { desc: '"game mymod" + "map" in the console: refused by the engine, the page asks; bad imports refused unasked; a changed module asked; a copy of the site\'s runs', run: consoleRoute },
  host: { desc: 'Host (start screen and running game): asked first; a joiner without the mod gets its data, never its code', run: host },
};

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--list')) {
    for (const k of Object.keys(SCENARIOS)) { console.log(`${k.padEnd(9)} ${SCENARIOS[k].desc}`); }
    return 0;
  }
  const names = argv.length ? argv : Object.keys(SCENARIOS);
  for (const n of names) { if (!SCENARIOS[n]) { console.error('unknown scenario ' + n + ' (--list)'); return 2; } }
  N.ensureTools();
  try {
    for (const n of names) {
      const t0 = N.now();
      console.log(`== ${n}: ${SCENARIOS[n].desc}`);
      try { await SCENARIOS[n].run(); } catch (err) {
        check(false, `${n} ran to the end`, err && err.stack ? err.stack.split('\n').slice(0, 3).join(' ') : String(err));
      }
      console.log(`   (${((N.now() - t0) / 1000).toFixed(0)} s)`);
    }
  } finally {
    await closeEnv();
    N.killAll();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* gone */ }
  }
  return L.summary('mods');
}
main().then((code) => process.exit(code), (err) => { console.error(err); process.exit(1); });
