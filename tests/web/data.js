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
const { chromium } = require('playwright');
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
      delete got['baseq2/game.wasm'];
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
      check(info.games.join() === 'baseq2', `... and offers ctf only with its game module, which C8 adds (${info.games.join(',')})`);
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
      const good = S.makePak({ 'maps/base1.bsp': 20000, 'x/y.txt': 100 });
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
      const big = w('g/pak0.pak', S.makePak({ 'maps/base1.bsp': 300000 }));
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
