#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
//
// Browser netplay and hosting from a browser tab (doc/browser-port/PLAN.md, C5): Chromium pages (Playwright; never
// run `playwright install`), q2ded, q2probe and the native client play through a local vnet relay.
// Adapted from doomlegacy-browser tests/web/netplay.js (the relay on ports it picks with -dev-cert, the pages' relay
// knobs, the imitation of a hidden tab, the sampler, frozen pages, the sabotage switch).
//
//   node tests/web/netplay.js --list             # the scenarios
//   node tests/web/netplay.js pair hidden-host   # these, one after the other
//   node tests/web/netplay.js                    # every scenario but real-hidden
//   xvfb-run -a node tests/web/netplay.js real-hidden   # a really hidden tab (headed Chromium, needs an X display)
//   NETPLAY_SABOTAGE=nowake node tests/web/netplay.js hidden-host   # a failure proof (below)
//
// Environment: NETPLAY_PLAY (seconds of play checked, default 30), NETPLAY_REAL_SECS (real-hidden: seconds hidden,
// default 60; 400 covers Chrome's intensive throttling of timers after five minutes), NETPLAY_HIDE_MS (the imitated
// hidden tab's timer floor, default 1000; Chrome's intensive throttling is about 60000), WASM_DIR (another build).
//
// What a game is checked by. Every page reports after each pass of its main loop (src/backends/emscripten/web.c,
// window.q2Test.stats): the server's frame number (a Quake II server runs 10 frames a second), the client's state and
// the number of the last server frame it received (a snapshot), and what the hidden-tab driver did
// (window.q2Test.hidden: wakes, hidden passes by wake, ticker and timer, screen updates left out). The test samples
// them twice a second and computes rates over a window of PLAY seconds.
//
// A hidden tab is imitated, as the reference port does, because headless Chromium never hides a page: document.hidden
// and visibilityState, a visibilitychange event, no animation frames (held, and run when the page is shown again),
// setTimeout and setInterval held to at least NETPLAY_HIDE_MS. Network events, MessageChannel messages and workers are
// left alone, as in a hidden tab (real-hidden measured it: timers 1 a second, then 1 a minute after five minutes;
// a worker's 20 a second throughout). real-hidden uses a real one: a headed Chromium under Xvfb, driven over the
// DevTools protocol without Playwright (Playwright keeps its pages visible), the host's tab behind another tab.
//
// Failure proofs (NETPLAY_SABOTAGE), each must make the named checks FAIL:
//   nowake     the hidden page gets wakeevery=0&ticker=0 (no wake, no ticker; only the throttled timer): the rate
//              checks of hidden-host, hidden-both and real-hidden, the passes checks of every hidden page
//   noticker   ticker=0 only (the wake stays): hidden-both's rate and passes checks (a room whose players are all
//              hidden: each side waits for the other's datagrams, the server runs 1 frame a second)
//   nogate     hidden-local's single-player page gets nogate=1 (hidden passes without a network game): "no hidden
//              passes" and "the game paused"
// A measurement, not a failure proof:
//   tickeronly wakeevery=0 only (the ticker stays): every check passes; what the wake adds shows in the numbers
//              printed (passes a second, and the joiner's ping as the host's "status" gives it, visible and hidden)
'use strict';
const { chromium } = require('playwright');
const { spawn, spawnSync, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { serve } = require('../tools/serve.js');
const L = require('./lib.js');

const root = L.root;
const RELAY_BIN = process.env.NETPLAY_RELAY || path.join(root, 'build', 'relay', 'vnet-relay');
const Q2DED = process.env.Q2DED_BIN || path.join(root, 'release', 'q2ded');
const QUAKE2 = path.join(root, 'release', 'quake2');
const PROBE = path.join(root, 'build', 'net', 'q2probe');
const DATA = path.join(root, 'testdata');
const PLAY = +(process.env.NETPLAY_PLAY || 30);
const HIDE_MS = +(process.env.NETPLAY_HIDE_MS || 1000);
const REAL_SECS = +(process.env.NETPLAY_REAL_SECS || 60);
const SABOTAGE = process.env.NETPLAY_SABOTAGE || '';
const NOMINAL = 10;                   // server frames a second
const check = L.check;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();
const CA_ACTIVE = 4;                  // connstate_t: ca_disconnected 1, ca_connecting 2, ca_connected 3, ca_active 4

// What in a game's output is a fault.
const FAULTS = /Aborted|RuntimeError|Something went wrong|The game crashed|^vnet: (?!impairment from)|Oversize packet|Illegible server message/m;

// ---- processes -------------------------------------------------------------------------------------------------

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'q2-netplay-'));
fs.chmodSync(tmpRoot, 0o755);         // q2ded and the native client run as nobody, their homes are in here
const children = new Set();
function track(child) {
  children.add(child);
  child.on('exit', () => children.delete(child));
  return child;
}
function killAll() {
  for (const c of children) { try { process.kill(-c.pid, 'SIGKILL'); } catch (e) { /* gone */ } }
}
process.on('exit', () => {
  killAll();
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) { /* best effort */ }
});
process.on('SIGINT', () => process.exit(130));
process.on('SIGTERM', () => process.exit(143));

async function stopChild(c) {
  if (!c || c.exitCode !== null || c.signalCode !== null) { return; }
  try { process.kill(-c.pid, 'SIGTERM'); } catch (e) { return; }
  for (let i = 0; i < 50 && c.exitCode === null && c.signalCode === null; i++) { await sleep(100); }
  try { process.kill(-c.pid, 'SIGKILL'); } catch (e) { /* gone */ }
}

// As nobody when root (Quake II refuses root), as tests/net/lib.sh does
function asUser() {
  if (process.getuid() !== 0) { return []; }
  const group = execFileSync('id', ['-gn', 'nobody']).toString().trim();
  return ['setpriv', '--reuid=nobody', '--regid=' + group, '--clear-groups'];
}
function homeFor(name) {
  const d = fs.mkdtempSync(path.join(tmpRoot, name + '-'));
  fs.mkdirSync(path.join(d, '.local', 'share'), { recursive: true });
  if (process.getuid() === 0) { execFileSync('chown', ['-R', 'nobody:' + execFileSync('id', ['-gn', 'nobody']).toString().trim(), d]); }
  return d;
}

function freeUdpPort() {
  const used = ['/proc/net/udp', '/proc/net/udp6'].map((f) => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { return ''; } }).join('');
  for (;;) {
    const p = 28000 + Math.floor(Math.random() * 4000);
    if (!used.includes(':' + p.toString(16).toUpperCase().padStart(4, '0') + ' ')) { return p; }
  }
}

// ---- the relay ---------------------------------------------------------------------------------------------------

function ensureTools() {
  if (!fs.existsSync(RELAY_BIN)) { execFileSync(path.join(root, 'scripts', 'build-relay.sh'), { stdio: 'inherit' }); }
  // q2probe: built (or rebuilt when its sources changed) by tests/net/lib.sh
  execFileSync('bash', ['-c', 'source "$1/tests/net/lib.sh" && t_build_probe', '_', root], { stdio: 'inherit' });
}

