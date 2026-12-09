#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
//
// Hosting and joining from the page and the game (doc/browser-port/PLAN.md, C6): the start screen's buttons, invite
// links, the room panel, the game's menus and console, and every failure in plain words. Chromium pages (Playwright;
// never run `playwright install`), q2ded and q2probe through a local vnet relay.
// Adapted from doomlegacy-browser tests/web/lobby.js (the scenarios and the config.js the test server serves); the
// processes and the relay come from tests/web/netplay.js.
//
//   node tests/web/lobby.js --list          # the scenarios
//   node tests/web/lobby.js panel failures  # these, one after the other
//   node tests/web/lobby.js                 # all of them
//
// The pages get the relay as a deployed page does: from config.js, which the test server serves in place of the
// build's (its relay: the test's own relay). What a person does (buttons, keys, links) is done as a person does it; the
// pages' ?test=1 knobs are only persist=0, audio=dummy and nolock=1 (no relay=, no args=), except where a scenario
// says otherwise. Environment: WASM_DIR (another build).
//
// Each check was seen to fail with a throwaway edit that breaks what it guards (doc/browser-port/PLAN.md, C6 notes).
'use strict';
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { serve } = require('../tools/serve.js');
const L = require('./lib.js');
const N = require('./netplay.js');

const check = L.check;
const sleep = N.sleep;
const now = N.now;
const waitFor = N.waitFor;
const KNOBS = 'test=1&persist=0&audio=dummy&nolock=1';
const CA_ACTIVE = N.CA_ACTIVE;

// ---- the page server, with its own config.js ---------------------------------------------------------------------

const configFile = path.join(N.tmpRoot, 'config.js');
// config.js as a site would write it: the relay ('' none) and the demo data.
function writeConfig(relay) {
  fs.writeFileSync(configFile, `window.Q2_CONFIG = { data: { files: [ { url: 'baseq2/pak0.pak', path: 'baseq2/pak0.pak' } ] }, relay: ${JSON.stringify(relay || '')}, testMode: false };\n`);
}

let envState = null;
async function env() {
  if (!envState) {
    if (!fs.existsSync(path.join(L.BUILD, 'quake2.wasm'))) { throw new Error(L.BUILD + '/quake2.wasm not found: run scripts/build-wasm.sh'); }
    if (!fs.existsSync(path.join(L.BUILD, 'lobby.js'))) { throw new Error(L.BUILD + '/lobby.js not found: run scripts/build-wasm.sh'); }
    if (!fs.existsSync(L.PAK0)) { throw new Error(L.PAK0 + ' not found: run scripts/fetch-test-data.sh'); }
    writeConfig('');
    const server = await serve(L.BUILD, { '/config.js': configFile }, 0);
    const port = server.address().port;
    envState = { server, browser: null, base: `http://127.0.0.1:${port}/index.html`, origin: `127.0.0.1:${port}` };
  }
  if (!envState.browser) { envState.browser = await chromium.launch(); }
  return envState;
}
async function closeEnv() {
  if (!envState) { return; }
  if (envState.browser) { try { await envState.browser.close(); } catch (e) { /* gone */ } }
  await new Promise((r) => envState.server.close(r));
  envState = null;
}

// A relay, and config.js naming it. o.extra: more relay arguments.
async function relayFor(extra) {
  const e = await env();
  const relay = await N.startRelay(e.origin, extra);
  writeConfig(relay.ws);
  return relay;
}

// ---- pages -------------------------------------------------------------------------------------------------------

// Opens the page (query: what a person's address has; knobs: the test's own, KNOBS by default) and waits until it
// is ready to start. Returns a page machine (as tests/web/netplay.js's).
async function openPage(name, query, o) {
  o = o || {};
  const e = await env();
  const m = { name, kind: 'page', errors: [], sockets: [] };
  m.context = await e.browser.newContext({ viewport: { width: 1000, height: 900 }, deviceScaleFactor: 1 });
  m.page = await m.context.newPage();
  m.page.on('pageerror', (err) => m.errors.push('pageerror: ' + err.message));
  m.page.on('crash', () => m.errors.push('the page crashed'));
  m.page.on('dialog', (d) => { m.errors.push('dialog: ' + d.message()); d.dismiss().catch(() => {}); });
  m.page.on('websocket', (ws) => m.sockets.push(ws.url()));
  if (o.init) { await m.page.addInitScript(o.init); }
  // (a page busy for good must not stop the test: at most 10 s an answer)
  const ev = (f, a) => Promise.race([m.page.evaluate(f, a).catch(() => null), sleep(10000).then(() => null)]);
  m.ev = ev;
  m.out = async () => (await ev(() => window.q2Out.join('\n'))) || '';
  m.cmd = (text) => ev((t) => { (window.q2Test ? window.q2Test.command(t) : null); }, text);
  m.stats = () => ev(() => window.q2Test && window.q2Test.stats);
  m.net = () => ev(() => window.q2Net);
  m.state = () => ev(() => window.q2State);
  m.waitOut = (re, ms) => waitFor(async () => re.exec(await m.out()), ms);
  m.panel = () => ev(() => {
    const t = (id) => document.getElementById(id).textContent;
    return { hidden: document.getElementById('room').hidden, code: t('roomcode'), link: document.getElementById('roomlink').value,
      count: t('roomcount'), names: t('roomnames'), game: t('roomgame'), role: t('roomrole') };
  });
  m.plain = async () => (await ev(() => { const e = document.getElementById('netsay'); return e.hidden ? '' : e.textContent; })) || '';
  m.msg = async () => (await ev(() => { const e = document.getElementById('onlinemsg'); return e.hidden ? '' : e.textContent; })) || '';
  m.visible = (id) => ev((i) => { const el = document.getElementById(i); return !!el && !el.hidden && !!el.offsetParent; }, id);
  m.close = async () => { try { await m.context.close(); } catch (err) { /* gone */ } };
  const q = [query || '', o.knobs === undefined ? KNOBS : o.knobs].filter(Boolean).join('&');
  await m.page.goto((o.url || e.base) + (q ? (/\?/.test(o.url || '') ? '&' : '?') + q : ''));
  await L.waitState(m.page, ['ready', 'error'], 120000);
  return m;
}

