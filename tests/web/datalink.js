#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
//
// Game data named by the page address: ?data=URL, repeatable (doc/browser-port/PLAN.md, C11; web/data.js loadLinks). A
// local server (tests/web/data-server.js) serves the build and the files; a second one, on another port, is "another
// site". Every page is opened WITHOUT ?test=1 unless a scenario says so: the parameter works on any deployment.
//
//   node tests/web/datalink.js [scenario ...]        --list
//
//   zip         one zip: unpacked, stored as source 'link', in the data directory, said in words
//   paks        several paks, one relative and one absolute same-origin address
//   cross       another origin, other schemes, a user name, a bad address, too many links: refused in words, nothing requested
//   redirect    a redirect (to another origin, and to the same one) is not followed: the other server sees nothing
//   errors      a 403, a 404, a network error and a file that is too big, in words; the demo is still there and playable
//   bad         a file that is not a pak, a zip, or a zip with no Quake II data in it: refused in words, page usable
//   reload      a reload makes no second GET (one HEAD); a changed file is fetched again; a forgotten one is not fetched
//   placement   a bare pak0.pak, a ctf/pak0.pak in a zip, a mod's pak and a pak0.pak that is nobody's: the upload rules
//   optin       config.js's dataLinks: off, no request at all; on, only under the prefix however the address is written
//   subfolder   a page in /quake2/ and data=../regfiles/QUAKE2.ZIP; paths that leave the prefix refused
//   caps        a chunked body with no Content-Length over the limit; one limit for all links together
//   validators  HEAD 405 falls back to GET; an ETag-only change; a kept file that changed
//   replace     a link never replaces the player's own files; a failed install is undone
//   layout      the zip recommended in data-hosting.md, a ../ entry skipped with a note
//   consent     a zip with a mod's game.wasm: kept, and the page asks before the code runs
//   beside      beside the demo, with ?join=, with the files= test hook
'use strict';
const fs = require('fs');
const path = require('path');
const { chromium } = require('../tools/playwright.js');
const t = require('./lib.js');
const S = require('./standins.js');
const { dataServer } = require('./data-server.js');

const check = t.check;
const UPLOAD_ONLY = "window.Q2_CONFIG = { data: {}, dataLinks: ['/files/'], relay: '', testMode: false };\n";
const NO_OPTIN = "window.Q2_CONFIG = { data: {}, relay: '', testMode: false };\n";
// the build's own config (with the demo), with the opt-in turned on as a private copy would
const WITH_DEMO = fs.readFileSync(path.join(t.BUILD, 'config.js'), 'utf8').replace('dataLinks: []', "dataLinks: ['/files/']");
const INSTALL = S.retailInstall();
const BASE0 = INSTALL['Quake2/baseq2/pak0.pak'];
const PAK1 = INSTALL['Quake2/baseq2/pak1.pak'];
const CTF0 = INSTALL['Quake2/ctf/pak0.pak'];
const MODPAK = S.makePak({ 'models/mymod/thing.md2': 3000 });
const OFFICIAL = fs.readFileSync(path.join(t.BUILD, 'baseq2', 'game.wasm'));
const MOD1 = S.withSection(OFFICIAL, 'yq2-test-mod', 'mymod, version 1');
const sha = S.sha256;
const DEMO_URL = '/q2-314-demo-x86.exe';
const KNOBS = 'test=1&persist=0&audio=dummy&nolock=1';

async function settled(page, timeout) {
  await page.waitForFunction(() => ['ready', 'needdata', 'error'].indexOf(window.q2State) >= 0, null, { timeout: timeout || 120000, polling: 100 });
  return page.evaluate(() => window.q2State);
}
const q = (v) => 'data=' + encodeURIComponent(v);
const kept = (page) => page.evaluate(() => window.Q2Data.list().then((l) => l.map((f) => f.path + ':' + f.source)));
const keptHash = (page, p) => page.evaluate((x) => window.Q2Data.getRecord(x).then((r) => (r ? window.Q2Data.sha256(new Uint8Array(r.bytes)) : null)), p);
const text = (page) => page.evaluate(() => ({ status: document.getElementById('status').textContent, msg: document.getElementById('datamsg').hidden ? '' : document.getElementById('datamsg').textContent, err: document.getElementById('dataerr').hidden ? '' : document.getElementById('dataerr').textContent }));
const fsHash = (page, p) => page.evaluate((x) => { const b = window.q2Test.readFile(x); return b ? window.Q2Data.sha256(b) : null; }, p);