// A relay on 127.0.0.1 on ports it picks: UDP (native players), the WebSocket (/vnet) and WebTransport with a
// development certificate (pages). origin: the exact host:port the pages are served from.
async function startRelay(origin, extra) {
  const args = ['-udp', '127.0.0.1:0', '-http', '127.0.0.1:0', '-wt', '127.0.0.1:0', '-dev-cert', '-origins', origin, '-v'].concat(extra || []);
  const child = track(spawn(RELAY_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: true }));
  let text = '';
  child.stdout.on('data', (d) => { text += d; });
  child.stderr.on('data', (d) => { text += d; });
  const t0 = now();
  while (!/^LISTEN /m.test(text)) {
    if (child.exitCode !== null) { throw new Error('the relay exited: ' + text); }
    if (now() - t0 > 15000) { throw new Error('the relay did not start: ' + text); }
    await sleep(50);
  }
  const line = /^LISTEN .*$/m.exec(text)[0];
  const port = (key) => { const m = new RegExp(key + '=\\S*:(\\d+)').exec(line); return m ? m[1] : ''; };
  return {
    child, log: () => text,
    udp: '127.0.0.1:' + port('udp'),
    ws: 'ws://127.0.0.1:' + port('http') + '/vnet',
    wt: 'https://127.0.0.1:' + port('wt') + '/vnet',
    cert: (/wt_cert_sha256=(\S+)/.exec(line) || [])[1] || '',
    stop: () => stopChild(child),
  };
}

// ---- pages -------------------------------------------------------------------------------------------------------