// The panel's room code once the panel shows one.
async function panelCode(m, ms) {
  const p = await waitFor(async () => { const x = await m.panel(); return x && !x.hidden && /^[A-Z2-9]{6}$/.test(x.code) ? x : null; }, ms || 45000);
  return p ? p.code : '';
}
async function waitActive(m, ms) { return N.waitActive(m, ms); }
// The value of a cvar as the game prints it ("deathmatch" is "1")
async function cvar(m, name) {
  const before = (await m.out()).length;
  await m.cmd(name);
  const r = await waitFor(async () => new RegExp(`^"${name}" is "([^"]*)"`, 'm').exec((await m.out()).slice(before)), 5000);
  return r ? r[1] : null;
}
async function typeName(m, name) { await m.page.fill('#playername', name); await m.page.dispatchEvent('#playername', 'change'); }
// The game takes no clicks on hidden controls: the button must be visible and enabled.
async function click(m, sel) { await m.page.click(sel, { timeout: 10000 }); }

// Keyboard only: Tab until the element has the focus (at most 25 presses).
async function tabTo(m, id) {
  for (let i = 0; i < 25; i++) {
    if (await m.ev(() => document.activeElement && document.activeElement.id) === id) { return true; }
    await m.page.keyboard.press('Tab');
  }
  return false;
}

// A page that hosts with the start screen's choices (o: {mode, map, most, name}); returns its room code.
async function hostPage(name, o) {
  o = o || {};
  const m = await openPage(name, o.query || '');
  await typeName(m, name);
  if (o.mode) { await m.page.selectOption('#hostmode', o.mode); }
  if (o.map) { await m.page.selectOption('#hostmap', o.map); }
  if (o.most) { await m.page.selectOption('#hostmax', String(o.most)); }
  await click(m, '#hostbtn');
  m.code = await panelCode(m);
  return m;
}
// A page that joins with the start screen's code field.
async function joinPage(name, code, o) {
  o = o || {};
  const m = await openPage(name, o.query || '');
  await typeName(m, name);
  await m.page.fill('#codefield', code);
  await click(m, '#joinbtn');
  if (o.wait !== false) {
    m.active = await waitActive(m, 45000);
    if (!m.active) { console.log(`  ${name} is not in the game; its output ends:\n` + (await m.out()).slice(-1500)); }
  }
  return m;
}

// The panel lists exactly these names (in any order) and says "n of max".
async function panelShows(m, names, max, ms) {
  return waitFor(async () => {
    const p = await m.panel();
    if (!p || p.hidden) { return null; }
    const got = p.names.split(',').map((s) => s.trim()).filter(Boolean).sort();
    const want = names.slice().sort();
    return got.join(',') === want.join(',') && p.count.startsWith(`Players: ${names.length} of ${max}`) ? p : null;
  }, ms || 15000);
}

async function faults(m) {
  const list = await N.faults(m);
  // the game's own error lines for a refused or ended network game are expected; page errors are not
  return list;
}
async function checkNoFaults(list) {
  for (const m of list) {
    if (!m) { continue; }
    const f = await faults(m);
    check(f.length === 0, `${m.name}: no fault in its output or page`, f.join('; ').slice(0, 300));
  }
}

// Presses keys in the game (the canvas has the focus): a key is held long enough for the game's polling to see it.
async function keys(m, list, gap) {
  await m.page.focus('#canvas');
  for (const k of list) { await L.tap(m.page, k, 80); await sleep(gap || 250); }
}

// ---- scenarios ---------------------------------------------------------------------------------------------------

// Watches the room panel and the line under the picture (#net): a change that shows a room code while the game's own
// player is not in the game (window.q2Test.stats.clState) is recorded in window.__early.
const EARLY_WATCH = `(function () {
  window.__early = { changes: 0, loading: 0, early: [] };
  document.addEventListener('DOMContentLoaded', function () {
    var room = document.getElementById('room'), net = document.getElementById('net');
    new MutationObserver(function () {
      var s = window.q2Test && window.q2Test.stats, st = window.q2Net && window.q2Net.status;
      var cl = s ? s.clState : 0;
      var shown = (!room.hidden && document.getElementById('roomcode').textContent) || (/[A-Z2-9]{6}/.test(net.textContent) ? net.textContent : '');
      window.__early.changes++;
      if (st && st.host && st.host.state === 'ready' && cl !== ${CA_ACTIVE}) { window.__early.loading++; }
      if (shown && cl !== ${CA_ACTIVE}) { window.__early.early.push(cl + ': ' + shown); }
    }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden'] });
  });
})();`;