// A page on server s with query; errors collects uncaught page errors.
async function visit(browser, s, query, context) {
  const ctx = context || await browser.newContext({ viewport: { width: 1000, height: 900 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(s.base + (query || ''));
  return { page, context: ctx, errors };
}
const files = () => ({
  '/files/q2.zip': S.makeZip({ 'baseq2/pak0.pak': BASE0, 'baseq2/pak1.pak': PAK1, 'baseq2/readme.txt': Buffer.from('hi') }),
  '/files/pak0.pak': BASE0, '/files/pak1.pak': PAK1, '/files/ctf0/pak0.pak': CTF0,
});

const scenarios = {
  async zip(browser) {
    const s = await dataServer({ config: UPLOAD_ONLY, demo: false, routes: files() });
    try {
      const o = await visit(browser, s, '?' + q('files/q2.zip'));
      check(await settled(o.page) === 'ready', 'one zip given as a relative address: the page is ready, with no ?test=1');
      const k = await kept(o.page);
      check(k.join() === 'baseq2/pak0.pak:link,baseq2/pak1.pak:link', `its two paks are kept, as the link's (${k.join()})`);
      check(await keptHash(o.page, 'baseq2/pak0.pak') === sha(BASE0) && await keptHash(o.page, 'baseq2/pak1.pak') === sha(PAK1), 'byte for byte');
      const x = await text(o.page);
      check(/^Added baseq2\/pak0\.pak, baseq2\/pak1\.pak from a data link \(\/files\/q2\.zip\)\./.test(x.status) && /Added baseq2\/pak0\.pak, baseq2\/pak1\.pak from a data link/.test(x.msg), `a notice says what was added ("${x.status}")`);
      check(await o.page.evaluate(() => !document.getElementById('start').hidden) && !x.err, 'the start button is there, no error');
      check(/from a data link/.test(await o.page.evaluate(() => document.getElementById('datalist').textContent)), 'the panel lists them as from a link');
      check(o.errors.length === 0, 'no page error', o.errors.join());
      // the test hooks give a look into the game's data directory (a link needs none of them)
      const o2 = await visit(browser, s, '?' + KNOBS + '&' + q('files/q2.zip'));
      await settled(o2.page);
      check(await fsHash(o2.page, '/q2/baseq2/pak0.pak') === sha(BASE0) && await fsHash(o2.page, '/q2/baseq2/pak1.pak') === sha(PAK1), 'the files are in the game\'s data directory, byte for byte');
    } finally { await s.close(); }
  },

  async paks(browser) {
    const s = await dataServer({ config: UPLOAD_ONLY, demo: false, routes: files() });
    try {
      const origin = new URL(s.base).origin;
      const o = await visit(browser, s, '?' + q('files/pak0.pak') + '&' + q(origin + '/files/pak1.pak'));
      check(await settled(o.page) === 'ready', 'two paks, one relative and one absolute same-origin address: ready');
      check((await kept(o.page)).join() === 'baseq2/pak0.pak:link,baseq2/pak1.pak:link', 'both kept in baseq2');
      check(s.gets('/files/pak0.pak') === 1 && s.gets('/files/pak1.pak') === 1, 'each fetched once');
      check(/Added baseq2\/pak0\.pak, baseq2\/pak1\.pak from a data link/.test((await text(o.page)).status), 'one notice for both');
      const o2 = await visit(browser, s, '?' + q('./files/../files/pak0.pak#frag'));
      check(await settled(o2.page) === 'ready' && (await kept(o2.page)).join() === 'baseq2/pak0.pak:link', 'a ./ ../ address and a #fragment resolve against the page');
    } finally { await s.close(); }
  },

  async cross(browser) {
    const other = await dataServer({ demo: false, routes: files() });
    const s = await dataServer({ config: UPLOAD_ONLY, demo: false, routes: files() });
    try {
      const otherUrl = new URL(other.base).origin + '/files/pak0.pak';
      const sameHostOtherPort = 'http://localhost:' + new URL(s.base).port + '/files/pak0.pak';
      const cases = [
        ['another origin (another port)', otherUrl, /refused because it points to another site \(127\.0\.0\.1:\d+\)/],
        ['the same port under another host name', sameHostOtherPort, /refused because it points to another site \(localhost:\d+\)/],
        ['a protocol-relative address to another site', '//' + new URL(otherUrl).host + '/files/pak0.pak', /refused because it points to another site/],
        ['https to this host', 'https://127.0.0.1:' + new URL(s.base).port + '/files/pak0.pak', /refused because it points to another site/],
        ['javascript:', 'javascript:alert(1)', /only http and https addresses are used/],
        ['file:', 'file:///etc/passwd', /only http and https addresses are used/],
        ['data:', 'data:text/plain,hello', /only http and https addresses are used/],
        ['a user name in the address', new URL(s.base).origin.replace('//', '//me:pw@') + '/files/pak0.pak', /user name or password/],
        ['no file name', '/files/', /has no file name/],
        ['an empty value', ' ', /is empty/],
      ];
      for (const [what, v, re] of cases) {
        const o = await visit(browser, s, '?' + q(v));
        const st = await settled(o.page);
        const x = await text(o.page);
        check(st === 'needdata' && re.test(x.err) && /data= link/.test(x.err), `${what}: refused in words ("${x.err.slice(0, 160)}")`);
        check(await o.page.evaluate(() => document.getElementById('datapanel').open), '... with the panel open, the page waiting for data');
        await o.context.close();
      }
      check(other.reqs.filter((r) => !/index|config/.test(r)).length === 0 && s.gets('/files/pak0.pak') === 0, `nothing was requested from the other site, nor from this one (${other.reqs.join()} / ${s.reqs.filter((r) => /files/.test(r)).join()})`);
      // a good one beside a bad one: all or nothing
      const o = await visit(browser, s, '?' + q('files/pak0.pak') + '&' + q(otherUrl));
      check(await settled(o.page) === 'needdata' && (await kept(o.page)).length === 0 && s.gets('/files/pak0.pak') === 0, 'a good link beside a refused one: nothing is fetched or kept');
      // the count
      const many = Array.from({ length: 17 }, () => q('files/pak0.pak')).join('&');
      const o3 = await visit(browser, s, '?' + many);
      const e3 = await settled(o3.page) === 'needdata' && (await text(o3.page)).err;
      check(/17 data= links; at most 16 are used/.test(e3) && s.gets('/files/pak0.pak') === 0, `more than 16 links: refused ("${String(e3).slice(0, 100)}")`);
      const o4 = await visit(browser, s, '?' + Array.from({ length: 16 }, () => q('files/pak0.pak')).join('&'));
      check(await settled(o4.page) === 'ready' && s.gets('/files/pak0.pak') === 1, 'sixteen (the same address) are fine, and fetched once');
    } finally { await s.close(); await other.close(); }
  },

  async redirect(browser) {
    const other = await dataServer({ demo: false, routes: files() });
    const s = await dataServer({ config: UPLOAD_ONLY, demo: false, routes: Object.assign(files(), { '/files/redir.pak': Buffer.from('x'), '/files/same.pak': Buffer.from('x') }) });
    try {
      s.mode['/files/redir.pak'] = 'redirect:' + new URL(other.base).origin + '/files/pak0.pak';
      s.mode['/files/same.pak'] = 'redirect:/files/pak0.pak';
      let o = await visit(browser, s, '?' + q('files/redir.pak'));
      let st = await settled(o.page);
      let x = await text(o.page);
      check(st === 'needdata' && /could not be fetched/.test(x.err) && /redirect/.test(x.err), `a redirect to another site is refused in words ("${x.err.slice(0, 200)}")`);
      check(other.reqs.filter((r) => /files/.test(r)).length === 0, 'the other site was never asked');
      check((await kept(o.page)).length === 0, 'nothing kept');
      o = await visit(browser, s, '?' + q('files/same.pak'));
      st = await settled(o.page);
      x = await text(o.page);
      check(st === 'needdata' && /redirect/.test(x.err) && s.gets('/files/pak0.pak') === 0, 'a redirect inside this site is not followed either (the address must be the final one)');
    } finally { await s.close(); await other.close(); }
  },

  async errors(browser) {
    const s = await dataServer({ config: WITH_DEMO, routes: Object.assign(files(), { '/files/forbidden.pak': Buffer.from('x'), '/files/huge.pak': Buffer.from('x') }) });
    try {
      s.mode['/files/forbidden.pak'] = 'status:403';
      const ctx = await browser.newContext({ viewport: { width: 1000, height: 900 } });
      let o = await visit(browser, s, '?' + q('files/forbidden.pak'), ctx);
      check(await settled(o.page) === 'ready', 'a 403: the page carries on with the demo');
      let x = await text(o.page);
      check(/refused by the web server \(403\)/.test(x.err) && /local network/.test(x.err), `... and says so in words ("${x.err.slice(0, 220)}")`);
      check((await kept(o.page)).every((k) => /:demo$/.test(k)), 'only the demo is kept');
      check(/refused by the web server \(403\)/.test(x.status), 'the status line says it too');
      await o.page.close();
      o = await visit(browser, s, '?' + q('files/gone.pak'), ctx);
      check(await settled(o.page) === 'ready', 'a 404: ready with the cached demo');
      x = await text(o.page);
      check(/was not found \(404\)/.test(x.err) && /Check the address/.test(x.err), `... "${x.err.slice(0, 160)}"`);
      await o.page.close();
      // too big: content-length over the cap (a stand-in answer; nothing that large is sent)
      const ctx2 = await browser.newContext({ viewport: { width: 1000, height: 900 } });
      o = await visit(browser, s, '?' + q('files/pak0.pak'), ctx2);
      await settled(o.page);
      await o.page.evaluate(() => {
        const real = window.fetch;
        window.fetch = (u, init) => (/huge\.pak/.test(String(u)) ? Promise.resolve(new Response('x', { status: 200, headers: { 'content-length': String(3 * 1024 * 1024 * 1024) } })) : real(u, init));
      });
      const r = await o.page.evaluate(() => window.Q2Data.loadLinks(['files/huge.pak'], location.href, {}, () => {}, { prefixes: ['/files/'] }).then(() => 'resolved', (e) => e.kind + ': ' + e.message));
      check(/^toobig: The data= link "files\/huge\.pak": huge\.pak is 3072\.0 MB, more than this page takes \(2048\.0 MB\)/.test(r), `a file over the cap is refused before it is read (${r})`);
      const r17 = await o.page.evaluate(() => window.Q2Data.loadLinks(Array.from({ length: 17 }, (_, i) => 'f' + i + '.pak'), location.href, {}, () => {}, { prefixes: ['/files/'] }).then(() => 'resolved', (e) => e.kind));
      check(r17 === 'refused', 'and the count is capped in the library too');
      // network: the connection dies half way through the file
      await o.page.close();
      s.mode['/files/pak1.pak'] = 'truncate';
      o = await visit(browser, s, '?' + q('files/pak1.pak'), ctx2);
      check(await settled(o.page) === 'ready' && /stopped arriving/.test((await text(o.page)).err), `a connection that dies half way: ready (cached demo), the error in words ("${(await text(o.page)).err.slice(0, 120)}")`);
      await ctx2.close();
    } finally { await s.close(); }
  },

  async bad(browser) {
    const s = await dataServer({ routes: Object.assign(files(), {
      '/files/bad.pak': Buffer.from('this is a text file, not a pak'),
      '/files/bad.zip': Buffer.from('PK this is not a zip at all'),
      '/files/nothing.zip': S.makeZip({ 'readme.txt': Buffer.from('hello'), 'docs/a.txt': Buffer.from('b') }),
      '/files/setup.exe': Buffer.from('MZ program'),
      '/files/cut.pak': BASE0.subarray(0, 2000),
    }), config: UPLOAD_ONLY, demo: false });
    try {
      const cases = [
        ['a pak that is not a pak', 'bad.pak', /bad\.pak is not a usable Quake II pak/],
        ['a pak cut off', 'cut.pak', /cut\.pak is not a usable Quake II pak/],
        ['a zip that is not one', 'bad.zip', /not a zip archive/],
        ['a zip with no Quake II data', 'nothing.zip', /None of these .* is Quake II data/],
        ['a program', 'setup.exe', /is a program, not a zip or pak file/],
      ];
      for (const [what, name, re] of cases) {
        const o = await visit(browser, s, '?' + q('files/' + name));
        const st = await settled(o.page);
        const x = await text(o.page);
        check(st === 'needdata' && re.test(x.err) && (await kept(o.page)).length === 0, `${what}: refused in words, nothing kept ("${x.err.slice(0, 170)}")`);
        check(/data= link/.test(x.err), '... and says it is about the link');
        await o.context.close();
      }
      // the page is still usable: the player's own file works afterwards
      const o = await visit(browser, s, '?' + q('files/bad.pak'));
      await settled(o.page);
      const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'q2-datalink-'));
      const f = path.join(dir, 'pak0.pak');
      fs.writeFileSync(f, BASE0);
      try {
        await o.page.setInputFiles('#fileinput', f);
        await o.page.waitForFunction(() => window.q2State === 'ready', null, { timeout: 30000 });
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
      check((await kept(o.page)).join() === 'baseq2/pak0.pak:upload', 'after a bad link the player\'s own upload still works');
      await o.context.close();
    } finally { await s.close(); }
  },

  async reload(browser) {
    const s = await dataServer({ config: UPLOAD_ONLY, demo: false, routes: files() });
    try {
      const q1 = '?' + q('files/q2.zip');
      const o = await visit(browser, s, q1);
      check(await settled(o.page) === 'ready' && s.gets('/files/q2.zip') === 1, 'first visit: one GET');
      await o.page.reload();
      check(await settled(o.page) === 'ready', 'a reload: ready');
      check(s.gets('/files/q2.zip') === 1 && s.reqs.filter((r) => r === 'HEAD /files/q2.zip').length === 1, `... with no second GET, only a HEAD (${s.reqs.filter((r) => /q2\.zip/.test(r)).join()})`);
      const x = await text(o.page);
      check(/already installed/.test(x.status) && !x.err, `... and says it is already installed ("${x.status}")`);
      check((await kept(o.page)).join() === 'baseq2/pak0.pak:link,baseq2/pak1.pak:link', 'the files are still kept');
      await o.page.close();
      // another visit in the same browser profile, from another tab
      const o2 = await visit(browser, s, q1, o.context);
      await settled(o2.page);
      check(s.gets('/files/q2.zip') === 1, 'a new tab: still one GET');
      await o2.page.close();
      // the file changes on the server: fetched again
      s.routes['/files/q2.zip'] = S.makeZip({ 'baseq2/pak0.pak': BASE0, 'baseq2/pak1.pak': S.makePak({ 'maps/q2dm1.bsp': 31000 }) });
      const o3 = await visit(browser, s, q1, o.context);
      await settled(o3.page);
      check(s.gets('/files/q2.zip') === 2 && await keptHash(o3.page, 'baseq2/pak1.pak') === sha(S.makePak({ 'maps/q2dm1.bsp': 31000 })), 'a changed file (another size) is fetched again, and replaces the old one');
      check(/^Added /.test((await text(o3.page)).status), '... and the notice says what was added');
      // a path of the link gone from the browser's copy: fetched again
      await o3.page.evaluate(() => new Promise((res, rej) => {
        const r = indexedDB.open('yq2-data');
        r.onsuccess = () => { const tx = r.result.transaction('files', 'readwrite'); tx.objectStore('files').delete('baseq2/pak1.pak'); tx.oncomplete = () => { r.result.close(); res(); }; tx.onerror = () => rej(tx.error); };
        r.onerror = () => rej(r.error);
      }));
      await o3.page.close();
      const o4 = await visit(browser, s, q1, o.context);
      await settled(o4.page);
      check(s.gets('/files/q2.zip') === 3, 'a file that is gone from the browser\'s copy: the link is fetched again');
      // forget: the page reloads without the link, and does not fetch
      await o4.page.evaluate(() => { document.getElementById('datapanel').open = true; });
      await o4.page.click('#forgetbtn');
      await o4.page.click('#forgetyes');
      await o4.page.waitForFunction(() => window.q2State === 'needdata', null, { timeout: 30000 });
      check(!/data=/.test(o4.page.url()) && s.gets('/files/q2.zip') === 3 && (await kept(o4.page)).length === 0, `"Forget my game data" reloads without the data= link and fetches nothing (${o4.page.url()})`);
      await o.context.close();
    } finally { await s.close(); }
  },

  async placement(browser) {
    const MODOTHER = S.makePak({ 'models/other/x.md2': 2000 });
    const s = await dataServer({ config: UPLOAD_ONLY, demo: false, routes: {
      '/files/pak0.pak': BASE0,
      '/files/ctfpak0.zip': S.makeZip({ 'ctf/pak0.pak': CTF0, 'baseq2/pak0.pak': BASE0 }),
      '/files/ctf/pak0.pak': CTF0,
      '/files/mod/pak0.pak': MODOTHER,
      '/files/mod.zip': S.makeZip({ 'mymod/pak0.pak': MODPAK, 'baseq2/pak0.pak': BASE0 }),
      '/files/pak2.pak': S.makePak({ 'sound/a.wav': 2000 }),
    } });
    try {
      // a bare pak0.pak: where an uploaded one goes (by what it holds: the base game's)
      let o = await visit(browser, s, '?' + q('files/pak0.pak'));
      await settled(o.page);
      check((await kept(o.page)).join() === 'baseq2/pak0.pak:link', 'a bare pak0.pak with the base game in it lands in baseq2');
      // the same visit adds a mod's bare pak0.pak: not kept, baseq2/pak0 untouched
      await o.page.close();
      o = await visit(browser, s, '?' + q('files/pak0.pak') + '&' + q('files/mod/pak0.pak'), o.context);
      await settled(o.page);
      let x = await text(o.page);
      check((await kept(o.page)).join() === 'baseq2/pak0.pak:link' && await keptHash(o.page, 'baseq2/pak0.pak') === sha(BASE0), 'beside it a mod\'s bare pak0.pak is not kept, baseq2/pak0 is unchanged');
      check(/pak0\.pak was not kept: it is not a Quake II pak this page knows/.test(x.status + x.msg), `... in words ("${(x.status).slice(0, 200)}")`);
      await o.context.close();
      // a lone unknown pak0.pak does not become the base game's
      o = await visit(browser, s, '?' + q('files/mod/pak0.pak'));
      check(await settled(o.page) === 'needdata' && (await kept(o.page)).length === 0, 'a lone mod pak0.pak is not made the base game\'s pak0.pak');
      await o.context.close();
      // a bare ctf pak0 (by content), and one in a zip's ctf folder
      o = await visit(browser, s, '?' + q('files/pak0.pak') + '&' + q('files/ctf/pak0.pak'));
      await settled(o.page);
      check((await kept(o.page)).join() === 'baseq2/pak0.pak:link,ctf/pak0.pak:link', 'a bare pak0.pak with the CTF map in it lands in ctf (a second link beside the base one)');
      await o.context.close();
      o = await visit(browser, s, '?' + q('files/ctfpak0.zip'));
      await settled(o.page);
      check((await kept(o.page)).join() === 'baseq2/pak0.pak:link,ctf/pak0.pak:link' && await keptHash(o.page, 'ctf/pak0.pak') === sha(CTF0), 'ctf/pak0.pak inside a zip stays in ctf, baseq2/pak0.pak in baseq2');
      await o.context.close();
      // a mod's pak0 in its own folder in a zip keeps its folder, and never touches baseq2
      o = await visit(browser, s, '?' + q('files/mod.zip'));
      await settled(o.page);
      check((await kept(o.page)).join() === 'baseq2/pak0.pak:link,mymod/pak0.pak:link' && await keptHash(o.page, 'baseq2/pak0.pak') === sha(BASE0), 'mymod/pak0.pak in a zip stays in mymod; baseq2/pak0.pak is the base game\'s');
      await o.context.close();
      // a bare pak2 goes to baseq2 like an upload
      o = await visit(browser, s, '?' + q('files/pak0.pak') + '&' + q('files/pak2.pak'));
      await settled(o.page);
      check((await kept(o.page)).join() === 'baseq2/pak0.pak:link,baseq2/pak2.pak:link', 'a bare pak2.pak goes to baseq2');
      // a link never replaces a pak0.pak the player stored: an upload first, then a link to a different base pak0
      await o.context.close();
      const OTHERBASE = S.makePak({ 'maps/base1.bsp': 71000, 'pics/colormap.pcx': 800 });
      s.routes['/files/pak0.pak'] = OTHERBASE;
      o = await visit(browser, s, '');
      await settled(o.page);
      const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'q2-datalink-'));
      const f = path.join(dir, 'pak0.pak');
      fs.writeFileSync(f, BASE0);
      try {
        await o.page.setInputFiles('#fileinput', f);
        await o.page.waitForFunction(() => window.q2State === 'ready', null, { timeout: 30000 });
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
      await o.page.close();
      o = await visit(browser, s, '?' + q('files/pak0.pak'), o.context);
      await settled(o.page);
      x = await text(o.page);
      check(await keptHash(o.page, 'baseq2/pak0.pak') === sha(BASE0) && (await kept(o.page)).join() === 'baseq2/pak0.pak:upload' && /already stored/.test(x.status + x.msg + x.err),
        `a link does not replace the player's own pak0.pak ("${(x.err || x.status).slice(0, 160)}")`);
      await o.context.close();
    } finally { await s.close(); }
  },

  async optin(browser) {
    // off (no dataLinks, an empty list, only bad entries): the parameter is ignored, nothing is requested
    for (const [what, cfg] of [['no dataLinks in config.js', NO_OPTIN], ['dataLinks: []', "window.Q2_CONFIG = { data: {}, dataLinks: [], relay: '', testMode: false };\n"],
      ['only bad entries', "window.Q2_CONFIG = { data: {}, dataLinks: ['files', '/', '/files', '/a/../b/', '//x/', '/%66/', 5, null], relay: '', testMode: false };\n"]]) {
      const s = await dataServer({ config: cfg, demo: false, routes: files() });
      try {
        const o = await visit(browser, s, '?' + q('files/pak0.pak') + '&' + q('/files/q2.zip'));
        const logs = [];
        o.page.on('console', (m) => logs.push(m.text()));
        await o.page.reload();
        check(await settled(o.page) === 'needdata', `${what}: the data= is ignored, the page asks for files as usual`);
        check(s.reqs.filter((r) => /files/.test(r)).length === 0, `${what}: no request at all for the linked files (${s.reqs.filter((r) => /files/.test(r)).join()})`);
        check(/does not accept data links/.test((await text(o.page)).status), 'a quiet status note says so');
        check(logs.some((l) => /does not accept data links/.test(l)), 'and the console says so once');
        await o.context.close();
      } finally { await s.close(); }
    }
    // on: only under the prefix, however the address is written
    const s = await dataServer({ config: UPLOAD_ONLY, demo: false, routes: Object.assign(files(), { '/other/x.pak': BASE0, '/filesx/pak0.pak': BASE0, '/files2/pak0.pak': BASE0 }) });
    try {
      const outside = ['other/x.pak', '/other/x.pak', '/files/../other/x.pak', '/files/%2e%2e/other/x.pak', '/files/%2E%2E/other/x.pak', '/%66iles/pak0.pak',
        '/files/..%2fother/x.pak', '/files/..%5cother/x.pak', '/filesx/pak0.pak', '/files', '/files2/pak0.pak', '/./other/x.pak', '/files/.%2e/other/x.pak'];
      for (const v of outside) {
        const o = await visit(browser, s, '?' + q(v));
        const st = await settled(o.page);
        const x = await text(o.page);
        check(st === 'needdata' && /this site takes data links only from \/files\//.test(x.err), `${v}: refused, not under /files/ ("${x.err.slice(0, 110)}")`);
        await o.context.close();
      }
      check(s.reqs.filter((r) => /\.pak/.test(r)).length === 0, `none of them was requested (${s.reqs.filter((r) => /\.pak/.test(r)).join()})`);
      const o = await visit(browser, s, '?' + q('/files/./pak0.pak'));
      check(await settled(o.page) === 'ready' && s.gets('/files/pak0.pak') === 1, 'a dot segment that stays inside the prefix is fine');
      await o.context.close();
    } finally { await s.close(); }
  },

  async subfolder(browser) {
    // the page is in a folder (/quake2/), the files in /regfiles/ beside it: the link goes up and over
    const s = await dataServer({ mount: '/quake2', config: "window.Q2_CONFIG = { data: {}, dataLinks: ['/regfiles/'], relay: '', testMode: false };\n", demo: false, routes: {
      '/regfiles/QUAKE2.ZIP': S.makeZip({ 'baseq2/pak0.pak': BASE0, 'baseq2/pak1.pak': PAK1 }),
      '/other/x.zip': S.makeZip({ 'baseq2/pak0.pak': BASE0 }),
      '/quake2/regfiles/QUAKE2.ZIP': S.makeZip({ 'baseq2/pak0.pak': BASE0 }),
    } });
    try {
      check(/\/quake2\/index\.html$/.test(s.base), 'the page is served from /quake2/');
      let o = await visit(browser, s, '?' + q('../regfiles/QUAKE2.ZIP'));
      check(await settled(o.page) === 'ready' && (await kept(o.page)).join() === 'baseq2/pak0.pak:link,baseq2/pak1.pak:link', 'data=../regfiles/QUAKE2.ZIP from /quake2/index.html: installed');
      check(/\(\/regfiles\/QUAKE2\.ZIP\)/.test((await text(o.page)).status), 'the notice names the resolved path');
      await o.context.close();
      for (const v of ['../regfiles/../other/x.zip', '../other/x.zip', 'regfiles/QUAKE2.ZIP', '/quake2/regfiles/QUAKE2.ZIP', '../%72egfiles/QUAKE2.ZIP', '/%72egfiles/QUAKE2.ZIP', '..%2fregfiles/QUAKE2.ZIP', '../regfiles/%2e%2e/other/x.zip']) {
        o = await visit(browser, s, '?' + q(v));
        const st = await settled(o.page);
        const x = await text(o.page);
        check(st === 'needdata' && /this site takes data links only from \/regfiles\//.test(x.err), `${v}: refused (${x.err.slice(0, 90)})`);
        await o.context.close();
      }
      check(s.reqs.filter((r) => /other|quake2\/regfiles/.test(r)).length === 0, `nothing outside the prefix was requested (${s.reqs.filter((r) => /other|quake2\/regfiles/.test(r)).join()})`);
    } finally { await s.close(); }
  },

  async caps(browser) {
    const BIG = Buffer.alloc(3 * 1024 * 1024, 7);
    const s = await dataServer({ config: UPLOAD_ONLY, demo: false, routes: Object.assign(files(), {
      '/files/big.pak': BIG, '/files/a.pak': Buffer.alloc(700000, 1), '/files/b.pak': Buffer.alloc(700000, 2),
    }) });
    try {
      s.mode['/files/big.pak'] = 'chunked';
      const o = await visit(browser, s, '');
      await settled(o.page);
      const run = (vals, limit) => o.page.evaluate(([v, l]) => window.Q2Data.loadLinks(v, location.href, {}, () => {}, { prefixes: ['/files/'], limit: l }).then(() => 'resolved', (e) => e.kind + ': ' + e.message), [vals, limit]);
      let r = await run(['files/big.pak'], 1048576);
      check(/^toobig: The data= link "files\/big\.pak": big\.pak is more than this page takes \(1\.00 MB\)/.test(r), `a chunked body with no Content-Length over the limit is cut off while it arrives (${r})`);
      r = await run(['files/a.pak', 'files/b.pak'], 1048576);
      check(/^toobig: The data= link "files\/b\.pak": b\.pak is 0\.67 MB, more than this page takes \(0\.33 MB\)/.test(r), `the limit is for all links together (${r})`);
      check((await kept(o.page)).length === 0, 'nothing kept');
      // the sum already used up: the next file gets limit 0, not "no limit"
      r = await run(['files/a.pak', 'files/b.pak'], 700000);
      check(/^toobig: .*b\.pak/.test(r), `with nothing left, a further file is refused too (${r})`);
      await o.context.close();
    } finally { await s.close(); }
  },

  async validators(browser) {
    const s = await dataServer({ config: UPLOAD_ONLY, demo: false, routes: files() });
    try {
      // a server that does not answer HEAD (405): the file is fetched with a GET, as when nothing is known
      s.mode['/files/q2.zip'] = 'nohead';
      let o = await visit(browser, s, '?' + q('files/q2.zip'));
      check(await settled(o.page) === 'ready', 'HEAD answered 405: ready');
      await o.page.reload();
      check(await settled(o.page) === 'ready' && s.gets('/files/q2.zip') === 2 && s.reqs.includes('HEAD /files/q2.zip'), 'a reload then falls back to a GET (the file is fetched again)');
      await o.context.close();
      // an ETag that changes while the size does not
      s.etag['/files/pak0.pak'] = '"one"';
      o = await visit(browser, s, '?' + q('files/pak0.pak'));
      await settled(o.page);
      await o.page.reload();
      await settled(o.page);
      check(s.gets('/files/pak0.pak') === 1, 'the same ETag and size: no second GET');
      const other = Buffer.from(BASE0); other[200] ^= 0x55;
      s.routes['/files/pak0.pak'] = other; s.etag['/files/pak0.pak'] = '"two"';
      await o.page.reload();
      await settled(o.page);
      check(s.gets('/files/pak0.pak') === 2 && await keptHash(o.page, 'baseq2/pak0.pak') === sha(other), 'only the ETag changed (same size): fetched again, the new file is kept');
      // a link file changed in the browser's copy by something else: fetched again (its SHA-256 no longer matches)
      await o.page.evaluate(() => new Promise((res, rej) => {
        const r = indexedDB.open('yq2-data');
        r.onsuccess = () => {
          const tx = r.result.transaction('files', 'readwrite'); const st = tx.objectStore('files');
          st.get('baseq2/pak0.pak').onsuccess = (e) => { const rec = e.target.result; new Uint8Array(rec.bytes)[300] ^= 1; rec.sha256 = '0'.repeat(64); st.put(rec); };
          tx.oncomplete = () => { r.result.close(); res(); }; tx.onerror = () => rej(tx.error);
        };
      }));
      await o.page.reload();
      await settled(o.page);
      check(s.gets('/files/pak0.pak') === 3, 'a kept file that no longer matches what was installed: fetched again');
      await o.context.close();
    } finally { await s.close(); }
  },

  async replace(browser) {
    const OTHER = S.makePak({ 'maps/base1.bsp': 71000, 'pics/colormap.pcx': 800 });
    const SMALLA = S.makePak({ 'maps/base1.bsp': 5000, 'pics/colormap.pcx': 500 });
    const SMALLB = S.makePak({ 'maps/base1.bsp': 6000, 'pics/colormap.pcx': 500 });
    const HUGE = S.makePak({ 'maps/q2dm1.bsp': 150000 });
    const s = await dataServer({ config: UPLOAD_ONLY, demo: false, routes: {
      '/files/over.zip': S.makeZip({ 'baseq2/pak0.pak': OTHER, 'baseq2/pak1.pak': PAK1, 'mymod/pak0.pak': MODPAK }),
      '/files/a.zip': S.makeZip({ 'baseq2/pak0.pak': SMALLA }),
      '/files/b.zip': S.makeZip({ 'baseq2/pak0.pak': SMALLB, 'baseq2/pak1.pak': HUGE }),
      '/files/pak1.pak': PAK1,
    } });
    try {
      // a zip with folders does not replace the player's own files
      let o = await visit(browser, s, '');
      await settled(o.page);
      const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'q2-datalink-'));
      fs.writeFileSync(path.join(dir, 'pak0.pak'), BASE0);
      try {
        await o.page.setInputFiles('#fileinput', path.join(dir, 'pak0.pak'));
        await o.page.waitForFunction(() => window.q2State === 'ready', null, { timeout: 30000 });
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
      await o.page.close();
      o = await visit(browser, s, '?' + q('files/over.zip'), o.context);
      await settled(o.page);
      const x = await text(o.page);
      check(await keptHash(o.page, 'baseq2/pak0.pak') === sha(BASE0) && (await kept(o.page)).includes('baseq2/pak0.pak:upload'), 'a zip\'s baseq2/pak0.pak does not replace the player\'s uploaded pak0.pak');
      check((await kept(o.page)).includes('baseq2/pak1.pak:link') && (await kept(o.page)).includes('mymod/pak0.pak:link'), 'the rest of the zip is added');
      check(/baseq2\/pak0\.pak was not kept: you already have a baseq2\/pak0\.pak stored \(from your own files\)/.test(x.status) && /Forget my game data/.test(x.status), `and it says so, naming Forget ("${x.status.slice(0, 260)}")`);
      // now an upload of pak1 would be protected too, and a link's own file may be replaced by a link
      await o.context.close();

      // a link replaces an earlier link's file; a failed install puts it back
      o = await visit(browser, s, '?' + q('files/a.zip'));
      await settled(o.page);
      check(await keptHash(o.page, 'baseq2/pak0.pak') === sha(SMALLA), 'a small pak0 from a link');
      await o.page.close();
      o = await visit(browser, s, '?test=1&idb=quota&audio=dummy&nolock=1&' + q('files/b.zip'), o.context);
      check(await settled(o.page) === 'ready', 'a link that fails for lack of room: the earlier data is still there and the page ready');
      const e = (await text(o.page)).err;
      check(/no room to keep/.test(e) && /Nothing from the data link was kept/.test(e) && !/were kept/.test(e), `the message is accurate ("${e.slice(0, 200)}")`);
      check(await keptHash(o.page, 'baseq2/pak0.pak') === sha(SMALLA) && !(await kept(o.page)).includes('baseq2/pak1.pak:link'), 'the failed install is undone: the earlier link\'s pak0 is back, no pak1');
      await o.context.close();

      // no pak0.pak anywhere (pak1 alone on an upload-only site): nothing stays, and the words are right
      o = await visit(browser, s, '?' + q('files/pak1.pak'));
      check(await settled(o.page) === 'needdata', 'pak1.pak alone: still asks for pak0');
      const e2 = (await text(o.page)).err;
      check(/No pak0\.pak was found/.test(e2) && /Nothing from the data link was kept/.test(e2) && !/were kept/.test(e2), `... in words ("${e2.slice(0, 200)}")`);
      check((await kept(o.page)).length === 0, 'nothing is kept');
      await o.context.close();
    } finally { await s.close(); }
  },

  async layout(browser) {
    // the layout recommended in data-hosting.md: built from the folder above, stored with zip -0
    const BAD = S.makePak({ 'maps/evil.bsp': 3000, 'pics/colormap.pcx': 100 });
    const zip = S.makeZip({
      'baseq2/pak0.pak': BASE0, 'baseq2/pak1.pak': PAK1, 'baseq2/pak2.pak': S.makePak({ 'sound/a.wav': 2000 }),
      'ctf/pak0.pak': CTF0, '../ctf/pak0.pak': BAD,
    }, { store: true });
    const s = await dataServer({ config: UPLOAD_ONLY, demo: false, routes: { '/files/quake2.zip': zip } });
    try {
      const o = await visit(browser, s, '?' + q('files/quake2.zip'));
      check(await settled(o.page) === 'ready', 'the recommended zip: ready');
      check((await kept(o.page)).join() === 'baseq2/pak0.pak:link,baseq2/pak1.pak:link,baseq2/pak2.pak:link,ctf/pak0.pak:link', `all four paks are where they belong (${(await kept(o.page)).join()})`);
      check(await keptHash(o.page, 'ctf/pak0.pak') === sha(CTF0), 'ctf/pak0.pak is the real one, not the ../ctf/pak0.pak entry');
      const x = await text(o.page);
      check(/\.\.\/ctf\/pak0\.pak was skipped: a path with "\.\." in it/.test(x.status), `the ../ entry is skipped with a visible note ("${x.status.slice(-150)}")`);
      await o.context.close();
    } finally { await s.close(); }
  },

  async consent(browser) {
    const s = await dataServer({ config: UPLOAD_ONLY, demo: false, routes: {
      '/files/pak0.pak': BASE0,
      '/files/mymod.zip': S.makeZip({ 'mymod/game.wasm': MOD1, 'mymod/pak0.pak': MODPAK }),
    } });
    try {
      const o = await visit(browser, s, '?' + KNOBS + '&' + q('files/pak0.pak') + '&' + q('files/mymod.zip'));
      check(await settled(o.page) === 'ready', 'a pak0 and a zip with a mod: ready');
      const k = await kept(o.page);
      check(k.includes('mymod/game.wasm:link') && k.includes('mymod/pak0.pak:link'), `the mod's code is kept, as the link's (${k.join()})`);
      check(await fsHash(o.page, '/q2/mymod/game.wasm') === sha(MOD1), 'it is in the data directory, unchanged');
      check(await o.page.evaluate(() => !document.getElementById('consent').open), 'nothing is asked before the game starts');
      await o.page.selectOption('#startgame', 'mymod');
      await o.page.click('#start');
      await o.page.waitForFunction(() => window.q2Mods && window.q2Mods.open && document.getElementById('consent').open, null, { timeout: 15000 });
      const text1 = await o.page.evaluate(() => document.getElementById('consent').textContent.replace(/\s+/g, ' '));
      check(text1.includes('SHA-256 ' + sha(MOD1)) && /not from this site/.test(text1), 'the page asks before the mod\'s code runs, with its SHA-256');
      check(await o.page.evaluate(() => window.q2Starts) === 0, 'and nothing runs while it asks');
      await o.page.click('#consentcancel');
      check(await o.page.evaluate(() => window.q2Starts) === 0 && (await o.page.evaluate(() => window.q2State)) === 'ready', 'Cancel: it does not run');
      await o.context.close();
    } finally { await s.close(); }
  },

  async beside(browser) {
    // the demo, and a link: the link's data is added alongside it
    const s = await dataServer({ config: WITH_DEMO, routes: files() });
    try {
      const ctfzip = S.makeZip({ 'ctf/pak0.pak': CTF0 });
      s.routes['/files/ctf.zip'] = ctfzip;
      let o = await visit(browser, s, '?' + q('files/ctf.zip'));
      check(await settled(o.page) === 'ready', 'demo and a link: ready');
      const core = (l) => l.filter((x) => !/players\/|license/.test(x));
      let k = core(await kept(o.page));
      check(k.join() === 'baseq2/pak0.pak:demo,ctf/pak0.pak:link', `the demo's pak0.pak is there, and the link's ctf/pak0.pak beside it (${k.join()})`);
      check(s.gets(DEMO_URL) === 1, 'the demo came as usual');
      await o.page.reload();
      await settled(o.page);
      check(s.gets(DEMO_URL) === 1 && s.gets('/files/ctf.zip') === 1, 'a reload fetches neither');
      // a link with the same name as the demo's pak0: the demo's may be replaced, as an upload does
      s.routes['/files/pak0.pak'] = BASE0;
      await o.page.close();
      o = await visit(browser, s, '?' + q('files/ctf.zip') + '&' + q('files/pak0.pak'), o.context);
      await settled(o.page);
      k = core(await kept(o.page));
      check(k.join() === 'baseq2/pak0.pak:link,ctf/pak0.pak:link' && s.gets(DEMO_URL) === 1, `a link's base pak0.pak replaces the demo's, as an upload's does (${k.join()})`);
      await o.context.close();
      // ?join= and ?host: the page is built and the data is in; this page has no relay, so the start stays hidden as before
      o = await visit(browser, s, '?join=ABCD&' + q('files/pak1.pak'));
      check(await settled(o.page) === 'ready' && (await kept(o.page)).includes('baseq2/pak1.pak:link'), 'with ?join=: the link\'s data is in, the page is ready');
      await o.context.close();
      o = await visit(browser, s, '?host&' + q('files/pak1.pak'));
      check(await settled(o.page) === 'ready' && (await kept(o.page)).includes('baseq2/pak1.pak:link'), 'with ?host: the same');
      check(o.errors.length === 0, 'no page error', o.errors.join());
      await o.context.close();
    } finally { await s.close(); }
    // the files= test hook stays as it is, and a link works beside it
    const p = await dataServer({ demo: false, routes: files(), config: "window.Q2_CONFIG = { dataLinks: ['/files/'], data: { files: [ { url: 'files/pak0.pak', path: 'baseq2/pak0.pak' } ] }, relay: '', testMode: false };\n" });
    try {
      const o = await visit(browser, p, '?test=1&audio=dummy&nolock=1&files=/files/pak0.pak=baseq2/pak0.pak&' + q('files/q2.zip'));
      check(await settled(o.page) === 'ready', 'files= and data= together: ready');
      check(await fsHash(o.page, '/q2/baseq2/pak0.pak') === sha(BASE0) && await fsHash(o.page, '/q2/baseq2/pak1.pak') === sha(PAK1), 'both are in the data directory');
      check((await kept(o.page)).join() === 'baseq2/pak0.pak:link,baseq2/pak1.pak:link', 'the hook\'s file is not kept; the link\'s files are (a link adding only a pak1 would be refused here: the hook\'s pak0 is not in the store)');
      await o.context.close();
      const o2 = await visit(browser, p, '?test=1&audio=dummy&nolock=1&files=/files/pak0.pak=baseq2/pak0.pak');
      check(await settled(o2.page) === 'ready' && (await kept(o2.page)).length === 0, 'files= alone: as before, nothing kept');
      await o2.context.close();
    } finally { await p.close(); }
  },
};

async function main() {
  const want = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  if (process.argv.includes('--list')) { console.log(Object.keys(scenarios).join('\n')); return 0; }
  if (!fs.existsSync(path.join(t.root, 'testdata', 'q2-314-demo-x86.exe'))) { throw new Error('testdata/q2-314-demo-x86.exe not found: run scripts/fetch-test-data.sh'); }
  const browser = await chromium.launch();
  try {
    for (const name of Object.keys(scenarios)) {
      if (want.length && !want.includes(name)) continue;
      console.log(`== ${name}`);
      try { await scenarios[name](browser); } catch (e) { check(false, `${name} ran to its end`, e.stack || e.message); }
    }
  } finally { await browser.close(); }
  return t.summary('datalink');
}
main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