let envState = null;
async function env() {
  if (!envState) {
    if (!fs.existsSync(path.join(L.BUILD, 'quake2.wasm'))) { throw new Error(L.BUILD + '/quake2.wasm not found: run scripts/build-wasm.sh'); }
    if (!fs.existsSync(L.PAK0)) { throw new Error(L.PAK0 + ' not found: run scripts/fetch-test-data.sh'); }
    // (and the copies of the page with a content security policy, cspPage)
    const mounts = {};
    for (let i = 0; i < 4; i++) { mounts[`/csp-${i}.html`] = path.join(tmpRoot, `csp-${i}.html`); }
    const server = await serve(L.BUILD, mounts, 0);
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

// The page's address: the relay (o.transport 'wt': also WebTransport with the development certificate) and the
// game's arguments.
function pageQuery(name, o) {
  const q = new URLSearchParams({ test: '1', persist: '0', audio: 'dummy', nolock: '1' });
  if (o.relay) {
    q.set('relay', o.relay.ws);
    if (o.transport === 'wt') { q.set('relay_wt', o.relay.wt); q.set('relay_cert', o.relay.cert); }
  }
  if (o.impair) { q.set('impair', o.impair); }
  for (const k of Object.keys(o.query || {})) { q.set(k, o.query[k]); }
  q.set('args', JSON.stringify(['+set', 'name', name].concat(o.args || [])));
  return q.toString();
}

// The page as a site with this content security policy would serve it (a <meta> in a copy of index.html, served
// next to it; Playwright's routing of the page broke its WebSocket connections).
const cspPages = {};
function cspPage(policy) {
  if (!cspPages[policy]) {
    const name = 'csp-' + Object.keys(cspPages).length + '.html';
    const html = fs.readFileSync(path.join(L.BUILD, 'index.html'), 'utf8')
      .replace(/<head>/i, `<head><meta http-equiv="Content-Security-Policy" content="${policy.replace(/"/g, '&quot;')}">`);
    fs.writeFileSync(path.join(tmpRoot, name), html);
    cspPages[policy] = name;
  }
  return envState.base.replace(/index\.html$/, cspPages[policy]);
}

// A page machine: m.out() (the game's output so far), m.cmd(text), m.stats(), m.hidden(), m.net(), m.state().
async function startPage(name, o) {
  const e = await env();
  const m = { name, kind: 'page', lines: [], errors: [] };
  m.context = await e.browser.newContext({ viewport: { width: 800, height: 640 }, deviceScaleFactor: 1 });
  m.page = await m.context.newPage();
  m.page.on('pageerror', (err) => m.errors.push('pageerror: ' + err.message));
  m.page.on('crash', () => m.errors.push('the page crashed'));
  m.page.on('dialog', (d) => { m.errors.push('dialog: ' + d.message()); d.dismiss().catch(() => {}); });
  const ev = (f, a) => m.page.evaluate(f, a).catch(() => null);
  m.out = async () => (await ev(() => window.q2Out.join('\n'))) || '';
  m.cmd = (text) => ev((t) => window.q2Test.command(t), text);
  m.stats = () => ev(() => window.q2Test.stats);
  m.hidden = () => ev(() => window.q2Test.hidden);
  m.net = () => ev(() => window.q2Net);
  m.state = () => ev(() => window.q2State);
  m.waitOut = (re, ms) => waitFor(async () => { const t = await m.out(); const r = re.exec(t); return r || null; }, ms);
  m.close = async () => { try { await m.context.close(); } catch (err) { /* gone */ } };
  if (o.csp) {
    // the violations of the page's content security policy, counted
    await m.page.addInitScript(() => {
      window.__csp = [];
      document.addEventListener('securitypolicyviolation', (ev) => window.__csp.push(ev.effectiveDirective + ' ' + ev.blockedURI));
    });
  }
  await m.page.goto((o.csp ? cspPage(o.csp) : e.base) + '?' + pageQuery(name, o));
  await L.waitState(m.page, ['ready', 'error'], 120000);
  await m.page.click('#start');
  await L.waitState(m.page, ['running', 'error', 'ended'], 30000);
  return m;
}

async function waitFor(f, ms) {
  const t0 = now();
  for (;;) {
    const r = await f();
    if (r) { return r; }
    if (now() - t0 > ms) { return null; }
    await sleep(200);
  }
}

// The imitation of a hidden tab (see the top). Animation frames asked for while hidden are run when it is shown.
const HIDE_SRC = (floor) => `(function () {
  if (window.__q2Hid) { return; }
  var saved = { st: window.setTimeout, si: window.setInterval, raf: window.requestAnimationFrame, frames: [] };
  window.__q2Hid = saved;
  Object.defineProperty(document, 'hidden', { configurable: true, get: function () { return true; } });
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: function () { return 'hidden'; } });
  window.setTimeout = function (f, ms) { var a = Array.prototype.slice.call(arguments, 2); return saved.st.apply(window, [f, Math.max(+ms || 0, ${floor})].concat(a)); };
  window.setInterval = function (f, ms) { var a = Array.prototype.slice.call(arguments, 2); return saved.si.apply(window, [f, Math.max(+ms || 0, ${floor})].concat(a)); };
  window.requestAnimationFrame = function (f) { saved.frames.push(f); return 0; };
  document.dispatchEvent(new Event('visibilitychange'));
})();`;
const UNHIDE_SRC = `(function () {
  var saved = window.__q2Hid;
  if (!saved) { return; }
  delete document.hidden; delete document.visibilityState;
  window.setTimeout = saved.st; window.setInterval = saved.si; window.requestAnimationFrame = saved.raf;
  window.__q2Hid = null;
  document.dispatchEvent(new Event('visibilitychange'));
  saved.frames.forEach(function (f) { saved.raf.call(window, f); });
})();`;
const hide = (m, floor) => m.page.evaluate(HIDE_SRC(floor || HIDE_MS));
const unhide = (m) => m.page.evaluate(UNHIDE_SRC);
// A page that runs nothing for ms (a debugger pause, a frozen tab)
const freeze = (m, ms) => m.page.evaluate((n) => { const t = performance.now(); while (performance.now() - t < n) { /* frozen */ } }, ms).catch(() => {});

// ---- native machines ---------------------------------------------------------------------------------------------

// q2ded as nobody, hosting a room on the relay. o.env: more environment (VNET_IMPAIR), o.datadir: another data
// directory. Its UDP port is a free one
// (q2ded also listens on UDP), so joiners use room:CODE:PORT.
function startQ2ded(name, relay, args, o) {
  const home = homeFor(name);
  const port = freeUdpPort();
  const argv = asUser().concat(['stdbuf', '-oL', Q2DED, '-datadir', (o && o.datadir) || DATA, '+set', 'port', String(port),
    '+set', 'net_relay_udp', relay.udp].concat(args));
  const m = { name, kind: 'q2ded', text: '', port, home };
  // stdin a pipe that is never written (q2ded's NET_Sleep select()s on it)
  m.child = track(spawn(argv[0], argv.slice(1), { cwd: home, env: Object.assign({}, process.env, { HOME: home }, (o && o.env) || {}), stdio: ['pipe', 'pipe', 'pipe'], detached: true }));
  m.child.stdout.on('data', (d) => { m.text += d; });
  m.child.stderr.on('data', (d) => { m.text += d; });
  m.out = async () => m.text;
  m.waitOut = (re, ms) => waitFor(async () => re.exec(m.text), ms);
  m.close = () => stopChild(m.child);
  return m;
}

// The native client (release/quake2) under xvfb-run, as tests/net/test-relay.sh's client case runs it. xvfb-run's
// directory goes in tmpRoot (TMPDIR): stopped by a signal, xvfb-run leaves it behind.
function startNativeClient(name, relay, args) {
  const home = homeFor(name);
  const argv = ['xvfb-run', '-a', '-s', '-ac -screen 0 640x480x24', 'stdbuf', '-oL'].concat(asUser(), [QUAKE2, '-datadir', DATA,
    '+set', 'vid_fullscreen', '0', '+set', 'r_mode', '4', '+set', 's_initsound', '0', '+set', 'cl_maxfps', '60', '+set', 'vid_maxfps', '60',
    '+set', 'name', name, '+set', 'net_relay_udp', relay.udp], args);
  const m = { name, kind: 'native', text: '', home };
  m.child = track(spawn(argv[0], argv.slice(1), { cwd: home, env: Object.assign({}, process.env, { HOME: home, SDL_AUDIODRIVER: 'dummy', TMPDIR: tmpRoot }), stdio: ['ignore', 'pipe', 'pipe'], detached: true }));
  m.child.stdout.on('data', (d) => { m.text += d; });
  m.child.stderr.on('data', (d) => { m.text += d; });
  m.out = async () => m.text;
  m.waitOut = (re, ms) => waitFor(async () => re.exec(m.text), ms);
  m.close = () => stopChild(m.child);
  return m;
}

function runProbe(args, ms) {
  const r = spawnSync(PROBE, args, { timeout: ms || 30000, encoding: 'utf8' });
  return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

// ---- measuring ---------------------------------------------------------------------------------------------------

// Samples every page's stats twice a second: s.rows [{t, st: {svFrame, clServerFrame, clState, ...}}].
function startSampler(machines) {
  const s = { rows: machines.map(() => []), stop: false };
  s.done = (async () => {
    while (!s.stop) {
      await Promise.all(machines.map(async (m, i) => {
        if (m.kind !== 'page') { return; }
        const st = await m.stats();
        if (st) { s.rows[i].push({ t: now(), st }); }
      }));
      await sleep(500);
    }
  })();
  s.end = async () => { s.stop = true; await s.done; };
  return s;
}
// The rate of a stats field over [t0, t1] (per second), and the rows inside it.
function rate(rows, key, t0, t1) {
  const w = rows.filter((r) => r.t >= t0 && r.t <= t1 && r.st[key] >= 0);
  if (w.length < 2) { return { rate: 0, rows: w }; }
  const a = w[0], b = w[w.length - 1];
  return { rate: 1000 * (b.st[key] - a.st[key]) / (b.t - a.t), rows: w };
}
const fmt = (x) => (Math.round(x * 10) / 10).toFixed(1);
function diff(a, b) { const o = {}; for (const k of Object.keys(b || {})) { if (typeof b[k] === 'number') { o[k] = b[k] - ((a && a[k]) || 0); } } return o; }

// ---- common steps ------------------------------------------------------------------------------------------------

const HOST_ARGS = ['+set', 'maxclients', '4', '+set', 'deathmatch', '1', '+set', 'rcon_password', 'x', '+map', 'demo1'];

async function roomCode(m, ms) {
  const r = await m.waitOut(/^Room code: ([A-Z2-9]{6})$/m, ms || 30000);
  if (!r) { console.log(`  ${m.name} has no room; its output ends:\n` + (await m.out()).slice(-1200)); }
  return r ? r[1] : '';
}
// A host page's room code, once the host's own player is in the game too. A player who connects while the host's
// own client is still loading (the configstrings) can make the server's reliable buffer for the host overflow (a
// configstring for the newcomer on top of the long first chunk, 1384 bytes): the server drops the host's client, which
// reconnects by itself and misses what was said meanwhile ("native entered the game"). Quake II does the same
// natively; the tests wait, as a host does before giving out the code.
async function hostRoom(m) {
  const code = await roomCode(m);
  if (code && !(await waitActive(m, 30000))) { console.log(`  ${m.name}: its own player is not in the game`); }
  return code;
}
// A page or native client is in the game: its own state (a page), or the host's "NAME entered the game".
async function waitActive(m, ms) {
  return waitFor(async () => { const s = await m.stats(); return s && s.clState === CA_ACTIVE && s.clServerFrame > 0; }, ms || 45000);
}
async function faults(m) {
  const t = await m.out();
  const f = FAULTS.exec(t);
  return (m.errors || []).concat(f ? [f[0]] : []);
}
async function checkNoFaults(machines) {
  for (const m of machines) {
    const f = await faults(m);
    check(f.length === 0, `${m.name}: no fault in its output or page`, f.join('; ').slice(0, 300));
  }
}
async function closeAll(list) { for (const m of list) { if (m) { await m.close(); } } }

// Players seen by `players` on a page: the names it lists.
async function playersSeen(m) {
  const before = (await m.out()).length;
  await m.cmd('players');
  const r = await waitFor(async () => { const t = (await m.out()).slice(before); return /^\d+ players$/m.test(t) ? t : null; }, 10000);
  return r || '';
}

// The ping of the player called name as the server of machine m gives it ("status"): the mean of n readings 1 s apart.
async function pingOf(m, name, n) {
  const v = [];
  for (let i = 0; i < (n || 3); i++) {
    const before = (await m.out()).length;
    await m.cmd('status');
    const re = new RegExp(`^\\s*\\d+\\s+-?\\d+\\s+(\\d+)\\s+${name}\\s`, 'm');
    const r = await waitFor(async () => re.exec((await m.out()).slice(before)), 5000);
    if (r) { v.push(+r[1]); }
    await sleep(1000);
  }
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN;
}

// A game of PLAY seconds measured: every page's rates in the window, and the joiners stayed in.
async function measure(machines, opts) {
  const sampler = startSampler(machines);
  await sleep(1500);
  const t0 = now();
  await sleep(PLAY * 1000);
  const t1 = now();
  await sleep(600);
  await sampler.end();
  const res = machines.map((m, i) => ({
    m,
    sv: rate(sampler.rows[i], 'svFrame', t0, t1),
    cl: rate(sampler.rows[i], 'clServerFrame', t0, t1),
    rows: sampler.rows[i].filter((r) => r.t >= t0 && r.t <= t1),
  }));
  console.log(`  window ${((t1 - t0) / 1000).toFixed(0)} s: ` + res.filter((r) => r.m.kind === 'page').map((r) =>
    `${r.m.name}${(opts && opts.hidden || []).includes(r.m) ? ' (hidden)' : ''}: server ${r.sv.rows.length ? fmt(r.sv.rate) : '-'} frames/s, snapshots ${fmt(r.cl.rate)}/s`).join('; '));
  return res;
}

// ---- scenarios ---------------------------------------------------------------------------------------------------

// 1. a browser host and a browser joiner (acceptance 1)
async function pair(sc) {
  const e = await env();
  const relay = await startRelay(e.origin);
  let host = null, joiner = null;
  try {
    host = await startPage('host', { relay, transport: sc.transport, args: HOST_ARGS });
    const code = await hostRoom(host);
    check(!!code, `the host page printed its room code (${code || 'none'})`);
    if (!code) { return; }
    const hostOut = await host.out();
    check(new RegExp(`^Room ${code}: connected to the relay by relay-${sc.transport}\\.$`, 'm').test(hostOut), `the host is on the relay by relay-${sc.transport}`);
    const hn = await host.net();
    check(hn && /^Hosting room [A-Z2-9]{6} \(relay-/.test(hn.text), `the host page's network line says it hosts the room ("${hn && hn.text}")`);
    joiner = await startPage('joiner', { relay, transport: sc.transport, args: ['+connect', 'room:' + code] });
    check(!!(await waitActive(joiner)), 'the joiner page is in the game (ca_active, snapshots coming)');
    check(!!(await host.waitOut(/^joiner entered the game$/m, 15000)), 'the host says "joiner entered the game"');
    const jOut = await joiner.out();
    check(new RegExp(`^Joined room ${code} as 10\\.0\\.0\\.\\d+\\.$`, 'm').test(jOut), 'the joiner joined the room by its code');
    check(new RegExp(`^Room ${code}: connected to the relay by relay-${sc.transport}\\.$`, 'm').test(jOut), `the joiner is on the relay by relay-${sc.transport}`);
    const jn = await joiner.net();
    check(jn && new RegExp(`^In room ${code} \\(relay-${sc.transport}\\)`).test(jn.text), `the joiner page's network line says it is in the room ("${jn && jn.text}")`);
    for (const m of [host, joiner]) {
      const p = await playersSeen(m);
      check(/^\s*-?\d+ host$/m.test(p) && /^\s*-?\d+ joiner$/m.test(p) && /^2 players$/m.test(p), `${m.name}'s "players" lists host and joiner`, p.replace(/\n/g, ' | ').slice(0, 200));
    }
    const res = await measure([host, joiner]);
    const hr = res[0], jr = res[1];
    check(hr.sv.rate >= 0.9 * NOMINAL, `the host's server runs ${fmt(hr.sv.rate)} frames/s (>= ${0.9 * NOMINAL})`);
    check(jr.cl.rate >= 0.9 * NOMINAL, `the joiner receives ${fmt(jr.cl.rate)} snapshots/s (>= ${0.9 * NOMINAL})`);
    check(jr.rows.length > 10 && jr.rows.every((r) => r.st.clState === CA_ACTIVE), `the joiner stayed in the game for ${PLAY} s`);
    check(hr.rows.every((r) => r.st.svClients === 2), 'the host\'s server had both players throughout');
    await checkNoFaults([host, joiner]);
  } finally {
    await closeAll([joiner, host]);
    await relay.stop();
  }
}

// 2. a browser host, native joiners: q2probe (connect, rcon with fragmented replies) and the native client
async function nativeJoiners(sc) {
  const e = await env();
  const relay = await startRelay(e.origin);
  let host = null, client = null;
  try {
    host = await startPage('host', { relay, transport: sc.transport, args: HOST_ARGS });
    const code = await hostRoom(host);
    check(!!code, `the host page printed its room code (${code || 'none'})`);
    if (!code) { return; }
    const p = runProbe(['--relay', relay.udp, '--timeout', '20', '--connect', '--long', '1300', '--rcon', 'cvarlist', '--check-cvarlist', 'room:' + code], 40000);
    check(new RegExp(`^Joined room ${code} as 10\\.0\\.0\\.\\d+\\.$`, 'm').test(p.out), 'q2probe joined the browser host\'s room by its code');
    check(/^probe: challenge \d+$/m.test(p.out) && /^probe: client_connect$/m.test(p.out), 'q2probe got challenge and client_connect');
    check(!!(await host.waitOut(/^q2probe connected$/m, 5000)), 'the host saw q2probe connect');
    const long = (/^probe: long sent: (.*)$/m.exec(p.out) || [])[1];
    check(!!long && (await host.out()).split('\n').includes(long), 'the host logged the whole 1304-byte rcon packet (two fragments put together)');
    const frag = +((/^probe: rcon output: \d+ packets, \d+ bytes, (\d+) fragmented$/m.exec(p.out) || [])[1] || 0);
    check(frag >= 3, `the host's cvarlist came back in several fragmented packets (${frag}), every line well formed`);
    check(p.status === 0 && !/FAIL/.test(p.out), `q2probe found nothing corrupted (status ${p.status})`, p.out.split('\n').filter((l) => /FAIL/.test(l)).join('; ').slice(0, 200));
    if (fs.existsSync(QUAKE2) && spawnSync('which', ['xvfb-run']).status === 0) {
      client = startNativeClient('native', relay, ['+connect', 'room:' + code]);
      check(!!(await client.waitOut(new RegExp(`^Joined room ${code} as 10\\.0\\.0\\.\\d+\\.$`, 'm'), 30000)), 'the native client joined the room');
      const entered = await host.waitOut(/^native entered the game$/m, 40000);
      check(!!entered, 'the host says "native entered the game"');
      if (!entered) { console.log('  native client:\n' + client.text.slice(-1500) + '\n  host:\n' + (await host.out()).slice(process.env.NETPLAY_DEBUG ? -8000 : -1500)); }
      await sleep(5000);
      check(client.child.exitCode === null && !/timed out|Lost room|Can't join/.test(client.text), 'the native client is still in the game 5 s later');
      const pl = await playersSeen(host);
      check(/^\s*-?\d+ native$/m.test(pl), 'the host\'s "players" lists the native client', pl.replace(/\n/g, ' | ').slice(0, 200));
    } else {
      console.log('  (the native client was not tried: no release/quake2 or no xvfb-run)');
    }
    await checkNoFaults([host]);
  } finally {
    await closeAll([client, host]);
    await relay.stop();
  }
}

// 3 and 7. q2ded hosts, a browser page joins and plays PLAY seconds (sc.impair: VNET_IMPAIR on q2ded)
async function nativeHost(sc) {
  const e = await env();
  const relay = await startRelay(e.origin);
  let srv = null, joiner = null;
  try {
    const envx = sc.impair ? { VNET_IMPAIR: sc.impair + ',seed=11' } : {};
    srv = startQ2ded('q2ded', relay, ['+set', 'maxclients', '4', '+set', 'deathmatch', '1', '+map', 'demo1'], { env: envx });
    const code = await roomCode(srv);
    check(!!code, `q2ded printed its room code (${code || 'none'})`);
    if (!code) { console.log(srv.text.slice(-600)); return; }
    if (sc.impair) { check(/^vnet: impairment from VNET_IMPAIR="/m.test(srv.text), `q2ded's vnet took VNET_IMPAIR (${sc.impair})`); }
    joiner = await startPage('joiner', { relay, transport: sc.transport, args: ['+connect', `room:${code}:${srv.port}`] });
    check(!!(await waitActive(joiner)), 'the browser joiner is in the game');
    check(!!(await srv.waitOut(/joiner entered the game/, 15000)), 'q2ded says "joiner entered the game"');
    const jOut = await joiner.out();
    check(new RegExp(`^Room ${code}: connected to the relay by relay-${sc.transport}\\.$`, 'm').test(jOut), `the joiner is on the relay by relay-${sc.transport}`);
    const res = await measure([srv, joiner]);
    const jr = res[1];
    const min = sc.impair ? 0.8 * NOMINAL : 0.9 * NOMINAL;
    check(jr.cl.rate >= min, `the joiner receives ${fmt(jr.cl.rate)} snapshots/s (>= ${min})`);
    check(jr.rows.length > 10 && jr.rows.every((r) => r.st.clState === CA_ACTIVE), `the joiner stayed in the game for ${PLAY} s`);
    check(!/timed out|Lost room|closed/.test(srv.text), 'q2ded dropped nobody and kept its room');
    await checkNoFaults([joiner]);
  } finally {
    await closeAll([joiner, srv]);
    await relay.stop();
  }
}

// 4. hidden tabs (imitated): sc.hide 'host', 'joiner' or 'both'
async function hiddenGame(sc) {
  const e = await env();
  const relay = await startRelay(e.origin);
  let host = null, joiner = null;
  const SAB = { nowake: { wakeevery: '0', ticker: '0' }, noticker: { ticker: '0' }, tickeronly: { wakeevery: '0' } };
  const sab = (m) => Object.assign({}, sc.query || {}, (sc.hide === 'both' || sc.hide === m) ? (SAB[SABOTAGE] || {}) : {});
  const csp = (m) => (sc.hide === 'both' || sc.hide === m) ? sc.csp : undefined;
  try {
    host = await startPage('host', { relay, transport: sc.transport, args: HOST_ARGS, query: sab('host'), csp: csp('host') });
    const code = await hostRoom(host);
    check(!!code, `the host page printed its room code (${code || 'none'})`);
    if (!code) { return; }
    joiner = await startPage('joiner', { relay, transport: sc.transport, args: ['+connect', 'room:' + code], query: sab('joiner'), csp: csp('joiner') });
    check(!!(await waitActive(joiner)), 'the joiner page is in the game');
    await sleep(2000);
    const pingShown = await pingOf(host, 'joiner');
    const hidden = sc.hide === 'both' ? [host, joiner] : sc.hide === 'host' ? [host] : [joiner];
    for (const m of hidden) { await hide(m); }
    const before = await Promise.all(hidden.map((m) => m.stats()));
    const hb = await Promise.all(hidden.map((m) => m.hidden()));
    console.log(`  hidden: ${hidden.map((m) => m.name).join(', ')} (timers held to ${HIDE_MS} ms)`);
    await sleep(3000);
    const res = await measure([host, joiner], { hidden });
    const hr = res[0], jr = res[1];
    check(hr.sv.rate >= 0.9 * NOMINAL, `the host's server runs ${fmt(hr.sv.rate)} frames/s (>= ${0.9 * NOMINAL})`);
    check(jr.cl.rate >= 0.9 * NOMINAL, `the joiner receives ${fmt(jr.cl.rate)} snapshots/s (>= ${0.9 * NOMINAL})`);
    check(jr.rows.length > 10 && jr.rows.every((r) => r.st.clState === CA_ACTIVE), `the joiner stayed in the game for ${PLAY} s`);
    const after = await Promise.all(hidden.map((m) => m.stats()));
    const ha = await Promise.all(hidden.map((m) => m.hidden()));
    const pingHidden = await pingOf(host, 'joiner');
    console.log(`  the joiner's ping as the host gives it ("status"): ${fmt(pingShown)} ms with both shown, ${fmt(pingHidden)} ms hidden`);
    hidden.forEach((m, i) => {
      const d = diff(before[i], after[i]), h = diff(hb[i], ha[i]);
      console.log(`  ${m.name} while hidden: ${d.frames} passes (${h.byWake} by a wake, ${h.byTick} by the ticker, ${h.byTimer} by the timer; ${h.wakes} wakes), ` +
        `${d.skippedDraws} screen updates left out, ${d.drawnHidden} drawn; longest gap ${Math.round(ha[i].maxGapMs)} ms; ticker ${ha[i].ticker || 'none'}`);
      check(d.hiddenFrames > 0 && d.frames === d.hiddenFrames, `${m.name}: every pass while hidden was a hidden pass (${d.hiddenFrames})`);
      // it answers as it should: at least a pass per server frame, never a long wait (a page driven by its throttled
      // timer alone makes one pass a second: its snapshots pile up and are read late)
      const secs = (after[i].at - before[i].at) / 1000;
      check(d.hiddenFrames / secs >= NOMINAL && ha[i].maxGapMs < 500, `${m.name}: ${fmt(d.hiddenFrames / secs)} passes/s while hidden (>= ${NOMINAL}), longest gap ${Math.round(ha[i].maxGapMs)} ms (< 500)`);
      check(d.drawnHidden === 0 && d.skippedDraws > 0, `${m.name}: 0 frames drawn while hidden (${d.skippedDraws} left out)`);
    });
    // a site's content security policy: each ticker source tried at most once, the game held its rate all the same
    if (sc.csp) {
      for (let i = 0; i < hidden.length; i++) {
        const m = hidden[i], h = ha[i];
        const v = (await m.page.evaluate(() => window.__csp).catch(() => null)) || [];
        console.log(`  ${m.name} (${sc.csp}): ticker ${h.ticker}, ${h.tickerTries} tries, failures [${h.tickerFailures.join('; ')}], ${v.length} policy violations`);
        if (sc.cspWorks) {
          check(/^worker \(file\)$/.test(h.ticker) && h.tickerTries === 1 && v.length === 0, `${m.name}: the ticker is web/ticker.js, allowed by the policy (no violation)`);
        } else {
          check(h.tickerTries <= 2 && h.tickerFailures.length === h.tickerTries && v.length <= 2,
            `${m.name}: each ticker source refused once and never tried again (${h.tickerTries} tries, ${v.length} violations, in ${PLAY + 3} s hidden)`);
        }
      }
    }
    // a map change while hidden (nothing may wait for a drawn frame): the joiner is back in the game
    if (sc.mapChange) {
      const s0 = await joiner.stats();
      await host.cmd('map demo2');
      const back = await waitFor(async () => { const s = await joiner.stats(); return s && s.clState === CA_ACTIVE && s.clServerFrame > 0 && s.clServerFrame < s0.clServerFrame ? s : null; }, 40000);
      check(!!back, 'after "map demo2" on the host the hidden joiner is in the game again (still hidden)');
      check((await joiner.out()).includes('demo2'), '... on demo2');
      const d = diff(s0, await joiner.stats());
      check(d.drawnHidden === 0, `... and drew nothing (${d.skippedDraws} screen updates left out)`);
    }
    // shown again: the main loop runs from animation frames and draws
    for (const m of hidden) { await unhide(m); }
    await sleep(500);
    const s1 = await Promise.all(hidden.map((m) => m.stats()));
    await sleep(2000);
    const s2 = await Promise.all(hidden.map((m) => m.stats()));
    hidden.forEach((m, i) => {
      const d = diff(s1[i], s2[i]);
      check(d.frames > 30 && d.hiddenFrames === 0 && d.skippedDraws === 0, `${m.name}, shown again: ${d.frames} frames in 2 s from animation frames, none hidden, drawing again`);
    });
    await checkNoFaults([host, joiner]);
  } finally {
    await closeAll([joiner, host]);
    await relay.stop();
  }
}

// 4. a hidden single-player game still pauses: no hidden passes (a relay is configured, but there is no room)
async function hiddenLocal() {
  const e = await env();
  const relay = await startRelay(e.origin);
  let m = null;
  try {
    m = await startPage('solo', { relay, transport: 'ws', args: ['+map', 'demo1'], query: SABOTAGE === 'nogate' ? { nogate: '1' } : {} });
    check(!!(await waitActive(m)), 'the single-player game runs');
    await sleep(2000);
    await hide(m);
    const a = await m.stats(), ha = await m.hidden();
    await sleep(12000);
    const b = await m.stats(), hb = await m.hidden();
    const d = diff(a, b), h = diff(ha, hb);
    console.log(`  hidden 12 s: ${d.frames} frames, ${d.svFrame} server frames, ${h.passes} hidden passes, ${h.idle} declined`);
    check(h.passes === 0 && d.hiddenFrames === 0, 'no hidden passes in a single-player game');
    check(d.svFrame <= 2, `the game paused (${d.svFrame} server frames in 12 s hidden)`);
    await unhide(m);
    await sleep(3000);
    const c = await m.stats();
    check(c.svFrame - b.svFrame >= 20, `shown again it runs (${c.svFrame - b.svFrame} server frames in 3 s)`);
    await checkNoFaults([m]);
  } finally {
    await closeAll([m]);
    await relay.stop();
  }
}

// 6. frozen pages: sc.kind 'short' (a joiner frozen 3 s recovers), 'long' (a joiner frozen past the host's timeout
// is dropped, and its page says so), 'host' (the host frozen: the joiner's page says the host stopped answering)
async function frozenGame(sc) {
  const e = await env();
  const relay = await startRelay(e.origin);
  let host = null, joiner = null;
  try {
    // timeout: the server drops a silent player after 12 s (default 125); cl_timeout: a client gives up after 20 s
    // (15 s for frozen-host; default 120)
    host = await startPage('host', { relay, transport: sc.transport, args: ['+set', 'timeout', '12'].concat(HOST_ARGS) });
    const code = await hostRoom(host);
    check(!!code, `the host page printed its room code (${code || 'none'})`);
    if (!code) { return; }
    joiner = await startPage('joiner', { relay, transport: sc.transport, args: ['+set', 'cl_timeout', sc.kind === 'host' ? '15' : '20', '+connect', 'room:' + code] });
    check(!!(await waitActive(joiner)), 'the joiner page is in the game');
    await sleep(2000);
    if (sc.kind === 'short') {
      await freeze(joiner, 3000);
      const t = now();
      const ok = await waitFor(async () => { const s = await joiner.stats(); return s && s.clState === CA_ACTIVE && s.clSilentMs < 500; }, 10000);
      check(!!ok, `the joiner frozen for 3 s is back in step ${((now() - t) / 1000).toFixed(1)} s after the thaw`);
      const res = await measure([host, joiner]);
      check(res[1].cl.rate >= 0.9 * NOMINAL && res[1].rows.every((r) => r.st.clState === CA_ACTIVE), `... and plays on: ${fmt(res[1].cl.rate)} snapshots/s, in the game for ${PLAY} s`);
      check(!/timed out/.test(await host.out()), 'the host dropped nobody');
    } else if (sc.kind === 'long') {
      await freeze(joiner, 16000);
      check(!!(await host.waitOut(/^joiner timed out$/m, 5000)), 'the host dropped the joiner frozen for 16 s ("joiner timed out", timeout 12)');
      const n1 = await waitFor(async () => { const n = await joiner.net(); return n && /This page was frozen for 1[5-7] s: the host may have dropped this player/.test(n.text) ? n.text : null; }, 3000);
      check(!!n1, `the thawed joiner's page says so at once: "${n1}"`);
      // (what the host sent until it dropped the page arrives at the thaw: the client's own timeout counts from there)
      const n2 = await waitFor(async () => { const n = await joiner.net(); return n && /The network game ended: this page was frozen for 1[5-7] s; the host has probably dropped this player/.test(n.text) ? n.text : null; }, 30000);
      check(!!n2, `... and then that the game ended (cl_timeout 20): "${n2}"`);
      const s = await joiner.stats();
      check(s && s.clState !== CA_ACTIVE, 'the joiner is out of the game');
      if (process.env.NETPLAY_DEBUG) { console.log(JSON.stringify(s), JSON.stringify(await joiner.net()), (await joiner.out()).slice(-1500)); }
      check((await host.stats()).svClients === 1, 'the host plays on alone');
    } else {
      const t0 = now();
      const fz = freeze(host, 20000);
      const n1 = await waitFor(async () => { const n = await joiner.net(); return n && /The host stopped answering \d+ s ago/.test(n.text) ? n.text : null; }, 8000);
      check(!!n1, `the joiner's page says "${n1}" ${((now() - t0) / 1000).toFixed(1)} s after the host froze`);
      const n2 = await waitFor(async () => { const n = await joiner.net(); return n && /The network game ended: the host stopped answering/.test(n.text) ? n.text : null; }, 25000);
      check(!!n2, `... and that the game ended ${((now() - t0) / 1000).toFixed(1)} s after the freeze (cl_timeout 15): "${n2}"`);
      await fz;
      // the host's room survived its freeze (the relay's session answers pings by itself)
      await sleep(1500);
      const hn = await host.net();
      check(hn && /^Hosting room /.test(hn.text) && (await host.stats()).svFrame > 0, `the thawed host still hosts its room ("${hn && hn.text}")`);
    }
    await checkNoFaults([host, joiner]);
  } finally {
    await closeAll([joiner, host]);
    await relay.stop();
  }
}

// 5. a really hidden tab: the host in a headed Chromium (under Xvfb) driven over the DevTools protocol, its tab put
// behind another one; a headless Playwright page joins. Also tries to minimize the window and reports what happens.
function cdpConnect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    let id = 0;
    const pend = new Map();
    ws.onopen = () => resolve({
      send: (method, params, sessionId) => new Promise((r, j) => { const i = ++id; pend.set(i, { r, j }); ws.send(JSON.stringify({ id: i, method, params: params || {}, sessionId })); }),
      close: () => ws.close(),
    });
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pend.has(msg.id)) { const p = pend.get(msg.id); pend.delete(msg.id); if (msg.error) { p.j(new Error(JSON.stringify(msg.error))); } else { p.r(msg.result); } }
    };
    ws.onerror = () => reject(new Error('DevTools connection failed'));
  });
}
async function realHidden(sc) {
  if (!process.env.DISPLAY) { check(false, 'real-hidden needs an X display: run it under xvfb-run -a'); return; }
  const e = await env();
  const relay = await startRelay(e.origin);
  const ud = fs.mkdtempSync(path.join(tmpRoot, 'chromium-'));
  let chrome = null, cdp = null, joiner = null;
  try {
    const flags = ['--remote-debugging-port=0', '--user-data-dir=' + ud, '--no-first-run', '--no-default-browser-check',
      '--window-size=900,760', '--autoplay-policy=no-user-gesture-required',
      // WebGL without a GPU (Xvfb): SwiftShader through ANGLE
      '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'].concat(process.getuid() === 0 ? ['--no-sandbox'] : []);
    chrome = track(spawn(chromium.executablePath(), flags.concat(['about:blank']), { stdio: ['ignore', 'pipe', 'pipe'], detached: true }));
    let err = '';
    const wsUrl = await new Promise((resolve, reject) => {
      chrome.stderr.on('data', (d) => { err += d; const m = /DevTools listening on (ws:\S+)/.exec(err); if (m) { resolve(m[1]); } });
      setTimeout(() => reject(new Error('Chromium did not start: ' + err.slice(-500))), 20000);
    });
    cdp = await cdpConnect(wsUrl);
    const { targetInfos } = await cdp.send('Target.getTargets');
    const target = targetInfos.find((t) => t.type === 'page');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const ev = async (expr) => { const r = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: true }, sessionId); return r.result.value; };
    await cdp.send('Page.enable', {}, sessionId);
    const sab = SABOTAGE === 'nowake' ? { wakeevery: '0', ticker: '0' } : SABOTAGE === 'noticker' ? { ticker: '0' } : {};
    await cdp.send('Page.navigate', { url: e.base + '?' + pageQuery('host', { relay, transport: sc.transport, args: HOST_ARGS, query: sab }) }, sessionId);
    const ready = await waitFor(async () => (await ev('window.q2State')) === 'ready', 120000);
    check(!!ready, 'the host page loaded in a headed Chromium');
    if (!ready) { return; }
    await ev("document.getElementById('start').click()");
    const host = {
      name: 'host', kind: 'page', errors: [],
      out: async () => (await ev("window.q2Out.join('\\n')")) || '',
      stats: () => ev('window.q2Test.stats'),
      hidden: () => ev('window.q2Test.hidden'),
      net: () => ev('window.q2Net'),
      close: async () => {},
    };
    host.waitOut = (re, ms) => waitFor(async () => re.exec(await host.out()), ms);
    const code = await hostRoom(host);
    check(!!code, `the host page printed its room code (${code || 'none'})`);
    if (!code) { console.log(`  state ${await ev('window.q2State')}: ` + (await host.out()).slice(-800)); return; }
    joiner = await startPage('joiner', { relay, transport: sc.transport, args: ['+connect', 'room:' + code] });
    check(!!(await waitActive(joiner)), 'a headless joiner page is in the game');
    check((await ev('document.hidden')) === false, 'the host tab is visible before');
    // minimizing: without a window manager (plain Xvfb) the window stays as it is; report what Chromium does
    const { windowId } = await cdp.send('Browser.getWindowForTarget', { targetId: target.targetId });
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'minimized' } });
    await sleep(1500);
    console.log(`  minimized window (Browser.setWindowBounds): document.hidden ${await ev('document.hidden')} (Xvfb has no window manager to iconify it)`);
    await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } });
    await sleep(1000);
    // another tab in front of the host's: the host's tab is hidden for real
    const front = await cdp.send('Target.createTarget', { url: 'about:blank' });
    await sleep(1500);
    check((await ev('document.hidden')) === true, 'with another tab in front the host tab is hidden (document.hidden)');
    const probeTimers = `(function () { var p = window.__tp = { n: 0 }; (function t() { p.n++; setTimeout(t, 50); })(); })()`;
    await ev(probeTimers);
    const b = await host.stats(), hb = await host.hidden();
    const t0 = now(), tp0 = await ev('window.__tp.n');
    const sampler = startSampler([host, joiner]);
    console.log(`  hidden for ${REAL_SECS} s...`);
    await sleep(REAL_SECS * 1000);
    await sampler.end();
    const t1 = now();
    const a = await host.stats(), ha = await host.hidden();
    const tp1 = await ev('window.__tp.n');
    const d = diff(b, a), h = diff(hb, ha);
    const secs = (t1 - t0) / 1000;
    const hr = rate(sampler.rows[0], 'svFrame', t0, t1), jr = rate(sampler.rows[1], 'clServerFrame', t0, t1);
    // the last minute alone (Chrome's intensive throttling starts after five minutes hidden)
    const lr = rate(sampler.rows[0], 'svFrame', t1 - 60000, t1);
    console.log(`  ${fmt(secs)} s hidden: the page's own 50 ms timer ran ${fmt((tp1 - tp0) / secs)} times/s; ${d.frames} passes (${h.byWake} by a wake, ${h.byTick} by the ticker, ${h.byTimer} by the timer), ` +
      `${d.skippedDraws} screen updates left out, ${d.drawnHidden} drawn, longest gap ${Math.round(ha.maxGapMs)} ms, ticker ${ha.ticker}`);
    check((tp1 - tp0) / secs <= 2, `the browser throttles the hidden tab's timers (${fmt((tp1 - tp0) / secs)} a second instead of 20)`);
    check(hr.rate >= 0.9 * NOMINAL, `the hidden host's server runs ${fmt(hr.rate)} frames/s (>= ${0.9 * NOMINAL}); in the last minute ${fmt(lr.rate)}`);
    check(jr.rate >= 0.9 * NOMINAL, `the joiner receives ${fmt(jr.rate)} snapshots/s (>= ${0.9 * NOMINAL})`);
    check(sampler.rows[1].filter((r) => r.t >= t0 && r.t <= t1).every((r) => r.st.clState === CA_ACTIVE), 'the joiner stayed in the game');
    check(d.drawnHidden === 0 && d.hiddenFrames === d.frames && d.frames > 0, `0 frames drawn while hidden, every pass a hidden pass (${d.hiddenFrames})`);
    // back to the front: animation frames and drawing again
    await cdp.send('Target.closeTarget', { targetId: front.targetId });
    await cdp.send('Target.activateTarget', { targetId: target.targetId });
    await sleep(1500);
    const s1 = await host.stats();
    await sleep(2000);
    const s2 = await host.stats();
    const dd = diff(s1, s2);
    check((await ev('document.hidden')) === false && dd.frames > 30 && dd.hiddenFrames === 0 && dd.skippedDraws === 0, `shown again the host runs from animation frames and draws (${dd.frames} frames in 2 s)`);
    const f = FAULTS.exec(await host.out());
    check(!f, 'host: no fault in its output', f && f[0]);
    await checkNoFaults([joiner]);
  } finally {
    await closeAll([joiner]);
    if (cdp) { try { await cdp.send('Browser.close'); } catch (e2) { /* gone */ } cdp.close(); }
    await sleep(500);
    await stopChild(chrome);
    await relay.stop();
  }
}