// A page opened with ?host shows the code and the link only once the host's own player is in the game; a second page
// opened with the link read from the panel joins.
async function pageHostLink() {
  const relay = await relayFor();
  let host = null, joiner = null;
  try {
    // Every change of the panel and of the line under the picture is checked against the game's state when it
    // happened (window.q2Test.stats is updated after every frame): no code before the host's own player is in.
    host = await openPage('Alice', 'host', { init: EARLY_WATCH });
    check((await host.ev(() => document.getElementById('start').textContent)) === 'Click to host a game', 'with ?host the start button says "Click to host a game"');
    await typeName(host, 'Alice');
    await click(host, '#start');
    const code = await panelCode(host);
    check(!!code, `the host's panel shows the room code (${code || 'none'})`);
    if (!code) { console.log((await host.out()).slice(-1500)); return; }
    const seen = await host.ev(() => window.__early);
    check(seen && seen.changes > 0 && seen.loading > 0 && seen.early.length === 0,
      `nothing on the page gave the code out before the host's own player was in the game (${seen && seen.changes} changes, ${seen && seen.loading} while it loaded)`, seen && seen.early.slice(0, 2).join(' '));
    const out = (await host.out()).split('\n');
    const said = out.findIndex((l) => new RegExp(`^Your room code is ${code}: others join with it`).test(l));
    const entered = out.findIndex((l) => /^Alice entered the game$/.test(l));
    check(said >= 0 && entered >= 0 && said > entered, `the game announces the code after "Alice entered the game" (lines ${entered}, ${said})`);
    const p = await host.panel();
    check(p.link === `${(await env()).base}?join=${code}`, `the invite link is this page's address and ?join=CODE, nothing else (${p.link})`);
    check(/^You are hosting/.test(p.role) && /^Players: 1 of 4:$/.test(p.count) && p.names === 'Alice', `the panel: hosting, "${p.count} ${p.names}"`);
    await click(host, '#copylink');
    const copied = await waitFor(() => host.ev(() => window.q2Copied), 5000);
    check(copied === p.link, `Copy invite link copies the link (${copied})`);
    // the second page uses the link as it is
    joiner = await openPage('Bob', '', { url: p.link });
    check((await joiner.ev(() => document.getElementById('start').textContent)) === `Click to join room ${code}`, 'the invite link\'s page says "Click to join room CODE"');
    check((await joiner.ev(() => document.getElementById('codefield').value)) === code, 'and has the code in its field');
    await typeName(joiner, 'Bob');
    await click(joiner, '#start');
    check(!!(await waitActive(joiner)), 'the page opened with the invite link is in the game');
    check(!!(await panelShows(host, ['Alice', 'Bob'], 4)), 'the host\'s panel: 2 of 4, Alice and Bob');
    const jp = await panelShows(joiner, ['Alice', 'Bob'], 4);
    check(!!jp && jp.code === code && /^You joined/.test(jp.role), `the joiner's panel: the same room and players (${jp && jp.code})`);
    check(!!(await host.waitOut(/^Bob entered the game$/m, 10000)), 'the host says "Bob entered the game"');
    await checkNoFaults([host, joiner]);
  } finally {
    await N.closeAll([joiner, host]);
    await relay.stop();
  }
}

// Host and join with the keyboard only; a pasted invite link works in the code field; a bad code is refused.
async function buttons() {
  const relay = await relayFor();
  let host = null, joiner = null;
  try {
    host = await openPage('Carol', '');
    check(await tabTo(host, 'playername'), 'Tab reaches the name field');
    await host.page.keyboard.type('Carol');
    check(await tabTo(host, 'hostbtn'), 'Tab reaches "Host an online game"');
    await host.page.keyboard.press('Enter');
    const code = await panelCode(host);
    check(!!code, `Enter on "Host an online game" hosts a room (${code || 'none'})`);
    if (!code) { return; }
    joiner = await openPage('Dave', '');
    check(await tabTo(joiner, 'codefield'), 'Tab reaches the code field');
    await joiner.page.keyboard.type('ABC1O0');
    await joiner.page.keyboard.press('Enter');
    await sleep(500);
    const msg = await joiner.msg();
    check(/is not a room code/.test(msg) && (await joiner.state()) === 'ready', `a bad code is refused with words, and nothing starts ("${msg}")`);
    // paste the invite link (select all, then insert the text as a paste does)
    await joiner.page.keyboard.press('Control+A');
    await joiner.page.keyboard.insertText(`${(await env()).base}?join=${code.toLowerCase()}`);
    await joiner.page.keyboard.press('Enter');
    check(!!(await waitActive(joiner)), 'Enter in the code field with a pasted invite link (lower case) joins');
    check(!!(await panelShows(host, ['Carol', 'Player'], 4)), 'the host\'s panel lists both players (the joiner kept the game\'s default name)');
    await checkNoFaults([host, joiner]);
  } finally {
    await N.closeAll([joiner, host]);
    await relay.stop();
  }
}

