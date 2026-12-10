#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
//
// Game data in the page (doc/browser-port/PLAN.md, C7 acceptance 1 and 2; tests of the same shape as doomlegacy-browser's
// tests/web/data.js). A local server (tests/web/data-server.js) serves the build with the REAL web/config.js (the
// demo archive named by size and SHA-256, a same-origin path) and the demo from testdata/.
//
//   node tests/web/data.js [scenario ...]        --list
//
//   default      the demo downloads with progress, size and SHA-256 are checked, it is unpacked in the page; the files in the
//                game's data directory are byte-identical to scripts/fetch-test-data.sh's; license.txt is linked and shown
//   reload       a second visit makes no request for the archive (the browser's copy), and nothing is downloaded over it
//   forget       "Forget my game data" (asks first) empties the cache; the next visit downloads the demo again
//   bad-demo     a download that dies half way, arrives short, has one changed byte, or is not there is refused in plain words,
//                nothing is kept, the page offers the player's own files instead
//   quota        a browser with no room (simulated, and for real through the devtools protocol's origin quota): plain words
//   upload       retail-shaped stand-in files (generated; real hashes only in gamedata-table.js): a folder, picked files, a
//                zip and a .pk3 are identified and stored where the engine looks (web.c web_has_paks, lobby.js readGames);
//                after a reload nothing is uploaded again; the demo is not downloaded over them
//   upload-demo  the demo's own pak0.pak picked as a file is recognised by its SHA-256
//   upload-errors  no pak0.pak, a wrong file, a pak cut off, files that are not game data: each in plain words
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require('../tools/playwright.js');
const t = require('./lib.js');
const S = require('./standins.js');
const { dataServer } = require('./data-server.js');

const DEMO_URL = '/q2-314-demo-x86.exe';
const TESTDATA = path.join(t.root, 'testdata');
const UPLOAD_ONLY = "window.Q2_CONFIG = { data: {}, relay: '', testMode: false };\n";
const check = t.check;

function walk(dir, base, out) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out); else out[path.relative(base, p).split(path.sep).join('/')] = S.sha256(fs.readFileSync(p));
  }
  return out;
}
async function settled(page, timeout) {
  await page.waitForFunction(() => ['ready', 'needdata', 'error'].indexOf(window.q2State) >= 0, null, { timeout: timeout || 120000, polling: 100 });
  return page.evaluate(() => window.q2State);
}
// the files below the game's data directory, with their SHA-256
const fsHashes = (page, dir) => page.evaluate(async (d) => {
  const out = {};
  const FS = window.q2Test.FS;
  const walkIt = async (p) => {
    for (const n of FS.readdir(p)) {
      if (n === '.' || n === '..') continue;
      const f = p + '/' + n, st = FS.stat(f);
      if (FS.isDir(st.mode)) await walkIt(f); else out[f.slice(d.length + 1)] = await window.Q2Data.sha256(FS.readFile(f));
    }
  };
  await walkIt(d);
  return out;
}, dir);
const keptList = (page) => page.evaluate(() => window.Q2Data.list().then((l) => l.map((f) => f.path + ':' + f.size + ':' + f.source)));