// ---- the list ----------------------------------------------------------------------------------------------------

const SCENARIOS = {
  'pair': { desc: 'a browser host and a browser joiner (WebSocket): both in the game, each lists the other, PLAY s', run: pair, transport: 'ws' },
  'pair-wt': { desc: 'the same over WebTransport (the relay\'s -dev-cert)', run: pair, transport: 'wt' },
  'native-joiners': { desc: 'a browser host; q2probe connects and gets rcon cvarlist in fragments; the native client joins', run: nativeJoiners, transport: 'ws' },
  'native-host': { desc: 'q2ded hosts, a browser joiner plays PLAY s', run: nativeHost, transport: 'ws' },
  'impaired': { desc: 'q2ded with VNET_IMPAIR lat=60,jit=20,loss=2 hosts, a browser joiner (WebTransport) plays PLAY s', run: nativeHost, transport: 'wt', impair: 'lat=60,jit=20,loss=2' },
  'hidden-host': { desc: 'the host page hidden (imitated) for PLAY s: its server keeps 90% of 10 frames/s, draws nothing', run: hiddenGame, hide: 'host', transport: 'ws' },
  'hidden-joiner': { desc: 'the joiner page hidden: it keeps receiving snapshots, draws nothing, comes back after a map change', run: hiddenGame, hide: 'joiner', transport: 'wt', mapChange: true },
  'hidden-both': { desc: 'host and joiner hidden (a room whose players all look elsewhere): the ticker keeps the server going', run: hiddenGame, hide: 'both', transport: 'ws' },
  'csp-self': { desc: 'host and joiner hidden on pages with the policy worker-src \'self\': the ticker is web/ticker.js', run: hiddenGame, hide: 'both', transport: 'ws', csp: "worker-src 'self'", cspWorks: true },
  'csp-none': { desc: 'the host hidden on a page with worker-src \'none\': no ticker, each source tried once; the joiner\'s datagrams keep it going', run: hiddenGame, hide: 'host', transport: 'ws', csp: "worker-src 'none'" },
  'hidden-local': { desc: 'a hidden single-player page still pauses (no hidden passes)', run: hiddenLocal },
  'frozen-short': { desc: 'a joiner page frozen for 3 s recovers', run: frozenGame, kind: 'short', transport: 'ws' },
  'frozen-long': { desc: 'a joiner frozen past the host\'s timeout is dropped, and its page says so', run: frozenGame, kind: 'long', transport: 'ws' },
  'frozen-host': { desc: 'the host page frozen: the joiner\'s page says the host stopped answering, then that the game ended', run: frozenGame, kind: 'host', transport: 'ws' },
  'real-hidden': { desc: 'a really hidden host tab (headed Chromium under xvfb-run, another tab in front) for NETPLAY_REAL_SECS', run: realHidden, transport: 'ws', manual: true },
};

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--list')) {
    for (const k of Object.keys(SCENARIOS)) { console.log(`${k.padEnd(16)} ${SCENARIOS[k].desc}`); }
    return 0;
  }
  const names = argv.length ? argv : Object.keys(SCENARIOS).filter((k) => !SCENARIOS[k].manual);
  for (const n of names) { if (!SCENARIOS[n]) { console.error('unknown scenario ' + n + ' (--list)'); return 2; } }
  ensureTools();
  if (SABOTAGE) { console.log(`NETPLAY_SABOTAGE=${SABOTAGE}: the checks it names must fail`); }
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
    killAll();
  }
  return L.summary('netplay');
}

if (require.main === module) {
  main().then((code) => process.exit(code), (err) => { console.error(err); process.exit(1); });
} else {
  // the helpers, for tests/web/lobby.js
  module.exports = {
    RELAY_BIN, Q2DED, QUAKE2, PROBE, DATA, tmpRoot, track, killAll, stopChild, asUser, homeFor, freeUdpPort, ensureTools,
    startRelay, startQ2ded, startNativeClient, runProbe, waitFor, roomCode, waitActive, faults, checkNoFaults, closeAll,
    playersSeen, HIDE_SRC, UNHIDE_SRC, FAULTS, CA_ACTIVE, sleep, now,
  };
}