// The start screen's choices reach the server: mode, map and the most players.
async function hostOptions() {
  const relay = await relayFor();
  let host = null, joiner = null;
  try {
    const maps = [];
    host = await openPage('Erin', '');
    const opts = await host.ev(() => ({
      maps: Array.from(document.querySelectorAll('#hostmap option')).map((o) => o.value),
      games: Array.from(document.querySelectorAll('#hostgame option')).map((o) => o.value),
    }));
    maps.push(...opts.maps);
    check(opts.games.join() === 'baseq2' && opts.maps.join() === 'demo1,demo2,demo3', `the choices come from the data: games ${opts.games}, maps ${opts.maps}`);
    await host.page.selectOption('#hostmode', 'coop');
    const most = await host.ev(() => Array.from(document.querySelectorAll('#hostmax option')).map((o) => o.value).join());
    check(most === '2,3,4', `co-op offers 2 to 4 players (${most})`);
    await typeName(host, 'Erin');
    await host.page.selectOption('#hostmap', 'demo2');
    await host.page.selectOption('#hostmax', '3');
    await click(host, '#hostbtn');
    const code = await panelCode(host);
    check(!!code, `the host has a room (${code})`);
    const got = { deathmatch: await cvar(host, 'deathmatch'), coop: await cvar(host, 'coop'), maxclients: await cvar(host, 'maxclients'), mapname: await cvar(host, 'mapname') };
    check(got.deathmatch === '0' && got.coop === '1' && got.maxclients === '3' && got.mapname === 'demo2', `the server's cvars: ${JSON.stringify(got)}`);
    const p = await host.panel();
    check(/^Players: 1 of 3:$/.test(p.count) && /map demo2, co-op/.test(p.game), `the panel says so: "${p.count}" "${p.game}"`);
    joiner = await joinPage('Frank', code);
    check(!!joiner.active, 'a joiner is in the game');
    const jp = await panelShows(joiner, ['Erin', 'Frank'], 3);
    check(!!jp && /map demo2/.test(jp.game), `the joiner plays the same map (${jp && jp.game})`);
    await checkNoFaults([host, joiner]);
    await N.closeAll([joiner, host]);
    joiner = null;
    // deathmatch, another map, 6 players
    host = await hostPage('Gina', { mode: 'dm', map: 'demo3', most: 6 });
    const got2 = { deathmatch: await cvar(host, 'deathmatch'), coop: await cvar(host, 'coop'), maxclients: await cvar(host, 'maxclients'), mapname: await cvar(host, 'mapname') };
    check(!!host.code && got2.deathmatch === '1' && got2.coop === '0' && got2.maxclients === '6' && got2.mapname === 'demo3', `deathmatch, demo3, 6: ${JSON.stringify(got2)}`);
    await checkNoFaults([host]);
  } finally {
    await N.closeAll([joiner, host]);
    await relay.stop();
  }
}

// The game's own Start Network Server, driven by keys, hosts a room; q2probe joins it.
async function menuHost() {
  const relay = await relayFor();
  let host = null;
  try {
    host = await openPage('Hank', '');
    await typeName(host, 'Hank');
    await click(host, '#start');
    await L.waitState(host.page, 'running', 30000);
    await host.waitOut(/Yamagi Quake II Initialized/, 20000);
    await sleep(1500);
    // Escape: the main menu (game, multiplayer, ...); multiplayer; start network server; up to "begin"
    await keys(host, ['Escape', 'ArrowDown', 'Enter', 'ArrowDown', 'Enter'], 400);
    await sleep(500);
    await keys(host, ['ArrowUp', 'Enter'], 400);
    const code = await panelCode(host, 45000);
    check(!!code, `Start Network Server, then begin, made a room; the panel shows its code (${code || 'none'})`);
    if (!code) { console.log((await host.out()).slice(-1500)); return; }
    check(new RegExp(`^Your room code is ${code}:`, 'm').test(await host.out()), 'the game says the room code once the host is in the game');
    const p = N.runProbe(['--relay', relay.udp, '--timeout', '20', '--connect', 'room:' + code], 30000);
    check(/^probe: client_connect$/m.test(p.out), 'q2probe (native) joined the menu-made room and connected');
    check(!!(await host.waitOut(/^q2probe connected$/m, 5000)), 'the host saw q2probe connect');
    await checkNoFaults([host]);
  } finally {
    await N.closeAll([host]);
    await relay.stop();
  }
}

// The game's own Join Server menu: the room code typed into its field joins a running host.
async function menuJoin() {
  const relay = await relayFor();
  let host = null, joiner = null;
  try {
    host = await hostPage('Ivy', {});
    check(!!host.code, `a page hosts (${host.code})`);
    joiner = await openPage('Jack', '');
    await typeName(joiner, 'Jack');
    await click(joiner, '#start');
    await L.waitState(joiner.page, 'running', 30000);
    await joiner.waitOut(/Yamagi Quake II Initialized/, 20000);
    await sleep(1500);
    // main menu, multiplayer, join network server (its first entry): the room code field
    await keys(joiner, ['Escape', 'ArrowDown', 'Enter', 'Enter'], 400);
    await sleep(300);
    await joiner.page.keyboard.type(host.code.toLowerCase(), { delay: 60 });
    await keys(joiner, ['Enter']);
    check(!!(await waitActive(joiner)), 'the code typed into Join Server\'s field joined the game');
    check(!!(await panelShows(host, ['Ivy', 'Jack'], 4)), 'the host\'s panel lists Jack');
    await checkNoFaults([host, joiner]);
  } finally {
    await N.closeAll([joiner, host]);
    await relay.stop();
  }
}