async function visit(browser, s, query, ctx) {
  const context = ctx || await browser.newContext({ viewport: { width: 1000, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(s.base + (query === undefined ? '?test=1&audio=dummy&nolock=1' : query));
  return { page, context, errors };
}

const scenarios = {
  async default(browser) {
    const s = await dataServer();
    s.mode[DEMO_URL] = 'slow';
    try {
      const context = await browser.newContext({ viewport: { width: 1000, height: 900 } });
      await context.addInitScript(() => {
        window.__prog = [];
        setInterval(() => {
          const p = document.getElementById('progress'), st = document.getElementById('status');
          if (p && st) window.__prog.push({ v: p.hidden ? -1 : p.value, text: st.textContent });
        }, 20);
      });
      const o = await visit(browser, s, undefined, context);
      const state = await settled(o.page);
      check(state === 'ready', `the page loads the demo by itself and offers the start button (state ${state})`);
      check(s.count(DEMO_URL) === 1, `the archive was requested once (${s.count(DEMO_URL)})`);
      const prog = await o.page.evaluate(() => window.__prog);
      const vals = prog.filter((x) => /^The Quake II demo: [\d.]+ MB of/.test(x.text)).map((x) => x.v).filter((v) => v > 0 && v < 100);
      check(vals.length >= 3 && vals.every((v, i) => i === 0 || v >= vals[i - 1]), `progress went up while it downloaded (${vals.length} readings, ${vals.slice(0, 1)}..${vals.slice(-1)} %)`);
      check(prog.some((x) => /^The Quake II demo: \d+(\.\d+)? MB of 37\.\d MB/.test(x.text)), `the status says how much of the 37.2 MB has come ("${(prog.find((x) => /MB of/.test(x.text)) || {}).text}")`);
      // byte-identical to scripts/fetch-test-data.sh's extraction
      const want = walk(path.join(TESTDATA, 'baseq2'), TESTDATA, {});
      const got = await fsHashes(o.page, '/q2');
      for (const g of ['baseq2', 'ctf', 'xatrix', 'rogue']) { delete got[g + '/game.wasm']; }   // the build's game modules, not data
      const names = Object.keys(want);
      const diff = names.filter((n) => got[n] !== want[n]);
      const extra = Object.keys(got).filter((n) => !(n in want) && n !== 'license.txt');
      check(names.length > 50 && diff.length === 0, `the ${names.length} files below baseq2/ (pak0.pak, players/) are byte-identical to scripts/fetch-test-data.sh's (${diff.length} differ)`);
      check(extra.length === 0, `... and the data directory has nothing else (${extra.join(',')})`);
      const lic = await o.page.evaluate(() => window.Q2Data.getRecord('license.txt').then((r) => window.Q2Data.sha256(new Uint8Array(r.bytes))));
      check(lic === S.sha256(fs.readFileSync(path.join(TESTDATA, 'license.txt'))), 'license.txt was kept, byte-identical');
      check((await o.page.evaluate(() => document.getElementById('licenselink').getAttribute('href'))) === 'license.txt' &&
        !(await o.page.evaluate(() => document.getElementById('licensebox').hidden)), 'the page links the licence (license.txt next to the archive) in its data panel');
      await o.page.click('#datapanel > summary');
      await o.page.click('#licensebtn');
      await o.page.waitForFunction(() => !document.getElementById('licensetext').hidden, null, { timeout: 10000 });
      const txt = await o.page.textContent('#licensetext');
      check(/LIMITED USE SOFTWARE DEMO LICENSE AGREEMENT/.test(txt), 'the licence text can be shown on the page');
      const ro = await o.page.textContent('#readout');
      check(/The free demo/.test(ro), `the start screen says what it will play ("${ro.replace(/\s+/g, ' ').trim()}")`);
      check(!s.log.some((u) => /^https?:/.test(u) && !u.startsWith('/')), 'every request went to the page\'s own origin');
      check(!s.log.some((u) => /\/(ctf|xatrix|rogue)\/game\.wasm/.test(u)), 'a page with the demo only requests no addon game module');
      check(o.errors.length === 0, 'no uncaught page error', o.errors.join(' | '));
      await o.context.close();
    } finally { await s.close(); }
  },

  async reload(browser) {
    const s = await dataServer();
    try {
      const o = await visit(browser, s);
      await settled(o.page);
      const n0 = s.count(DEMO_URL);
      const before = s.log.length;
      await o.page.reload();
      const state = await settled(o.page);
      check(state === 'ready', `second visit: ready (${state})`);
      check(s.count(DEMO_URL) === n0, `a reload makes no request for the archive (${s.count(DEMO_URL)} in all)`);
      const dataReq = s.log.slice(before).filter((u) => /\.(exe|pak)$|license|players/.test(u));
      check(dataReq.length === 0, `... nor for any game data file (${dataReq.join(',')})`);
      const hashes = await fsHashes(o.page, '/q2/baseq2');
      check(hashes['pak0.pak'] === '' + S.sha256(fs.readFileSync(path.join(TESTDATA, 'baseq2', 'pak0.pak'))), 'the game gets pak0.pak from the browser\'s copy');
      // a second tab of the same site: also no request
      const o2 = await visit(browser, s, undefined, o.context);
      await settled(o2.page);
      check(s.count(DEMO_URL) === n0, 'a new tab of the same site makes no request either');
      await o.context.close();
    } finally { await s.close(); }
  },

  async forget(browser) {
    const s = await dataServer();
    try {
      const o = await visit(browser, s);
      await settled(o.page);
      await o.page.click('#datapanel > summary');
      await o.page.waitForFunction(() => !document.getElementById('forgetbtn').hidden, null, { timeout: 10000 }).catch(() => {});
      check(!(await o.page.evaluate(() => document.getElementById('forgetbtn').hidden)), 'the panel has "Forget my game data"');
      await o.page.click('#forgetbtn');
      check(await o.page.evaluate(() => !document.getElementById('forgetask').hidden), 'it asks before it forgets');
      check((await keptList(o.page)).length > 60, 'nothing is forgotten before the answer');
      await o.page.click('#forgetno');
      check((await keptList(o.page)).length > 60 && s.count(DEMO_URL) === 1, 'Keep them keeps everything');
      await o.page.click('#forgetbtn');
      await Promise.all([o.page.waitForNavigation(), o.page.click('#forgetyes')]);
      await settled(o.page);
      check(s.count(DEMO_URL) === 2, `after forgetting, the next visit downloads the demo again (${s.count(DEMO_URL)} requests)`);
      check((await o.page.evaluate(() => window.q2State)) === 'ready', 'and is ready again');
      // forgetting really emptied it: with the demo gone from the server the page asks for files
      await o.page.click('#datapanel > summary').catch(() => {});
      s.mode[DEMO_URL] = '404';
      await o.page.evaluate(() => window.Q2Data.forgetAll());
      await o.page.reload();
      const st = await settled(o.page);
      check(st === 'needdata', `with the cache forgotten and no demo on the server the page needs files (${st})`);
      await o.context.close();
    } finally { await s.close(); }
  },

  async 'bad-demo'(browser) {
    const s = await dataServer();
    try {
      const cases = [
        ['truncate', /stopped arriving|could not be downloaded/, 'a download that dies half way'],
        ['short', /incomplete: only [\d,]+ of the 39,015,499 bytes/, 'a download that arrives short'],
        ['flip', /damaged, or is not the file this page expects: its SHA-256 is [0-9a-f]{64}, not 7ace5a43/, 'a file with one changed byte'],
        ['404', /could not be downloaded: .*answered 404/, 'a site that does not have the file'],
      ];
      for (const [m, re, what] of cases) {
        s.mode[DEMO_URL] = m;
        const o = await visit(browser, s);
        const state = await settled(o.page);
        const r = await o.page.evaluate(() => ({ err: document.getElementById('dataerr').textContent, errShown: !document.getElementById('dataerr').hidden,
          start: !document.getElementById('start').hidden, open: document.getElementById('datapanel').open, status: document.getElementById('status').textContent,
          last: window.q2Data.last, pick: !document.getElementById('pickfolder').disabled }));
        check(state === 'needdata' && !r.start, `${what}: no start button, the page asks for files (state ${state})`);
        check(re.test(r.err) && r.errShown, `${what}: refused in plain words ("${r.err.slice(0, 140)}")`);
        check(r.open && r.pick, `${what}: the data panel is open and works`);
        check((await keptList(o.page)).length === 0, `${what}: nothing is kept`);
        check(/pak0\.pak/.test(r.status), `${what}: the status says what is needed`);
        await o.context.close();
      }
      s.mode[DEMO_URL] = undefined;
      const o = await visit(browser, s);
      check((await settled(o.page)) === 'ready', 'with the archive right again the page is ready');
      await o.context.close();
    } finally { await s.close(); }
  },

  async quota(browser) {
    const s = await dataServer();
    try {
      // simulated: the cache refuses what it is given
      let o = await visit(browser, s, '?test=1&audio=dummy&nolock=1&idb=quota');
      let state = await settled(o.page);
      let r = await o.page.evaluate(() => ({ err: document.getElementById('dataerr').textContent, last: window.q2Data.last }));
      check(state === 'needdata' && /no room to keep the Quake II demo/.test(r.err) && r.last.kind === 'quota', `no room (simulated): plain words and a kind ("${r.err.slice(0, 160)}")`);
      await o.context.close();
      // for real: the origin's quota set to 20 MB through the devtools protocol, pak0.pak is 48 MB
      const context = await browser.newContext({ viewport: { width: 1000, height: 900 } });
      const cdp = await context.newCDPSession(await context.newPage());
      const origin = new URL(s.base).origin;
      let overrode = true;
      try { await cdp.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 20 * 1048576 }); } catch (e) { overrode = false; console.log('  (no quota override: ' + e.message + ')'); }
      if (overrode) {
        o = await visit(browser, s, undefined, context);
        state = await settled(o.page);
        r = await o.page.evaluate(() => ({ err: document.getElementById('dataerr').textContent, last: window.q2Data.last }));
        check(state === 'needdata' && r.last && r.last.kind === 'quota', `no room (a real 20 MB quota): kind ${r.last && r.last.kind}, state ${state}`);
        check(/no room to keep the Quake II demo/.test(r.err) && /Free some space/.test(r.err), `... in plain words ("${r.err.slice(0, 200)}")`);
      }
      await context.close();
    } finally { await s.close(); }
  },

  async upload(browser) {
    const s = await dataServer({ config: UPLOAD_ONLY });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q2-upload-'));
    try {
      const install = S.retailInstall();
      Object.keys(install).forEach((n) => { const f = path.join(dir, n); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, install[n]); });
      const o = await visit(browser, s);
      check((await settled(o.page)) === 'needdata', 'a site with no demo asks for the player\'s files');
      check(await o.page.evaluate(() => document.getElementById('datapanel').open), '... with the data panel open');
      // a folder pick of the whole install
      await o.page.setInputFiles('#folderinput', path.join(dir, 'Quake2'));
      await o.page.waitForFunction(() => window.q2State === 'ready', null, { timeout: 60000 });
      const kept = await keptList(o.page);
      const want = ['baseq2/pak0.pak', 'baseq2/pak1.pak', 'baseq2/players/male/tris.md2', 'baseq2/players/male/skin.pcx', 'baseq2/video/idlog.cin', 'baseq2/music/track02.ogg', 'ctf/pak0.pak'];
      check(want.every((w) => kept.some((k) => k.startsWith(w + ':'))), `a folder pick stored the game's files where the engine looks (${kept.length} kept)`);
      check(kept.length === want.length && !kept.some((k) => /quake2\.exe|gamex86/.test(k)), 'the program files (quake2.exe, gamex86.dll) were left out');
      check(kept.every((k) => /:upload$/.test(k)), 'all are marked as the player\'s own');
      const msg = await o.page.textContent('#datamsg');
      check(/Added 7 files/.test(msg) && /ctf\/pak0\.pak/.test(msg) && /2 other files were left out/.test(msg), `the page says what it took ("${msg.slice(0, 200)}")`);
      const fsl = await fsHashes(o.page, '/q2');
      check(fsl['baseq2/pak0.pak'] === S.sha256(install['Quake2/baseq2/pak0.pak']) && fsl['ctf/pak0.pak'] === S.sha256(install['Quake2/ctf/pak0.pak']), 'the files are in the game\'s data directory, byte for byte');
      const info = await o.page.evaluate(() => ({ maps: Array.from(document.getElementById('hostmap').options).map((x) => x.value), games: Array.from(document.getElementById('hostgame').options).map((x) => x.value) }));
      check(info.maps.includes('base1') && info.maps.includes('q2dm1'), `the lobby reads the uploaded paks' maps (${info.maps.join(',')})`);
      const ctfModule = fs.existsSync(path.join(t.BUILD, "ctf", "game.wasm"));
      check(info.games.join() === (ctfModule ? 'baseq2,ctf' : 'baseq2'), `... and offers ctf only if the build has its game module (${ctfModule ? 'it has' : 'this build has none: NO_ADDONS=1'}: ${info.games.join(',')})`);
      check((await o.page.evaluate(() => typeof window.q2Data.persisted)) === 'boolean', 'the page asked the browser to keep the storage (navigator.storage.persist)');
      // reload: nothing uploaded again
      const before = s.log.length;
      await o.page.reload();
      check((await settled(o.page)) === 'ready', 'after a reload the page is ready with no upload');
      check(s.log.slice(before).every((u) => !/pak|exe/.test(u) || /quake2\.(js|wasm)|game\.wasm/.test(u)), 'a reload fetches no game data');
      const kept2 = await keptList(o.page);
      check(kept2.join() === kept.join(), 'the same files are kept');
      check(await o.page.evaluate(() => /Your Quake II files/.test(document.getElementById('readout').textContent)), 'the start screen says it plays the player\'s files');
      await o.context.close();

      // picked files, a zip and a pk3, on a fresh visit
      const o2 = await visit(browser, s);
      await settled(o2.page);
      const zipPath = path.join(dir, 'quake2.zip');
      fs.writeFileSync(zipPath, S.makeZip({ 'Quake2/baseq2/pak0.pak': install['Quake2/baseq2/pak0.pak'], 'Quake2/baseq2/readme.txt': Buffer.from('hello'), 'Quake2/baseq2/players/female/tris.md2': S.bytesOf('f', 500) }));
      await o2.page.setInputFiles('#fileinput', zipPath);
      await o2.page.waitForFunction(() => window.q2State === 'ready', null, { timeout: 60000 });
      let k = await keptList(o2.page);
      check(k.length === 2 && k.some((x) => x.startsWith('baseq2/pak0.pak:')) && k.some((x) => x.startsWith('baseq2/players/female/tris.md2:')), `a .zip is opened and its Quake II files stored (${k.join(', ')})`);
      const pk3 = path.join(dir, 'mymod.pk3');
      fs.writeFileSync(pk3, S.makeZip({ 'maps/mymap.bsp': S.bytesOf('map', 9000), 'scripts/a.txt': Buffer.from('x') }));
      await o2.page.setInputFiles('#fileinput', pk3);
      await o2.page.waitForFunction(() => window.q2Data.kept.indexOf('baseq2/mymod.pk3') >= 0, null, { timeout: 30000 });
      check((await o2.page.evaluate(() => Array.from(document.getElementById('hostmap').options).map((x) => x.value))).includes('mymap'), 'a .pk3 is accepted, and its map shows in the lobby');
      // bare pak files: pak1 by its name, a ctf pak0 by what is in it
      const ctf = path.join(dir, 'ctfpak', 'pak0.pak');
      fs.mkdirSync(path.dirname(ctf), { recursive: true });
      fs.writeFileSync(ctf, install['Quake2/ctf/pak0.pak']);
      await o2.page.setInputFiles('#fileinput', [path.join(dir, 'Quake2/baseq2/pak1.pak'), ctf]);
      await o2.page.waitForFunction(() => window.q2Data.kept.indexOf('ctf/pak0.pak') >= 0, null, { timeout: 30000 });
      k = await keptList(o2.page);
      check(k.some((x) => x.startsWith('baseq2/pak1.pak:')) && k.some((x) => x.startsWith('ctf/pak0.pak:')), 'bare paks go to their game directory (pak1.pak: baseq2; a pak0.pak with the CTF map: ctf)');
      // a drop (what a file manager does) with a folder in it
      await o2.page.evaluate(async (files) => {
        const dt = new DataTransfer();
        for (const f of files) dt.items.add(new File([new Uint8Array(f.bytes)], f.name));
        document.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
      }, [{ name: 'pak2.pak', bytes: Array.from(S.makePak({ 'x/y.txt': 10 })) }]);
      await o2.page.waitForFunction(() => window.q2Data.kept.indexOf('baseq2/pak2.pak') >= 0, null, { timeout: 30000 });
      check(true, 'a file dropped on the page is taken as well');
      // forget
      await Promise.all([o2.page.waitForNavigation(), (async () => { await o2.page.click('#forgetbtn'); await o2.page.click('#forgetyes'); })()]);
      check((await settled(o2.page)) === 'needdata', 'after "Forget my game data" the page needs files again');
      await o2.context.close();

      // the demo is not downloaded over an upload (a site with the demo)
      const s2 = await dataServer();
      try {
        const o3 = await visit(browser, s2);
        await settled(o3.page);
        await o3.page.click('#datapanel > summary');
        const standIn = path.join(dir, 'Quake2/baseq2/pak0.pak');
        await o3.page.setInputFiles('#fileinput', standIn);
        await o3.page.waitForFunction(() => /Added 1 file/.test(document.getElementById('datamsg').textContent), null, { timeout: 60000 });
        await o3.page.reload();
        check((await settled(o3.page)) === 'ready', 'demo, then own pak0.pak, then reload: ready');
        check(s2.count(DEMO_URL) === 1, `the demo was not fetched again over the player's pak0.pak (${s2.count(DEMO_URL)} request)`);
        const h = await fsHashes(o3.page, '/q2/baseq2');
        check(h['pak0.pak'] === S.sha256(install['Quake2/baseq2/pak0.pak']), 'the game plays the player\'s pak0.pak, not the demo\'s');
        await o3.context.close();
      } finally { await s2.close(); }
    } finally { await s.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  },

  async mods(browser) {
    // A mod's or an addon's pak0.pak must never take the place of baseq2/pak0.pak (the game would die on it).
    const base = S.makePak({ 'maps/base1.bsp': 7000, 'pics/colormap.pcx': 800 });
    const base2 = S.makePak({ 'maps/base9.bsp': 3000, 'pics/colormap.pcx': 800 });
    const action = S.makePak({ 'maps/actionmap.bsp': 5000, 'action/x.md2': 900 });
    const xat = S.makePak({ 'maps/xware.bsp': 6000 });
    const rog = S.makePak({ 'maps/rmine1.bsp': 6000 });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q2-mods-'));
    const w = (n, b) => { const f = path.join(dir, n); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, b); return path.join(dir, n.split('/')[0]); };
    const op = async (page, fn) => {
      const n = await page.evaluate(() => window.q2Data.seq);
      await fn();
      await page.waitForFunction((x) => window.q2Data.seq > x && !window.q2Data.busy, n, { timeout: 120000, polling: 50 });
      return page.evaluate(() => ({ err: document.getElementById('dataerr').hidden ? '' : document.getElementById('dataerr').textContent, msg: document.getElementById('datamsg').textContent, last: window.q2Data.last }));
    };
    const sizeOf = (k, p) => { const m = k.find((x) => x.startsWith(p + ':')); return m ? +m.split(':')[1] : null; };
    try {
      // 1. a folder with baseq2/pak0.pak and a mod's action/pak0.pak, in both orders of the names
      for (const [label, modName] of [['action sorts first', 'action'], ['zzmod sorts last', 'zzmod']]) {
        const s = await dataServer({ config: UPLOAD_ONLY });
        try {
          const o = await visit(browser, s);
          await settled(o.page);
          w(`Quake2/baseq2/pak0.pak`, base);
          const root = w(`Quake2/${modName}/pak0.pak`, action);
          await op(o.page, () => o.page.setInputFiles('#folderinput', root));
          const k = await keptList(o.page);
          check(sizeOf(k, 'baseq2/pak0.pak') === base.length, `${label}: baseq2/pak0.pak is the base game's (${sizeOf(k, 'baseq2/pak0.pak')} of ${base.length} bytes)`);
          check(sizeOf(k, `${modName}/pak0.pak`) === action.length, `${label}: the mod's pak0.pak keeps its own directory (${modName}/pak0.pak)`);
          const h = await fsHashes(o.page, '/q2/baseq2');
          check(h['pak0.pak'] === S.sha256(base), `${label}: the game plays the base pak0.pak`);
          await o.context.close();
        } finally { await s.close(); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir); }
      }
      // 2. with the demo in place: bare addon paks go to their games, and a mod's bare pak0.pak is not taken for the base game's
      const s2 = await dataServer();
      try {
        const o = await visit(browser, s2);
        check((await settled(o.page)) === 'ready', 'the demo is in (the site has it)');
        const demoSize = sizeOf(await keptList(o.page), 'baseq2/pak0.pak');
        const files = (list) => list.map(([n, b]) => ({ name: n, mimeType: 'application/octet-stream', buffer: b }));
        let r = await op(o.page, () => o.page.setInputFiles('#fileinput', files([['pak0.pak', xat]])));
        let k = await keptList(o.page);
        check(sizeOf(k, 'xatrix/pak0.pak') === xat.length && sizeOf(k, 'baseq2/pak0.pak') === demoSize, `a bare pak0.pak with The Reckoning's maps goes to xatrix/ and the demo stays (xatrix ${sizeOf(k, 'xatrix/pak0.pak')}, baseq2 ${sizeOf(k, 'baseq2/pak0.pak')})`);
        r = await op(o.page, () => o.page.setInputFiles('#fileinput', files([['pak0.pak', rog]])));
        k = await keptList(o.page);
        check(sizeOf(k, 'rogue/pak0.pak') === rog.length && sizeOf(k, 'baseq2/pak0.pak') === demoSize, 'a bare pak0.pak with Ground Zero\'s maps goes to rogue/ and the demo stays');
        r = await op(o.page, () => o.page.setInputFiles('#fileinput', files([['pak0.pak', action]])));
        k = await keptList(o.page);
        check(r.last && !r.last.ok && /pak0\.pak was not kept: it is not a Quake II pak this page knows, and it has no folder to say which game it is for/.test(r.err) && sizeOf(k, 'baseq2/pak0.pak') === demoSize,
          `a bare pak0.pak of a mod is refused in words and the demo stays ("${r.err.slice(0, 140)}")`);
        // an unknown pak0.pak that holds the base game's pics/colormap.pcx may take the demo's place...
        r = await op(o.page, () => o.page.setInputFiles('#fileinput', files([['pak0.pak', base]])));
        k = await keptList(o.page);
        check(sizeOf(k, 'baseq2/pak0.pak') === base.length && /baseq2\/pak0\.pak:\d+:upload/.test(k.join()), 'a bare pak0.pak with the base game\'s colormap replaces the demo\'s');
        // ... but never an earlier pick of the player's own
        r = await op(o.page, () => o.page.setInputFiles('#fileinput', files([['pak0.pak', base2]])));
        k = await keptList(o.page);
        check(sizeOf(k, 'baseq2/pak0.pak') === base.length && /already stored/.test(r.err) && /Forget my game data/.test(r.err), `an unknown pak0.pak does not silently replace the stored one ("${r.err.slice(0, 120)}")`);
        // the demo's own installer does not replace the player's pak0.pak either
        r = await op(o.page, () => o.page.setInputFiles('#fileinput', DEMO_FILE()));
        k = await keptList(o.page);
        check(r.last && r.last.kind === 'refused' && /Your own pak0\.pak is already stored here/.test(r.err) && sizeOf(k, 'baseq2/pak0.pak') === base.length, `the demo's installer does not overwrite the player's pak0.pak ("${r.err.slice(0, 120)}")`);
        await o.context.close();
      } finally { await s2.close(); }
      // 3. a folder named after a mod and nothing else: no game directory in the pick, so it is not "the Quake II folder"
      const s3 = await dataServer({ config: UPLOAD_ONLY });
      try {
        const o = await visit(browser, s3);
        await settled(o.page);
        const root = w('action/pak0.pak', action);
        const r = await op(o.page, () => o.page.setInputFiles('#folderinput', root));
        check(r.last && !r.last.ok && (await keptList(o.page)).length === 0 && /was not kept/.test(r.err), `a mod's folder alone does not become baseq2 ("${r.err.slice(0, 120)}")`);
        await o.context.close();
      } finally { await s3.close(); }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  },

  async rules(browser) {
    // the page's own rules, without a game: names, hashes, sizes
    const s = await dataServer({ config: UPLOAD_ONLY });
    try {
      const o = await visit(browser, s);
      await settled(o.page);
      const r = await o.page.evaluate(() => {
        const D = window.Q2Data, T = D.targetFor;
        return {
          constructor: [T('constructor/pak0.pak', true), T('__proto__/pak0.pak', true), T('baseq2/constructor/x.pak', false), T('Quake2/__proto__/players/x/y.md2', false), T('baseq2/players/constructor/tris.md2', true)],
          names: [T('baseq2/Bad Name!.pak'), T('baseq2/ok_name.pk3'), T('Quake2/baseq2/we$ird.pk3', true), T('x/we$ird.pak', false), T('baseq2/UPPER.PAK')],
          mod: [T('Quake2/action/pak0.pak', true), T('pak0.pak', true), T('Quake2/pak0.pak', false), T('Quake2/players/pak0.pak', true), T('Quake2/.hidden/pak0.pak', true)],
          mb: [D.mb(0), D.mb(500), D.mb(4076), D.mb(45055), D.mb(104857), D.mb(104858), D.mb(5000000), D.mb(12992754)],
        };
      });
      check(r.constructor[0].dir === 'constructor' && r.constructor[0].mod && r.constructor[1].dir === '__proto__', 'a folder called constructor or __proto__ is only a mod folder, never a game directory by inheritance');
      check(!!r.constructor[2] && !!r.constructor[3], 'odd folder names do not throw');
      check(r.constructor[4].path === 'baseq2/players/constructor/tris.md2', `a player model folder called constructor is kept (${r.constructor[4].path})`);
      check(r.names[0].skip && r.names[1].path === 'baseq2/ok_name.pk3' && r.names[2].skip && r.names[3].skip && r.names[4].path === 'baseq2/upper.pak',
        `pak and pk3 names follow the same name rule as other files (${r.names.map((x) => x.skip ? 'skip' : x.path).join(' ')})`);
      check(r.mod[0].path === 'action/pak0.pak' && r.mod[0].mod && r.mod[1].bare && r.mod[2].bare && r.mod[3].skip && r.mod[4].skip,
        `a mod's folder keeps its name, a bare pak is bare, a folder called players or .hidden is not a mod (${r.mod.map((x) => x.skip ? 'skip' : (x.bare ? 'bare' : x.path)).join(' ')})`);
      check(r.mb[0] === '1 KB' && r.mb[1] === '1 KB' && r.mb[2] === '4 KB' && r.mb[3] === '44 KB' && r.mb[5] === '0.10 MB' && r.mb[7] === '12.4 MB', `sizes below 0.1 MB are shown in KB (${r.mb.join(', ')})`);
      // MD5 (the retail paks are known by it) against the platform's, and the table by MD5
      const crypto = require('crypto');
      const sizes = [0, 1, 55, 56, 63, 64, 65, 1000, 100003];
      const got = await o.page.evaluate((sz) => sz.map((n) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 131 + 17) & 255; return window.Q2Data.md5(b); }), sizes);
      const want = sizes.map((n) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = (i * 131 + 17) & 255; return crypto.createHash('md5').update(b).digest('hex'); });
      check(got.join() === want.join(), 'the JavaScript MD5 gives the same sums as the platform\'s, at every block boundary');
      const k = await o.page.evaluate(() => {
        const D = window.Q2Data, P = window.Q2_PAKS, by = (m) => P.find((p) => p.md5 === m);
        const x = P.find((p) => p.path === 'xatrix/pak0.pak'), g = P.find((p) => p.path === 'rogue/pak0.pak'), rt = P.find((p) => p.path === 'baseq2/pak0.pak' && !p.demo);
        return [D.known(123456789, null, x.md5).path, D.known(5, null, g.md5).path, D.known(5, null, rt.md5).path, D.known(5, null, '0'.repeat(32)), D.known(5, 'f'.repeat(64), null), by && 1];
      });
      check(k[0] === 'xatrix/pak0.pak' && k[1] === 'rogue/pak0.pak' && k[2] === 'baseq2/pak0.pak' && k[3] === null && k[4] === null, `xatrix, rogue and the retail pak0 are known by their MD5 (${k.slice(0, 3).join(' ')})`);
      await o.context.close();
    } finally { await s.close(); }
  },

  async limits(browser) {
    // a zip cannot make the page unpack more than it says; and a config.js that does not say what the demo is gets nothing
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q2-limits-'));
    try {
      const s = await dataServer({ config: UPLOAD_ONLY });
      try {
        const o = await visit(browser, s);
        await settled(o.page);
        const op = async (fn) => {
          const n = await o.page.evaluate(() => window.q2Data.seq);
          await fn();
          await o.page.waitForFunction((x) => window.q2Data.seq > x && !window.q2Data.busy, n, { timeout: 120000, polling: 50 });
          return o.page.evaluate(() => ({ err: document.getElementById('dataerr').hidden ? '' : document.getElementById('dataerr').textContent, last: window.q2Data.last }));
        };
        // 120 MB of zeros that say they are 1,000 bytes, in 120 KB of zip
        const bomb = S.makeZip({ 'Quake2/baseq2/pak0.pak': Buffer.alloc(120 * 1048576) }, { usize: { 'Quake2/baseq2/pak0.pak': 1000 } });
        const t0 = Date.now();
        let r = await op(() => o.page.setInputFiles('#fileinput', { name: 'bomb.zip', mimeType: 'application/zip', buffer: bomb }));
        check(bomb.length < 400000, `the stand-in is small (${bomb.length} bytes of zip)`);
        check(r.last && r.last.kind === 'corrupt' && /unpacks to more than the 1,000 bytes it says it has/.test(r.err), `a zip entry that unpacks past its size is cut off and refused ("${r.err.slice(0, 130)}")`);
        check((await keptList(o.page)).length === 0, 'nothing was stored');
        const heap = await o.page.evaluate(() => performance.memory ? performance.memory.usedJSHeapSize : 0);
        check(Date.now() - t0 < 30000, `and it did not take the page long (${Date.now() - t0} ms; JS heap ${(heap / 1048576).toFixed(0)} MB)`);
        // a directory that claims 3 GB: refused before anything is read
        const big = S.makeZip({ 'Quake2/baseq2/pak0.pak': Buffer.alloc(1000) }, { usize: { 'Quake2/baseq2/pak0.pak': 3000000000 } });
        r = await op(() => o.page.setInputFiles('#fileinput', { name: 'big.zip', mimeType: 'application/zip', buffer: big }));
        check(r.last && r.last.kind === 'toobig' && /more than this page unpacks in one go/.test(r.err), `an upload that adds up to more than 2 GB is refused in words ("${r.err.slice(0, 120)}")`);
        check(await o.page.evaluate(() => !document.getElementById('dataerr').hidden && document.getElementById('dataerr').getAttribute('role') === 'alert'), 'and the error is an alert');
        await o.context.close();
      } finally { await s.close(); }
      // config.js: a demo without sha256, then one without size
      const demoCfg = (d) => `window.Q2_CONFIG = { data: { demo: ${d} }, relay: '', testMode: false };\n`;
      for (const [what, d] of [['sha256', "{ url: 'q2-314-demo-x86.exe', size: 39015499 }"], ['size', "{ url: 'q2-314-demo-x86.exe', sha256: '7ace5a43983f10d6bdc9d9b6e17a1032ba6223118d389bd170df89b945a04a1e' }"]]) {
        const s2 = await dataServer({ config: demoCfg(d) });
        try {
          const o = await visit(browser, s2);
          const st = await settled(o.page);
          const text = await o.page.evaluate(() => document.getElementById('status').textContent + ' ' + document.getElementById('dataerr').textContent + ' ' + document.getElementById('datamsg').textContent);
          check(st === 'needdata' && /config\.js does not give the size and the SHA-256/.test(text), `a demo entry in config.js without ${what} is refused in plain words (state ${st})`);
          check(s2.count(DEMO_URL) === 0, 'and the archive was not even downloaded');
          await o.context.close();
        } finally { await s2.close(); }
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  },

  async 'upload-demo'(browser) {
    const s = await dataServer({ config: UPLOAD_ONLY });
    try {
      const o = await visit(browser, s);
      await settled(o.page);
      await o.page.setInputFiles('#fileinput', path.join(TESTDATA, 'baseq2', 'pak0.pak'));
      await o.page.waitForFunction(() => window.q2State === 'ready', null, { timeout: 60000 });
      const msg = await o.page.textContent('#datamsg');
      check(/baseq2\/pak0\.pak \(47\.6 MB\): Quake II demo 3\.14/.test(msg), `the demo's pak0.pak is recognised by its SHA-256 ("${msg.slice(0, 160)}")`);
      const h = await fsHashes(o.page, '/q2/baseq2');
      check(h['pak0.pak'] === S.sha256(fs.readFileSync(path.join(TESTDATA, 'baseq2', 'pak0.pak'))), 'and is in the data directory');
      await o.page.reload();
      check((await settled(o.page)) === 'ready', 'after a reload it needs no new upload');
      await o.context.close();
    } finally { await s.close(); }
  },

  async 'upload-errors'(browser) {
    const s = await dataServer({ config: UPLOAD_ONLY });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'q2-errors-'));
    try {
      const o = await visit(browser, s);
      await settled(o.page);
      const err = () => o.page.evaluate(() => ({ text: document.getElementById('dataerr').textContent, shown: !document.getElementById('dataerr').hidden, last: window.q2Data.last, state: window.q2State }));
      const pick = async (files, sel) => {
        await o.page.setInputFiles(sel || '#fileinput', files);
        await o.page.waitForFunction(() => !window.q2Data.busy && window.q2Data.last, null, { timeout: 30000 });
        return err();
      };
      const w = (n, b) => { const f = path.join(dir, n); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, b); return f; };

      let r = await pick(w('a/pak1.pak', S.makePak({ 'maps/q2dm1.bsp': 5000 })));
      check(r.last.kind === 'nopak0' && /No pak0\.pak was found/.test(r.text) && /baseq2 folder/.test(r.text) && r.state === 'needdata', `no pak0.pak: "${r.text.slice(0, 150)}"`);
      r = await pick(w('b/notes.doc', Buffer.from('this is a letter')));
      check(r.last.kind === 'wrongfile' && /None of these is Quake II data \(notes\.doc\)/.test(r.text), `a wrong file: "${r.text.slice(0, 150)}"`);
      const good = S.makePak({ 'maps/base1.bsp': 20000, 'pics/colormap.pcx': 100 });
      r = await pick(w('c/pak0.pak', good.subarray(0, good.length - 3000)));
      check(r.last.kind === 'wrongfile' && /pak0\.pak is not a usable Quake II pak: .*cut off or damaged/.test(r.text), `a pak that is cut off: "${r.text.slice(0, 190)}"`);
      r = await pick(w('d/pak0.pak', Buffer.from('MZ this is a program, not a pak ................')));
      check(/does not start with "PACK"/.test(r.text), `a file named pak0.pak that is not a pak: "${r.text.slice(0, 190)}"`);
      r = await pick(w('e.zip', Buffer.from('PK this is not a zip at all, only starts like one'))).catch((e) => ({ text: String(e), last: {} }));
      check(/not a zip archive/.test(r.text), `a .zip that is not one: "${r.text.slice(0, 190)}"`);
      const left = await keptList(o.page);
      check((await o.page.evaluate(() => window.q2State)) === 'needdata' && left.length === 1 && /^baseq2\/pak1\.pak:/.test(left[0]), `after the failures only the usable pak1.pak is kept (${left.join()}) and the page still asks for files`);
      // a good one still works afterwards
      await o.page.setInputFiles('#fileinput', w('f/pak0.pak', good));
      await o.page.waitForFunction(() => window.q2State === 'ready', null, { timeout: 30000 });
      check(await o.page.evaluate(() => document.getElementById('dataerr').hidden), 'a good pak0.pak afterwards clears the error and the page is ready');
      await o.context.close();

      // over quota while storing the player's files (simulated: big files are refused)
      const o2 = await visit(browser, s, '?test=1&audio=dummy&nolock=1&idb=quota');
      await settled(o2.page);
      const big = w('g/pak0.pak', S.makePak({ 'maps/base1.bsp': 300000, 'pics/colormap.pcx': 100 }));
      await o2.page.setInputFiles('#fileinput', big);
      await o2.page.waitForFunction(() => window.q2Data.last, null, { timeout: 30000 });
      const q = await o2.page.evaluate(() => ({ text: document.getElementById('dataerr').textContent, kind: window.q2Data.last.kind }));
      check(q.kind === 'quota' && /no room to keep these files \(pak0\.pak needs 0\.\d+ MB\)/.test(q.text), `over quota: "${q.text.slice(0, 220)}"`);
      await o2.context.close();
    } finally { await s.close(); fs.rmSync(dir, { recursive: true, force: true }); }
  },
};

async function main() {
  const want = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  if (process.argv.includes('--list')) { console.log(Object.keys(scenarios).join('\n')); return 0; }
  if (!fs.existsSync(DEMO_FILE())) { throw new Error('testdata/q2-314-demo-x86.exe not found: run scripts/fetch-test-data.sh'); }
  const browser = await chromium.launch();
  try {
    for (const name of Object.keys(scenarios)) {
      if (want.length && !want.includes(name)) continue;
      console.log(`== ${name}`);
      try { await scenarios[name](browser); } catch (e) { check(false, `${name} ran to its end`, e.stack || e.message); }
    }
  } finally { await browser.close(); }
  return t.summary('data');
}
function DEMO_FILE() { return path.join(TESTDATA, 'q2-314-demo-x86.exe'); }
main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
