#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
//
// web/gamedata.js (the Quake II files this page knows by checksum) against everything that states the same facts, so
// that the tables cannot drift (the analogue of doomlegacy-browser tests/web/iwad-table.js):
//   scripts/fetch-test-data.sh        the demo archive's size, MD5 and SHA-256, the demo pak0's MD5
//   doc/020_installation.md           the MD5 sums of the retail and addon paks (the only retail sums documented)
//   doc/browser-port/PLAN.md          the 3.20 point release's size, SHA-256 and the sizes of its three paks
//   web/config.js                     the demo and the point release as the page is told about them
//   src/common/filesystem.c           the server's table of id paks (fs_id_hashes, fs_id_md5, fs_id_names)
// With testdata/ present the demo's pak0 and archive are hashed for real. Retail hashes are never checked against files:
// there are none here, and nothing is invented for them (their SHA-256 stays null in the table).
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const t = require('./lib.js');
const R = t.root;
const read = (f) => fs.readFileSync(path.join(R, f), 'utf8');
const hash = (alg, file) => crypto.createHash(alg).update(fs.readFileSync(file)).digest('hex');

function load(file) {
  const ctx = { window: {} };
  vm.createContext(ctx);
  vm.runInContext(read(file), ctx);
  return ctx.window;
}
const G = load('web/gamedata.js');
const C = load('web/config.js').Q2_CONFIG;
const PAKS = G.Q2_PAKS;
const fetchSh = read('scripts/fetch-test-data.sh');
const install = read('doc/020_installation.md');
const plan = read('doc/browser-port/PLAN.md');
const fsc = read('src/common/filesystem.c');
const check = t.check;

// the table itself
check(PAKS.length >= 7, `the table lists ${PAKS.length} paks`);
check(PAKS.every((p) => /^[a-z0-9]+\/pak\d\.pak$/.test(p.path) && /^[0-9a-f]{32}$/.test(p.md5) && (p.sha256 === null || /^[0-9a-f]{64}$/.test(p.sha256)) && ((p.sha256 === null) === (p.size === null))),
  'every entry has a path, an MD5, and a SHA-256 only together with a size');
check(Object.keys(G.Q2_GAME_DIRS).join() === 'baseq2,ctf,xatrix,rogue', 'the game directories are baseq2, ctf, xatrix, rogue');

// scripts/fetch-test-data.sh
const sh = (name) => (new RegExp(`^${name}="?([^"\\n ]+)`, 'm').exec(fetchSh) || [])[1];
const demo = PAKS.find((p) => p.demo);
check(demo && demo.path === 'baseq2/pak0.pak' && demo.md5 === sh('PAK0_MD5'), `the demo's pak0 MD5 is scripts/fetch-test-data.sh's (${sh('PAK0_MD5')})`);
check(+sh('DEMO_SIZE') === C.data.demo.size && sh('DEMO_SHA256') === C.data.demo.sha256, 'web/config.js names the archive with the size and SHA-256 scripts/fetch-test-data.sh checks');
check(C.data.demo.url === 'q2-314-demo-x86.exe' && !/^[a-z]+:/i.test(C.data.demo.url) && C.data.demo.license === 'license.txt', 'the demo archive is a same-origin path, with its licence beside it');
check(sh('DEMO_URL') && /q2-314-demo-x86\.exe$/.test(sh('DEMO_URL')), 'the build serves the archive under the name fetch-test-data.sh downloads it as');

// doc/020_installation.md
const docs = {};
for (const m of install.matchAll(/\* \*([a-z0-9]+\/pak\d\.pak)\*: `([0-9a-f]{32})`/g)) if (!(m[1] in docs)) docs[m[1]] = m[2];   // the first list is the retail one
for (const p of PAKS.filter((x) => !x.demo)) check(docs[p.path] === p.md5, `${p.path}: MD5 ${p.md5} is doc/020_installation.md's (${docs[p.path]})`);
const demoDoc = (/demo[\s\S]*?\*baseq2\/pak0\.pak\*: `([0-9a-f]{32})`/i.exec(install.slice(install.indexOf('Demo'))) || [])[1];
check(demoDoc === demo.md5, `the demo's pak0 MD5 is doc/020_installation.md's (${demoDoc})`);

// PLAN.md: the 3.20 point release
const P = C.point320;
check(plan.includes(P.sha256) && plan.includes('19,267,584') && P.size === 19267584, 'config.js: the 3.20 .exe has the size and SHA-256 of PLAN.md\'s user decisions');
check(P.sources.length === 2 && /^https:\/\/deponie\.yamagi\.org\/quake2\/idstuff\/q2-3\.20-x86-full-ctf\.exe$/.test(P.sources[0].url) &&
  /^https:\/\/archive\.org\/download\/q2-3\.20-x86-full-ctf_202003\/q2-3\.20-x86-full-ctf\.exe$/.test(P.sources[1].url) && plan.includes(P.sources[0].url) && plan.includes(P.sources[1].url),
  'config.js offers the two sources of PLAN.md (deponie.yamagi.org, archive.org)');
const want320 = { 'baseq2/pak1.pak': 12992754, 'baseq2/pak2.pak': 45055, 'ctf/pak0.pak': 12101005 };
check(G.Q2_POINT320.paks.every((p) => want320[p.path] === p.size && p.entry === p.path) && G.Q2_POINT320.paks.length === 3 &&
  Object.entries(want320).every(([k, v]) => plan.includes(`${k.replace('baseq2/', 'baseq2/')} ${v.toLocaleString('en-US')}`)), 'the three paks taken from the .exe and their sizes are PLAN.md\'s');