// "connect CODE" typed into the game's console joins (a bare code in the browser).
async function consoleConnect() {
  const relay = await relayFor();
  let host = null, joiner = null;
  try {
    host = await hostPage('Kim', {});
    joiner = await openPage('Lee', '');
    await typeName(joiner, 'Lee');
    await click(joiner, '#start');
    await L.waitState(joiner.page, 'running', 30000);
    await joiner.waitOut(/Yamagi Quake II Initialized/, 20000);
    await sleep(1000);
    await joiner.page.focus('#canvas');
    const at = await L.command(joiner.page, 'connect ' + host.code.toLowerCase());
    check(at >= 0, 'the console took "connect code"');
    check(!!(await waitActive(joiner)), 'connect CODE (a bare code, lower case) joined the game');
    check(!!(await panelShows(joiner, ['Kim', 'Lee'], 4)), 'the joiner\'s panel shows the room and both players');
    await checkNoFaults([host, joiner]);
  } finally {
    await N.closeAll([joiner, host]);
    await relay.stop();
  }
}

// The panel follows a join and a leave; Leave game goes back to the start screen; a second game in the same page.
async function panel() {
  const relay = await relayFor();
  let host = null, a = null, b = null;
  try {
    host = await hostPage('Max', { most: 4 });
    check(!!host.code, `a page hosts (${host.code})`);
    a = await joinPage('Ned', host.code);
    check(!!(await panelShows(host, ['Max', 'Ned'], 4)), 'the host\'s panel: 2 of 4, Max and Ned');
    b = await joinPage('Oda', host.code);
    check(!!(await panelShows(host, ['Max', 'Ned', 'Oda'], 4)), 'Oda joins: 3 of 4, Max, Ned and Oda');
    check(!!(await panelShows(a, ['Max', 'Ned', 'Oda'], 4)), 'Ned\'s panel follows too');
    await click(b, '#leavebtn');
    check(!!(await panelShows(host, ['Max', 'Ned'], 4)), 'Oda leaves: the host\'s panel is back to 2, Max and Ned');
    check(!!(await panelShows(a, ['Max', 'Ned'], 4)), '... and so is Ned\'s');
    const bs = await b.ev(() => ({ overlay: !document.getElementById('overlay').hidden, host: !document.getElementById('hostbtn').hidden && !!document.getElementById('hostbtn').offsetParent, panel: !document.getElementById('room').hidden, msg: document.getElementById('onlinemsg').textContent }));
    check(bs.overlay && bs.host && !bs.panel && /You left the game/.test(bs.msg), `Leave game shows the start screen (${JSON.stringify(bs)})`);
    // a second game in the same page: join again with the code field
    await b.page.fill('#codefield', host.code);
    await click(b, '#joinbtn');
    const again = await waitFor(async () => { const s = await b.stats(); const p = await b.panel(); return s && s.clState === CA_ACTIVE && p && !p.hidden; }, 30000);
    check(!!again, 'Oda joins again from the same page');
    if (!again) { console.log(JSON.stringify(await b.stats()), JSON.stringify(await b.panel()), JSON.stringify(await b.net()), (await b.out()).slice(-1500)); }
    check(!!(await panelShows(host, ['Max', 'Ned', 'Oda'], 4)), 'the host\'s panel: 3 again');
    // the host leaves: the joiners are told, the host's page shows its start screen; it hosts a second room
    await click(host, '#leavebtn');
    const pa = await waitFor(async () => { const t = await a.plain(); return /The host ended the game/.test(t) ? t : null; }, 15000);
    check(!!pa, `the host left: Ned's page says "${pa}"`);
    const hs = await host.ev(() => !document.getElementById('overlay').hidden && document.getElementById('room').hidden);
    check(hs, 'the host\'s page shows its start screen');
    await host.page.selectOption('#hostmap', 'demo2');
    await click(host, '#hostbtn');
    const code2 = await waitFor(async () => { const p = await host.panel(); return p && !p.hidden && p.code !== host.code && /^[A-Z2-9]{6}$/.test(p.code) ? p.code : null; }, 45000);
    check(!!code2, `the same page hosts a second room (${code2} after ${host.code})`);
    check((await cvar(host, 'mapname')) === 'demo2' && (await cvar(host, 'deathmatch')) === '1', 'the second game has the new choices (demo2, deathmatch)');
    if (code2) {
      await a.page.fill('#codefield', code2);
      await click(a, '#joinbtn');
      check(!!(await panelShows(host, ['Max', 'Ned'], 4, 30000)), 'Ned joins the second room from the same page');
    }
    await checkNoFaults([host, a, b]);
  } finally {
    await N.closeAll([b, a, host]);
    await relay.stop();
  }
}

