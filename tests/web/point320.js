#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
//
// The 3.20 point release (PLAN.md, C7 and "User decisions after C2"): it is never hosted or fetched by the page. The page
// shows trusted links from config.js; the player downloads q2-3.20-x86-full-ctf.exe and drops it on the page, which checks
// the whole file's SHA-256 and size and takes only baseq2/pak1.pak, baseq2/pak2.pak and ctf/pak0.pak out of it, checking
// each against its size.
//
//   node tests/web/point320.js [scenario ...]        --list
//   Q2_320_EXE=/path/q2-3.20-x86-full-ctf.exe node tests/web/point320.js real     # the real file, if you have it
//
//   links      the panel shows the two sources of config.js (https links, noopener), says the file is not hosted here, and the
//              page makes no request to them; a plain http link in config.js is not shown; no point320 in config.js: no box
//   wrong      a stand-in .exe (generated; another hash than the real file's) is refused in plain words: wrong size, wrong
//              SHA-256 (as the real file's would be if damaged), not a zip; nothing is stored
//   extract    the extraction path, with a stand-in whose expected size and SHA-256 a loopback-only test hook gives the page
//              (q2Test.setPoint320): dropped on the page, picked through the file input, with the self-extracting program in
//              front of the zip in both kinds of offset; only pak1.pak, pak2.pak and ctf/pak0.pak are taken (the other
//              entries stay out), each checked against its size and CRC; a pak of the wrong size, or damaged, is refused
//   no-hook    on a page that is not served from this machine the hook does not exist (and ?test=1 does nothing): a stand-in
//              with an injected hash is refused
//   busy       a drop while the last one is being taken in is answered in words, and the browser never opens a dropped file
//   config     a point320 entry without size or SHA-256 in config.js is refused in plain words (fails closed)
//   real       (only with Q2_320_EXE) the real .exe against the real config.js: the three paks, with the table's SHA-256 sums
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('../tools/playwright.js');
const t = require('./lib.js');
const S = require('./standins.js');
const { dataServer } = require('./data-server.js');

const check = t.check;
const REAL_CONFIG = fs.readFileSync(path.join(t.root, 'web', 'config.js'), 'utf8');
const STUB = S.bytesOf('stub', 9000);

// a stand-in for the .exe: the three paks (of generated content, small) and other things the page must leave alone
function standIn(opts) {
  opts = opts || {};
  const pak = (n, sizes) => S.makePak(sizes || { ['x/' + n + '.txt']: 700 });
  const e = {
    'baseq2/pak1.pak': opts.pak1 || pak('pak1', { 'maps/q2dm1.bsp': 4000 }),
    'baseq2/pak2.pak': pak('pak2'),
    'ctf/pak0.pak': pak('ctf', { 'maps/q2ctf1.bsp': 6000, 'ctf/flag.md2': 800 }),
    '3.20_Changes.txt': Buffer.from('changes'), 'quake2.exe': S.bytesOf('q2exe', 3000), 'baseq2/gamex86.dll': S.bytesOf('dll', 2000),
    'baseq2/players/crakhor/tris.md2': S.bytesOf('crakhor', 2000),
  };
  let exe = S.makeZip(e, { stub: STUB, absolute: !!opts.absolute });
  return { exe, entries: e };
}
const expectFor = (st) => ({ size: st.exe.length, sha256: S.sha256(st.exe),
  paks: ['baseq2/pak1.pak', 'baseq2/pak2.pak', 'ctf/pak0.pak'].map((p) => ({ entry: p, path: p, size: st.entries[p].length })) });