check(Object.entries(want320).every(([k, v]) => { const e = PAKS.find((p) => p.path === k); return e && e.size === v && e.sha256; }), 'the table has each of the three with its size and SHA-256');
check(!/https?:\/\/[^'"\s]+\.pak/i.test(read('web/config.js')) && !JSON.stringify(C.data).match(/pak1|pak2|ctf/), 'config.js hosts none of the 3.20 files');

// src/common/filesystem.c: the server's table
const cTable = [...fsc.matchAll(/\{"([^"]+)", (\d+),\s*"([0-9a-f]{64})"\}/g)].map((m) => ({ what: m[1], size: +m[2], sha256: m[3] }));
const hashed = PAKS.filter((p) => p.sha256);
check(cTable.length === hashed.length && hashed.every((p) => cTable.some((c) => c.sha256 === p.sha256 && c.size === p.size)),
  `filesystem.c's fs_id_hashes (${cTable.length}) are exactly the table's hashed paks (${hashed.length})`);
check(cTable.every((c) => hashed.some((p) => c.what.endsWith(p.path))), 'each entry names its path in its comment text');
const cMd5 = [...fsc.matchAll(/\{"([^"]+)", "([0-9a-f]{32})"\}/g)].map((m) => ({ what: m[1], md5: m[2] }));
check(cMd5.length === PAKS.length && PAKS.every((p) => cMd5.some((c) => c.md5 === p.md5 && c.what.endsWith(p.path))),
  `filesystem.c's fs_id_md5 (${cMd5.length}) are exactly the table's MD5 sums (${PAKS.length}), each with its path`);
check(PAKS.filter((p) => p.sha256 === null).every((p) => cMd5.some((c) => c.md5 === p.md5)), 'the retail, xatrix and rogue paks (no SHA-256 documented) are known to the server by their MD5');
const cNames = [...fsc.matchAll(/\{"(baseq2|ctf|xatrix|rogue)", "(pak\d\.pak)"\}/g)].map((m) => `${m[1]}/${m[2]}`);
check(['baseq2/pak0.pak', 'baseq2/pak1.pak', 'baseq2/pak2.pak', 'ctf/pak0.pak', 'xatrix/pak0.pak', 'rogue/pak0.pak'].every((n) => cNames.includes(n)) && cNames.length === 6,
  `filesystem.c's id names are baseq2 pak0-2, ctf, xatrix, rogue pak0 (${cNames.join(' ')})`);
check(PAKS.every((p) => cNames.includes(p.path)), 'every path in the table is one of the names the server refuses to send');

// web/data.js: the content markers that tell an addon's bare pak (CONTENT) are map names the addons' own sources use
// (scripts/fetch-addons.sh's checkouts; skipped without them)
const content = read('web/data.js').slice(read('web/data.js').indexOf('var CONTENT = ['));
const markers = {};
for (const m of content.slice(0, content.indexOf('];')).matchAll(/\['([a-z0-9]+)', \[([^\]]*)\]\]/g)) markers[m[1]] = [...m[2].matchAll(/'maps\/([a-z0-9_]+)\.bsp'/g)].map((x) => x[1]);
check(Object.keys(markers).join() === 'ctf,xatrix,rogue,baseq2' && markers.ctf.length >= 1 && markers.xatrix.length >= 3 && markers.rogue.length >= 3, 'the content markers: ctf, xatrix, rogue (maps) and baseq2');
const addons = path.join(process.env.DEPS_DIR || path.join(R, 'build-deps'), 'addons');
if (fs.existsSync(path.join(addons, 'xatrix', 'src'))) {
  const text = (dir) => {
    let out = '';
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== '.git' && e.name !== 'build' && e.name !== 'release') out += text(f); }
      else if (/\.(c|h|ent|md)$|^CHANGELOG$/.test(e.name)) out += fs.readFileSync(f, 'latin1') + '\n' + e.name + '\n';
    }
    return out;
  };
  for (const g of ['ctf', 'xatrix', 'rogue']) {
    const src = text(path.join(addons, g));
    for (const map of markers[g]) check(new RegExp(`\\b${map}\\b`).test(src), `${g}: the marker map ${map} is named in the addon's own sources or map fixes`);
  }
} else { console.log('  (the addons are not fetched: the markers are not checked against their sources; run scripts/fetch-addons.sh)'); }

// the real demo
const dd = path.join(R, 'testdata');
if (fs.existsSync(path.join(dd, 'q2-314-demo-x86.exe'))) {
  check(hash('sha256', path.join(dd, 'q2-314-demo-x86.exe')) === C.data.demo.sha256 && fs.statSync(path.join(dd, 'q2-314-demo-x86.exe')).size === C.data.demo.size, 'the downloaded demo archive has config.js\'s size and SHA-256');
  const pak = path.join(dd, 'baseq2', 'pak0.pak');
  check(hash('md5', pak) === demo.md5 && hash('sha256', pak) === demo.sha256 && fs.statSync(pak).size === demo.size, 'the demo\'s pak0.pak has the table\'s MD5, SHA-256 and size');
} else { console.log('  (testdata/ is absent: the demo files are not hashed; run scripts/fetch-test-data.sh)'); }
process.exit(t.summary('gamedata-table'));