// Every failure: its plain words on the page, and the game's own line.
async function failures() {
  let relay = await relayFor();
  const pages = [];
  const page = async (p) => { pages.push(p); return p; };
  const timed = async (what, m, re, ms) => {
    const t0 = now();
    const t = await waitFor(async () => { const x = await m.plain(); return re.test(x) ? x : null; }, ms);
    check(!!t, `${what}: the page says "${t || await m.plain()}" (${((now() - t0) / 1000).toFixed(1)} s, at most ${ms / 1000})`);
    return t;
  };
  try {
    // no such room
    let m = await page(await joinPage('P1', 'ABCDEF', { wait: false }));
    await timed('no such room', m, /There is no room with that code/, 10000);
    check(/^Can't join room ABCDEF on relay .*: no such room/m.test(await m.out()), 'no such room: the game says so on its console');
    check(await m.ev(() => !document.getElementById('overlay').hidden && !!document.getElementById('joinbtn').offsetParent), 'no such room: the start screen is back, to try again');
    // a bad code typed into the game's console, on the same page
    await m.page.click('#backtogame');
    await m.page.focus('#canvas');
    await L.command(m.page, 'connect room:ABC1OO');
    check(!!(await m.waitOut(/^room:ABC1OO is not a room address: the code is 6 letters and digits/m, 5000)), 'a bad code in the game: its console says it is not a room code');
    await m.close();

    // the host's game is full (maxclients 2), kicked, the pak refusal, the host leaves
    const host = await page(await hostPage('Host', { most: 2 }));
    const a = await page(await joinPage('Anna', host.code));
    check(!!a.active, 'a first player joins a game for 2');
    const b = await page(await joinPage('Ben', host.code, { wait: false }));
    await timed('the game is full', b, /The game is full/, 15000);
    check(/^Server is full\.$/m.test(await b.out()), 'the game is full: the game\'s own words are on its console');
    // a joiner asks the host for a file from its pak: never sent
    await a.cmd('cmd download models/items/armor/body/tris.md2');
    check(!!(await host.waitOut(/^Not sending models\/items\/armor\/body\/tris\.md2 to Anna: it is in a pak/m, 5000)), 'a file from a pak is never sent: the host refuses it');
    check(!!(await a.waitOut(/^Server does not have this file\.$/m, 5000)), '... and the joiner is told it does not have it');
    await host.cmd('kick Anna');
    await timed('kicked', a, /The host removed you from the game/, 15000);
    check(/You were kicked from the game/.test(await a.out()), 'kicked: the game\'s own words are on its console');
    // Ben again (a free slot now: Anna's place is the host's for 2 s more, zombietime), then the host leaves
    await sleep(2500);
    await b.page.fill('#codefield', host.code);
    await click(b, '#joinbtn');
    check(!!(await waitActive(b, 30000)), 'Ben joins once a slot is free');
    await click(host, '#leavebtn');
    await timed('the host left', b, /The host ended the game/, 10000);
    check(/Server was killed/.test(await b.out()), 'the host left: the game\'s own words are on its console');
    await N.closeAll([host, a, b]);

    // the host's tab closes: the joiner's page says the host stopped answering
    const h2 = await page(await hostPage('Host2', {}));
    const c = await page(await joinPage('Cleo', h2.code));
    await h2.close();
    const t0 = now();
    const sa = await waitFor(async () => { const n = await c.net(); return n && /The host stopped answering/.test(n.text) ? n.text : null; }, 15000);
    check(!!sa, `the host's tab closed: the joiner's page says "${sa}" (${((now() - t0) / 1000).toFixed(1)} s, at most 15)`);
    await c.close();

    // the room is full (a relay with rooms of 2)
    await relay.stop();
    relay = await relayFor(['-max-members', '2']);
    const h3 = await page(await hostPage('Host3', {}));
    const fillerBg = require('child_process').spawn(N.PROBE, ['--relay', relay.udp, '--timeout', '20', '--join-only', '--hold', '20000', 'room:' + h3.code], { stdio: 'ignore', detached: true });
    N.track(fillerBg);
    await sleep(1500);
    const d = await page(await joinPage('Dora', h3.code, { wait: false }));
    await timed('the room is full', d, /The room is full/, 10000);
    check(/room is full/.test(await d.out()), 'the room is full: the game\'s own words are on its console');
    await N.stopChild(fillerBg);
    await N.closeAll([h3, d]);
    await relay.stop();
    // the relay is lost during a game
    relay = await relayFor();
    const h5 = await page(await hostPage('Host5', {}));
    const e2 = await page(await joinPage('Emil', h5.code));
    check(!!e2.active, 'a player joins a room');
    await relay.stop();
    await timed('the relay is lost (joiner)', e2, /The connection to the relay was lost/, 30000);
    await timed('the relay is lost (host)', h5, /relay|connection/i, 30000);
    await N.closeAll([h5, e2]);

    // the relay can't be reached: config.js names a relay nobody answers on
    writeConfig(relay.ws);
    const h4 = await page(await openPage('Host4', ''));
    await click(h4, '#hostbtn');
    await timed('relay unreachable (host)', h4, /The relay cannot be reached.*tries again/, 20000);
    const f = await page(await joinPage('Fay', 'ABCDEF', { wait: false }));
    await timed('relay unreachable (joiner)', f, /The relay cannot be reached/, 20000);
    await N.closeAll([h4, f]);

    // another game version: a host (q2probe) that answers a connect with another protocol
    relay = await relayFor();
    const fake = require('child_process').spawn(N.PROBE, ['--relay', relay.udp, '--timeout', '40', '--fake-host', 'Server is protocol version 35.'], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    N.track(fake);
    let fo = '';
    fake.stdout.on('data', (x) => { fo += x; });
    const fc = await waitFor(async () => (/^Room code: ([A-Z2-9]{6})$/m.exec(fo) || [])[1], 15000);
    check(!!fc, `a host of another version is up (q2probe --fake-host, room ${fc})`);
    const g = await page(await joinPage('Gus', fc || 'ABCDEF', { wait: false }));
    await timed('another game version', g, /different version of the game/, 15000);
    check(/^Server is protocol version 35\.$/m.test(await g.out()), 'another version: the game\'s own words are on its console');
    await N.stopChild(fake);
    await g.close();

    // the host plays a game this page has no data for (q2ded with game xatrix)
    const data = path.join(N.tmpRoot, 'xdata');
    fs.mkdirSync(path.join(data, 'xatrix'), { recursive: true });
    if (!fs.existsSync(path.join(data, 'baseq2'))) { fs.symlinkSync(path.join(N.DATA, 'baseq2'), path.join(data, 'baseq2')); }
    const srv = N.startQ2ded('q2ded', relay, ['+set', 'game', 'xatrix', '+set', 'maxclients', '4', '+set', 'deathmatch', '1', '+map', 'demo1'], { datadir: data });
    const sc = await N.roomCode(srv, 30000);
    check(!!sc, `q2ded hosts game xatrix (room ${sc})`);
    // q2ded is on a port of its own (not 27910), which a bare code does not reach: the console's connect, with it
    const x = await page(await openPage('Xena', ''));
    await click(x, '#start');
    await x.waitOut(/Yamagi Quake II Initialized/, 20000);
    await sleep(500);
    await x.page.focus('#canvas');
    await L.command(x.page, `connect room:${sc}/10.0.0.1:${srv.port}`);
    await timed('no data for the host\'s game', x, /The host plays The Reckoning, and this page has no game data for it/, 20000);
    check(/The host plays xatrix: this page has no game data for it/.test(await x.out()), 'no data: the game says so on its console');
    check(!/^Downloading /m.test(await x.out()), 'no data: nothing was asked for download');
    await srv.close();
    await x.close();
  } finally {
    await N.closeAll(pages);
    await relay.stop();
  }
}

// No relay in config.js: no buttons; ?host and ?join start nothing; a relay in the link chooses nothing.
async function noRelay() {
  const e = await env();
  const relay = await N.startRelay(e.origin);
  writeConfig('');
  const pages = [];
  try {
    let m = await openPage('n1', '', { knobs: '' });
    pages.push(m);
    check(!(await m.visible('online')) && !(await m.visible('hostbtn')), 'no relay: no Host or Join on the start screen');
    check(await m.visible('start'), 'no relay: "Click to start" (single player) is there');
    for (const q of ['host', 'join=ABCDEF', `join=ABCDEF&relay=${encodeURIComponent(relay.ws)}`, `host&relay=${encodeURIComponent(relay.ws)}`]) {
      m = await openPage('n', q, { knobs: '' });
      pages.push(m);
      const s = await m.ev(() => ({ start: !document.getElementById('start').hidden, msg: document.getElementById('onlinemsg').textContent, plain: !document.getElementById('plainlink').hidden }));
      check(!s.start && /no relay set up/.test(s.msg) && s.plain, `?${q.replace(/relay=[^&]*/, 'relay=URL')}: says there is no online play, offers the plain page, starts nothing`, JSON.stringify(s));
      await sleep(500);
      check(m.sockets.length === 0, `?${q.replace(/relay=[^&]*/, 'relay=URL')}: the page opened no WebSocket`, m.sockets.join());
    }
    // the game: connect to a room says there is no relay
    m = await openPage('n2', '');
    pages.push(m);
    await click(m, '#start');
    await m.waitOut(/Yamagi Quake II Initialized/, 20000);
    await sleep(500);
    await m.page.focus('#canvas');
    await L.command(m.page, 'connect ABCDEF');
    check(!!(await m.waitOut(/^Can't reach room:ABCDEF: this page has no relay configured/m, 5000)), 'no relay: "connect CODE" in the game says the page has no relay');
    // config.js names a relay: ?test=1&relay= cannot change it
    const other = 'ws://127.0.0.1:9/vnet';
    writeConfig(relay.ws);
    m = await openPage('n3', `join=ABCDEF&relay=${encodeURIComponent(other)}`);
    pages.push(m);
    const used = await m.ev(() => window.q2Test.relay.relay);
    check(used === relay.ws, `with a relay in config.js, relay= in the link is ignored (${used})`);
    await checkNoFaults(pages);
  } finally {
    await N.closeAll(pages);
    await relay.stop();
  }
}

// "Host" clicked, then another tab at once (the page hidden before the game's first frame): the room is still made,
// the host's player gets in, and a joiner plays with the hidden host.
async function hiddenClick(sc) {
  const relay = await relayFor();
  let host = null, joiner = null;
  try {
    // the page is hidden in the click itself, before the page's own click handler starts the game
    host = await openPage('Quinn', '', { init: `window.addEventListener('click', function (e) { if (e.target && e.target.id === '${sc.button}') { ${N.HIDE_SRC(1000)} } }, true);` });
    await typeName(host, 'Quinn');
    if (sc.button === 'joinbtn') { await host.page.fill('#codefield', 'ABCDEF'); }
    const pre = sc.button === 'joinbtn' ? await hostPage('Rex', {}) : null;
    if (pre) { await host.page.fill('#codefield', pre.code); }
    await click(host, '#' + sc.button);
    check(await host.ev(() => document.hidden), 'the page is hidden from the click on');
    const ok = await waitFor(async () => { const s = await host.stats(); return s && s.clState === CA_ACTIVE && s.clServerFrame > 0 ? s : null; }, 45000);
    check(!!ok, `${sc.button === 'joinbtn' ? 'the joiner' : 'the host'}'s own player got into the game while the page was hidden`);
    const hidden = await host.ev(() => window.q2Test.hidden);
    check(!!hidden && hidden.passes > 0 && (await host.ev(() => window.q2Test.stats.frames)) === hidden.passes, `the game ran in hidden passes only (${hidden && hidden.passes} passes, no animation frame)`);
    if (sc.button === 'hostbtn') {
      const code = await waitFor(async () => { const n = await host.net(); return n && n.room; }, 10000);
      check(!!code, `the hidden host has a room, announced once its player was in (${code})`);
      joiner = await joinPage('Sam', code || 'ABCDEF');
      check(!!joiner.active, 'a joiner plays with the hidden host');
      check(!!(await host.waitOut(/^Sam entered the game$/m, 10000)), 'the hidden host says "Sam entered the game"');
    } else {
      check(!!(await panelShows(pre, ['Rex', 'Quinn'], 4)), 'the host\'s panel lists the hidden joiner');
      joiner = pre;
    }
    await host.page.evaluate(N.UNHIDE_SRC);
    await sleep(1000);
    check((await host.ev(() => window.q2Test.stats.clState)) === CA_ACTIVE, 'shown again, the page is still in the game');
    await checkNoFaults([host, joiner]);
  } finally {
    await N.closeAll([joiner, host]);
    await relay.stop();
  }
}

// ---- the list ----------------------------------------------------------------------------------------------------

const SCENARIOS = {
  'page-host-link': { desc: '?host shows the code and link once the host is in; a second page joins with the link read from the panel', run: pageHostLink },
  'buttons': { desc: 'host and join with the keyboard only; a pasted invite link joins; a bad code is refused', run: buttons },
  'host-options': { desc: 'mode, map and the most players chosen on the page reach the server', run: hostOptions },
  'menu-host': { desc: 'the game\'s Start Network Server, by keys, hosts a room; q2probe joins it', run: menuHost },
  'menu-join': { desc: 'the game\'s Join Server: a room code typed into its field joins', run: menuJoin },
  'console-connect': { desc: '"connect CODE" typed into the console joins', run: consoleConnect },
  'panel': { desc: 'the panel follows a join and a leave; Leave game; a second game in the same page, as joiner and host', run: panel },
  'failures': { desc: 'every failure in plain words on the page and in the game; no pak content is sent', run: failures },
  'no-relay': { desc: 'no relay: no buttons, ?host and ?join start nothing, a link cannot choose a relay', run: noRelay },
  'hidden-host-click': { desc: '"Host an online game", then another tab at once: the room is made and a joiner plays', run: hiddenClick, button: 'hostbtn' },
  'hidden-join-click': { desc: '"Join with a code", then another tab at once: the hidden page joins', run: hiddenClick, button: 'joinbtn' },
};

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--list')) {
    for (const k of Object.keys(SCENARIOS)) { console.log(`${k.padEnd(18)} ${SCENARIOS[k].desc}`); }
    return 0;
  }
  const names = argv.length ? argv : Object.keys(SCENARIOS);
  for (const n of names) { if (!SCENARIOS[n]) { console.error('unknown scenario ' + n + ' (--list)'); return 2; } }
  N.ensureTools();
  try {
    for (const n of names) {
      const t0 = now();
      console.log(`== ${n}: ${SCENARIOS[n].desc}`);
      try {
        await SCENARIOS[n].run(SCENARIOS[n]);
      } catch (err) {
        check(false, `${n} ran to the end`, err && err.stack ? err.stack.split('\n').slice(0, 3).join(' ') : String(err));
      }
      console.log(`   (${((now() - t0) / 1000).toFixed(0)} s)`);
      if (envState && envState.browser) { await envState.browser.close().catch(() => {}); envState.browser = null; }
    }
  } finally {
    await closeEnv();
    N.killAll();
  }
  return L.summary('lobby');
}

if (require.main === module) {
  main().then((code) => process.exit(code), (err) => { console.error(err); process.exit(1); });
} else {
  module.exports = { env, closeEnv, relayFor, openPage, hostPage, joinPage, panelShows, cvar, keys, writeConfig };
}