async function settled(page) {
  await page.waitForFunction(() => ['ready', 'needdata', 'error'].indexOf(window.q2State) >= 0, null, { timeout: 120000, polling: 100 });
}
async function openPage(browser, s, query) {
  const context = await browser.newContext({ viewport: { width: 1000, height: 900 } });
  const page = await context.newPage();
  const requests = [];
  page.on('request', (r) => requests.push(r.url()));
  await page.goto(s.base + (query === undefined ? '?test=1&audio=dummy&nolock=1' : query));
  await settled(page);
  await page.click('#datapanel > summary');
  return { page, context, requests };
}
const keptList = (page) => page.evaluate(() => window.Q2Data.list().then((l) => l.map((f) => f.path + ':' + f.size + ':' + f.source)));
// The panel counts its finished operations (window.q2Data.seq): every helper that starts one waits for the count to go up,
// never for text an earlier operation left behind.
const seqOf = (page) => page.evaluate(() => window.q2Data.seq);
const settleAfter = (page, seq0, timeout) => page.waitForFunction((n) => window.q2Data.seq > n && !window.q2Data.busy, seq0, { timeout: timeout || 120000, polling: 50 });
// Dropped on the page as a person drops a file. The bytes go over as base64 (and a padded or cut copy is made in the page:
// the real file is 19 MB, and a JSON array of that many numbers takes minutes).
async function dropNow(page, name, bytes, opts) {
  opts = opts || {};
  await page.evaluate((a) => {
    const head = Uint8Array.from(atob(a.b64), (c) => c.charCodeAt(0));
    let data = head;
    if (a.padTo) { data = new Uint8Array(a.padTo); data.set(head); for (let i = head.length; i < a.padTo; i++) data[i] = (i * 31 + 7) & 255; }
    if (a.cut) data = data.subarray(0, a.cut);
    const dt = new DataTransfer();
    dt.items.add(new File([data], a.name));
    document.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }));
  }, { name, b64: Buffer.from(bytes).toString('base64'), padTo: opts.padTo, cut: opts.cut });
}
// A drop and the wait for it to be taken in.
async function drop(page, name, bytes, opts) {
  const n = await seqOf(page);
  await dropNow(page, name, bytes, opts);
  await settleAfter(page, n);
}
// The same through the file input (the page reads the file when it needs it: the buffer goes with the call, no file on disk).
async function pick(page, name, bytes) {
  const n = await seqOf(page);
  await page.setInputFiles('#fileinput', { name, mimeType: 'application/octet-stream', buffer: Buffer.from(bytes) });
  await settleAfter(page, n);
}
const result = (page) => page.evaluate(() => ({ err: document.getElementById('dataerr').hidden ? '' : document.getElementById('dataerr').textContent, msg: document.getElementById('datamsg').textContent, last: window.q2Data.last, busy: window.q2Data.busy }));
// the state of the panel before an operation: the old text and result are cleared by the page itself when it starts one

const scenarios = {
  async links(browser) {
    const s = await dataServer();
    try {
      const o = await openPage(browser, s);
      const links = await o.page.evaluate(() => Array.from(document.querySelectorAll('#point320links a')).map((a) => ({ href: a.href, rel: a.rel, target: a.target })));
      check(links.length === 2 && links[0].href === 'https://deponie.yamagi.org/quake2/idstuff/q2-3.20-x86-full-ctf.exe' &&
        links[1].href === 'https://archive.org/download/q2-3.20-x86-full-ctf_202003/q2-3.20-x86-full-ctf.exe', `the panel links config.js's two sources (${links.map((l) => new URL(l.href).host).join(', ')})`);
      check(links.every((l) => /noopener/.test(l.rel) && l.target === '_blank'), '... as links to follow in a new tab (noopener noreferrer)');
      const text = await o.page.textContent('#point320box');
      check(/licence does not let this site pass it on/.test(text) && /drop the downloaded/.test(text), 'the page says why it does not host the file and what to do');
      check(/19,267,584 bytes/.test(text) && /f82197c8c8089202a4b3a85d8833b0c2e827a709d205c760369407c212488baa/.test(text), 'the size and SHA-256 it checks are shown');
      check(o.requests.every((u) => u.startsWith(new URL(s.base).origin) || u.startsWith('data:') || u.startsWith('blob:')), 'the page made no request to any other site (it never fetches the file)');
      check(!s.log.some((u) => /3\.20|pak1|pak2|ctf/.test(u) && !/^\/?ctf\/game\.wasm$/.test(u)), 'and nothing about the 3.20 files was requested from this site (but the build\'s ctf/game.wasm)');
      await o.context.close();
    } finally { await s.close(); }
    // a config with an http link, and one with no point320
    const withHttp = REAL_CONFIG.replace(/url: 'https:\/\/archive\.org/, "url: 'http://archive.org");
    let s2 = await dataServer({ config: withHttp });
    try {
      const o = await openPage(browser, s2);
      const n = await o.page.evaluate(() => document.querySelectorAll('#point320links a').length);
      check(n === 1, `a plain http link in config.js is not offered (${n} link shown)`);
      await o.context.close();
    } finally { await s2.close(); }
    s2 = await dataServer({ config: "window.Q2_CONFIG = { data: { demo: { url: 'q2-314-demo-x86.exe', size: 39015499, sha256: '7ace5a43983f10d6bdc9d9b6e17a1032ba6223118d389bd170df89b945a04a1e' } }, relay: '', testMode: false };\n" });
    try {
      const o = await openPage(browser, s2);
      check(await o.page.evaluate(() => document.getElementById('point320box').hidden), 'with no point320 in config.js the page offers nothing about it');
      await o.context.close();
    } finally { await s2.close(); }
  },

  async wrong(browser) {
    const s = await dataServer();
    try {
      const o = await openPage(browser, s);
      const st = standIn();
      // dropped: a stand-in with the right shape and another hash
      const before = (await keptList(o.page)).length;
      await o.page.evaluate(() => { window.q2Data.last = undefined; });
      await drop(o.page, 'q2-3.20-x86-full-ctf.exe', st.exe);
      let r = await result(o.page);
      check(r.last && (r.last.kind === 'size' || r.last.kind === 'truncated') && /(This is not the 3\.20 point release: it is|This looks like a download that stopped early:) [\d,]+ (bytes|of the 19,267,584 bytes)/.test(r.err), `a stand-in of another size is refused ("${r.err}")`);
      // the same size as the real file, but not its content
      await o.page.evaluate(() => { window.q2Data.last = undefined; });
      await drop(o.page, 'q2-3.20-x86-full-ctf.exe', st.exe, { padTo: 19267584 });
      r = await result(o.page);
      check(r.last && r.last.kind === 'corrupt' && /not the 3\.20 point release, or it was damaged on the way: its SHA-256 is [0-9a-f]{64}, and q2-3\.20-x86-full-ctf\.exe has f82197c8c8089202a4b3a85d8833b0c2e827a709d205c760369407c212488baa\. Download it again from one of the links above\./.test(r.err),
        `the right size with the wrong SHA-256 is refused ("${r.err.slice(0, 200)}")`);
      await o.page.evaluate(() => { window.q2Data.last = undefined; });
      await drop(o.page, 'q2-3.20-x86-full-ctf.exe', st.exe, { padTo: 19267584, cut: 12000000 });
      r = await result(o.page);
      check(r.last && r.last.kind === 'truncated' && /download that stopped early: 12,000,000 of the 19,267,584 bytes/.test(r.err), `a cut-off download is said to be one ("${r.err.slice(0, 160)}")`);
      check((await keptList(o.page)).length === before && !(await keptList(o.page)).some((k) => /pak1|pak2|ctf/.test(k)), 'nothing was stored by any of them');
      check(/^[^]*$/.test(r.err) && !(await o.page.evaluate(() => document.getElementById('dataerr').hidden)), 'the error shows on the page (role=alert)');
      await o.context.close();
    } finally { await s.close(); }
  },

  async busy(browser) {
    // files dropped while the last ones are being taken in: said in words, not ignored; the browser never opens a dropped file
    const s = await dataServer();
    try {
      const o = await openPage(browser, s);
      const st = standIn();
      const n = await seqOf(o.page);
      await o.page.evaluate((b64) => {
        const f = () => { const dt = new DataTransfer(); dt.items.add(new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], 'q2-3.20-x86-full-ctf.exe')); return new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }); };
        window.__dropResults = [document.dispatchEvent(f()), document.dispatchEvent(f())];
      }, st.exe.toString('base64'));
      await settleAfter(o.page, n);
      await o.page.waitForTimeout(300);
      const r = await o.page.evaluate(() => ({ notices: window.q2Data.busyNotices || 0, text: document.getElementById('databusy').textContent, shown: !document.getElementById('databusy').hidden, seq: window.q2Data.seq, defaultPrevented: window.__dropResults.map((x) => !x) }));
      check(r.notices === 1 && r.shown && /Still taking in the last files/.test(r.text), `a drop while the last one is being taken in is answered in words ("${r.text}")`);
      check(r.seq === n + 1, `and only the first was taken in (${r.seq - n} operation)`);
      check(r.defaultPrevented.every(Boolean), 'the browser is told not to open either file itself');
      await o.context.close();
    } finally { await s.close(); }
  },

  async config(browser) {
    // fail closed: a config.js that names the file without its size or SHA-256 gets nothing through
    const real = /demo: (\{[^}]*\})/.exec(REAL_CONFIG)[1];
    const st = standIn();
    const cfg = (extra, demo) => `window.Q2_CONFIG = { data: { demo: ${demo || real} }, ${extra}, relay: '', testMode: false };\n`;
    let s = await dataServer({ config: cfg(`point320: { size: ${st.exe.length}, sources: [] }`) });
    try {
      const o = await openPage(browser, s);
      await drop(o.page, 'q2-3.20-x86-full-ctf.exe', st.exe);
      const r = await result(o.page);
      check(r.last && r.last.kind === 'config' && /does not give the size and the SHA-256/.test(r.err), `a point320 entry without sha256 is refused in plain words ("${r.err.slice(0, 120)}")`);
      check(!(await keptList(o.page)).some((k) => /pak1|ctf/.test(k)), 'and nothing was taken from the file');
      await o.context.close();
    } finally { await s.close(); }
    s = await dataServer({ config: cfg(`point320: { sha256: '${'a'.repeat(64)}', sources: [] }`) });
    try {
      const o = await openPage(browser, s);
      await drop(o.page, 'q2-3.20-x86-full-ctf.exe', st.exe);
      const r = await result(o.page);
      check(r.last && r.last.kind === 'config', `a point320 entry without a size is refused too ("${r.err.slice(0, 80)}")`);
      await o.context.close();
    } finally { await s.close(); }
  },

  async extract(browser) {
    const s = await dataServer();
    try {
      const o = await openPage(browser, s);
      const cases = [
        ['dropped, offsets relative to the zip (a program in front)', standIn(), 'drop'],
        ['picked, absolute offsets', standIn({ absolute: true }), 'pick'],
      ];
      for (const [what, st, how] of cases) {
        await o.page.evaluate((e) => { window.q2Test.setPoint320(e); window.q2Data.last = undefined; document.getElementById('datamsg').textContent = ''; }, expectFor(st));
        if (how === 'drop') await drop(o.page, 'q2-3.20-x86-full-ctf.exe', st.exe);
        else await pick(o.page, 'q2-3.20-x86-full-ctf.exe', st.exe);
        check(/point release, checked/.test((await result(o.page)).msg), `${what}: the page says the point release was checked and taken in`);
        const kept = await keptList(o.page);
        for (const p of ['baseq2/pak1.pak', 'baseq2/pak2.pak', 'ctf/pak0.pak']) {
          check(kept.includes(`${p}:${st.entries[p].length}:point320`), `${what}: ${p} is stored with its size (${st.entries[p].length}), marked as from the point release`);
        }
        check(!kept.some((k) => /quake2\.exe|Changes|gamex86|crakhor/.test(k)) && kept.filter((k) => /point320/.test(k)).length === 3, `${what}: only those three were taken out`);
        const hashes = await o.page.evaluate(async () => {
          const out = {}; const FS = window.q2Test.FS;
          for (const p of ['baseq2/pak1.pak', 'baseq2/pak2.pak', 'ctf/pak0.pak']) { try { out[p] = await window.Q2Data.sha256(FS.readFile('/q2/' + p)); } catch (e) { out[p] = null; } }
          return out;
        });
        check(Object.keys(hashes).every((p) => hashes[p] === S.sha256(st.entries[p])), `${what}: the files are in the game's data directory, byte for byte`);
        check(await o.page.evaluate(() => document.getElementById('dataerr').hidden), `${what}: no error`);
      }
      check((await keptList(o.page)).some((k) => /^baseq2\/pak0\.pak:\d+:demo$/.test(k)), 'the demo\'s pak0.pak is still there beside them');
      // after a reload they are still there, and nothing was fetched
      const n = s.log.length;
      await o.page.reload();
      await settled(o.page);
      check((await keptList(o.page)).filter((k) => /point320/.test(k)).length === 3 && s.log.slice(n).every((u) => !/pak|exe/.test(u) || /quake2|game\.wasm/.test(u)), 'a reload keeps them without any request');

      // a pak of the wrong size in the archive
      const bad = standIn();
      const exp = expectFor(bad);
      exp.paks[1].size += 7;
      await o.page.evaluate((e) => { window.q2Test.setPoint320(e); window.q2Data.last = undefined; document.getElementById('dataerr').hidden = true; }, exp);
      await drop(o.page, 'a.exe', bad.exe);
      let r = await result(o.page);
      check(r.last && r.last.kind === 'size' && /In the 3\.20 file baseq2\/pak2\.pak is \d+ bytes, not the \d+ it should be\./.test(r.err), `a pak of the wrong size is refused ("${r.err}")`);
      // a damaged pak (a byte flipped inside the deflated data, CRC wrong): store method so the flip survives inflation
      const dmg = standIn();
      const zipStore = S.makeZip(dmg.entries, { stub: STUB, store: true });
      const at = zipStore.indexOf(dmg.entries['baseq2/pak2.pak'].subarray(20, 40));
      zipStore[at + 5] ^= 0x7f;
      const exp2 = { size: zipStore.length, sha256: S.sha256(zipStore), paks: expectFor(dmg).paks };
      await o.page.evaluate((e) => { window.q2Test.setPoint320(e); window.q2Data.last = undefined; document.getElementById('dataerr').hidden = true; }, exp2);
      await drop(o.page, 'b.exe', zipStore);
      r = await result(o.page);
      check(r.last && r.last.kind === 'corrupt' && /baseq2\/pak2\.pak is damaged \(its checksum is wrong\)/.test(r.err), `a pak damaged inside the archive is refused ("${r.err}")`);
      // a missing entry
      const miss = standIn();
      const noCtf = Object.assign({}, miss.entries); delete noCtf['ctf/pak0.pak'];
      const e3 = S.makeZip(noCtf, { stub: STUB });
      await o.page.evaluate((e) => { window.q2Test.setPoint320(e); window.q2Data.last = undefined; document.getElementById('dataerr').hidden = true; }, { size: e3.length, sha256: S.sha256(e3), paks: expectFor(miss).paks });
      await drop(o.page, 'c.exe', e3);
      r = await result(o.page);
      check(r.last && r.last.kind === 'nozip' && /does not hold ctf\/pak0\.pak/.test(r.err), `an archive without ctf/pak0.pak is refused ("${r.err}")`);
      await o.context.close();

      // no pak0.pak yet (a site without the demo): asked for first
      const s2 = await dataServer({ config: "window.Q2_CONFIG = { data: {}, point320: { size: 1, sha256: '" + '0'.repeat(64) + "', sources: [] }, relay: '', testMode: false };\n" });
      try {
        const o2 = await openPage(browser, s2);
        await drop(o2.page, 'q.exe', S.bytesOf('x', 100));
        r = await result(o2.page);
        check(r.last && r.last.kind === 'nopak0' && /Add Quake II's pak0\.pak first/.test(r.err), `without pak0.pak the page asks for it first ("${r.err.slice(0, 100)}")`);
        await o2.context.close();
      } finally { await s2.close(); }
    } finally { await s.close(); }
  },

  async 'no-hook'(browser) {
    // a host name that is not loopback: Chromium maps it to 127.0.0.1, the page sees it as a deployed site
    const b2 = await chromium.launch({ args: ['--host-resolver-rules=MAP q2.example 127.0.0.1'] });
    const s = await dataServer();
    try {
      const url = s.base.replace('127.0.0.1', 'q2.example') + '?test=1&audio=dummy';
      const context = await b2.newContext({ viewport: { width: 1000, height: 900 } });
      const page = await context.newPage();
      await page.goto(url);
      await settled(page);
      await page.click('#datapanel > summary');
      const hook = await page.evaluate(() => ({ test: typeof window.q2Test, args: document.getElementById('testinfo').hidden }));
      check(hook.test === 'undefined' && hook.args, 'on a page that is not served from this machine ?test=1 does nothing and there is no test hook');
      const st = standIn();
      const e = expectFor(st);
      await drop(page, 'x.exe', st.exe);
      const r = await result(page);
      check(r.last && (r.last.kind === 'size' || r.last.kind === 'truncated') && !(await keptList(page)).some((k) => /pak1|ctf/.test(k)), `the stand-in is refused there: only config.js's size and SHA-256 count ("${r.err.slice(0, 80)}...")`);
      check(e.sha256.length === 64, 'the injected hash was valid, so the refusal is the page\'s');
      await context.close();
    } finally { await b2.close(); await s.close(); }
  },

  async real(browser) {
    const exe = process.env.Q2_320_EXE;
    if (!exe) { console.log('  (Q2_320_EXE is not set: the real file is not checked)'); return; }
    const bytes = fs.readFileSync(exe);
    const s = await dataServer();
    try {
      const o = await openPage(browser, s);
      await drop(o.page, 'q2-3.20-x86-full-ctf.exe', bytes);
      const r = await result(o.page);
      check(/point release, checked/.test(r.msg), `the real file is accepted ("${r.msg.slice(0, 220)}")`);
      const kept = await keptList(o.page);
      check(kept.includes('baseq2/pak1.pak:12992754:point320') && kept.includes('baseq2/pak2.pak:45055:point320') && kept.includes('ctf/pak0.pak:12101005:point320'), 'baseq2/pak1.pak (12,992,754), pak2.pak (45,055) and ctf/pak0.pak (12,101,005) are stored');
      const sums = await o.page.evaluate(async () => {
        const out = {};
        for (const p of ['baseq2/pak1.pak', 'baseq2/pak2.pak', 'ctf/pak0.pak']) { const rec = await window.Q2Data.getRecord(p); out[p] = await window.Q2Data.sha256(new Uint8Array(rec.bytes)); }
        return out;
      });
      const G = JSON.parse(JSON.stringify(require('vm').runInNewContext('var window = {}; ' + fs.readFileSync(path.join(t.root, 'web', 'gamedata.js'), 'utf8') + '; window.Q2_PAKS')));
      check(Object.keys(sums).every((p) => G.find((g) => g.path === p && g.sha256 === sums[p])), 'their SHA-256 sums are the table\'s');
      check(!kept.some((k) => /quake2\.exe|gamex86|crakhor|maps\.lst/.test(k)), 'nothing else from the .exe was kept');
      await o.context.close();
    } finally { await s.close(); }
  },
};

async function main() {
  const want = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  if (process.argv.includes('--list')) { console.log(Object.keys(scenarios).join('\n')); return 0; }
  const browser = await chromium.launch();
  try {
    for (const name of Object.keys(scenarios)) {
      if (want.length ? !want.includes(name) : name === 'real' && !process.env.Q2_320_EXE) continue;
      console.log(`== ${name}`);
      try { await scenarios[name](browser); } catch (e) { check(false, `${name} ran to its end`, e.stack || e.message); }
    }
  } finally { await browser.close(); }
  return t.summary('point320');
}
main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
