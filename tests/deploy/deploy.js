#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
//
// The browser half of tests/deploy/check-deploy.sh: the deployed site as visitors meet it (no test hooks, no test
// server, no testdata mount). Chromium reaches the site under a host name that is not loopback
// (--host-resolver-rules maps it to 127.0.0.1; no proxy: see launch below), so the page behaves as a public one: ?test=1 does nothing.
//
//   [IGNORE_CERT=1] SITE=http://game.example.org:PORT/ NATIVE_ARGS='["+set", ...]' RELAY_UDP=127.0.0.1:PORT node tests/deploy/deploy.js
//
// Checks: the page loads with the files the package has and nothing else; the demo data downloads through the page and
// is kept; ?test=1 (with args=, relay= and files=) changes nothing; one page hosts a game and shows its room code and
// invite link; a second page opens the invite link and joins; both panels list both players; the host's game says
// both entered; every WebSocket the pages open goes to the configured relay only; a native client (the guide's
// command line, NATIVE_ARGS) joins the same room when release/quake2 and xvfb-run exist. Prints one line per check,
// exits 0 only if all passed.
'use strict';
const { chromium } = require('../tools/playwright.js');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const N = require('../web/netplay.js');
const check = (ok, what, detail) => {
  checks++;
  if (ok) { console.log('  ok   ' + what); } else { failures++; console.log('  FAIL ' + what + (detail ? ' (' + detail + ')' : '')); }
  return !!ok;
};
let checks = 0, failures = 0;

const SITE = process.env.SITE;
const RELAY_UDP = process.env.RELAY_UDP || '';
const NATIVE_ARGS = process.env.NATIVE_ARGS ? JSON.parse(process.env.NATIVE_ARGS) : null;
if (!SITE) { console.error('SITE is not set (tests/deploy/check-deploy.sh does)'); process.exit(2); }
const siteUrl = new URL(SITE);
const HOSTNAME = siteUrl.hostname;
const WS = siteUrl.protocol === 'https:' ? 'wss://' : 'ws://';   // an https site (Apache's TLS virtual host) is reached by wss
const sleep = N.sleep;
const waitFor = N.waitFor;

async function openPage(browser, name, url) {
  const m = { name, errors: [], consoleText: [], sockets: [], requests: [], bad: [] };
  m.context = await browser.newContext({ viewport: { width: 1000, height: 900 }, deviceScaleFactor: 1 });
  m.page = await m.context.newPage();
  m.page.on('pageerror', (e) => m.errors.push('pageerror: ' + e.message));
  m.page.on('crash', () => m.errors.push('the page crashed'));
  m.page.on('dialog', (d) => { m.errors.push('dialog: ' + d.message()); d.dismiss().catch(() => {}); });
  m.page.on('console', (c) => m.consoleText.push(c.type() + ': ' + c.text()));
  m.page.on('websocket', (ws) => m.sockets.push(ws.url()));
  m.page.on('request', (r) => m.requests.push(new URL(r.url())));
  m.page.on('response', (r) => { const u = new URL(r.url()); if (r.status() >= 400 && u.pathname !== '/favicon.ico') { m.bad.push(r.status() + ' ' + u.pathname); } });
  m.ev = (f, a) => Promise.race([m.page.evaluate(f, a).catch(() => null), sleep(10000).then(() => null)]);
  m.out = async () => (await m.ev(() => window.q2Out.join('\n'))) || '';
  m.state = () => m.ev(() => window.q2State);
  m.panel = () => m.ev(() => {
    const t = (id) => document.getElementById(id).textContent;
    return { hidden: document.getElementById('room').hidden, code: t('roomcode'), link: document.getElementById('roomlink').value,
      count: t('roomcount'), names: t('roomnames') };
  });
  m.close = async () => { try { await m.context.close(); } catch (e) { /* gone */ } };
  await m.page.goto(url);
  return m;
}
async function ready(m, ms) {
  const t0 = Date.now();
  for (;;) {
    const s = await m.state();
    if (s === 'ready' || s === 'error') { return s; }
    if (Date.now() - t0 > (ms || 120000)) { return 'timeout: ' + s; }
    await sleep(200);
  }
}
async function typeName(m, name) { await m.page.fill('#playername', name); await m.page.dispatchEvent('#playername', 'change'); }
async function panelWith(m, names, max, ms) {
  return waitFor(async () => {
    const p = await m.panel();
    if (!p || p.hidden) { return null; }
    const got = p.names.split(',').map((s) => s.trim()).filter(Boolean).sort();
    return got.join(',') === names.slice().sort().join(',') && p.count.startsWith(`Players: ${names.length} of ${max}`) ? p : null;
  }, ms || 20000);
}

async function main() {
  // No proxy for the browser: everything here is loopback, and a proxy variable in the environment (https_proxy) would
  // otherwise answer a WebSocket to the mapped host name (--no-proxy-server alone did not stop it).
  const env = {};
  for (const k of Object.keys(process.env)) { if (!/proxy/i.test(k)) { env[k] = process.env[k]; } }
  const args = [`--host-resolver-rules=MAP ${HOSTNAME} 127.0.0.1`, '--no-proxy-server'];
  if (process.env.IGNORE_CERT) { args.push('--ignore-certificate-errors'); }   // --server apache: the test's self-signed certificate
  const browser = await chromium.launch({ args, env });
  const all = [];
  try {
    // ---- the host's page, opened with test hooks that must do nothing ----------------------------------------
    const hook = '?test=1&args=' + encodeURIComponent(JSON.stringify(['+map', 'demo1'])) + '&relay=' + encodeURIComponent('ws://evil.example.org/vnet') + '&files=' + encodeURIComponent('baseq2/pak0.pak');
    const host = await openPage(browser, 'host', SITE + hook);
    all.push(host);
    const st = await ready(host);
    check(st === 'ready', 'the host page reaches "ready" (the demo is downloaded, checked and kept)', st);
    check(await host.ev(() => typeof window.q2Test) === 'undefined', '?test=1 on a deployed page: no test hooks (window.q2Test is not there)');
    check(host.consoleText.some((t) => /\?test=1 is ignored/.test(t)), 'the console says once that ?test=1 is ignored', host.consoleText.join(' | ').slice(0, 200));
    check(await host.ev(() => { const b = document.getElementById('hostbtn'); return !!b && !b.disabled && b.getClientRects().length > 0; }), 'the page shows a visible, enabled Host button (args=+map demo1 did not start a game)');
    check((await host.state()) !== 'running', 'no game is running before the player asks (args= ignored)');
    const paths = host.requests.map((u) => u.pathname);
    check(paths.includes('/q2-314-demo-x86.exe'), 'the page downloaded the demo archive from the site', paths.join(' '));
    check(!paths.includes('/baseq2/pak0.pak'), 'files= was ignored: the page asked for no pak');
    check(host.requests.some((u) => u.host === siteUrl.host) && host.bad.length === 0, 'every request to the site was answered (no 404)', host.bad.join(', '));
    const online = await host.ev(() => !document.getElementById('online').hidden);
    check(online === true, 'the config.js relay turned online play on: Host and Join are offered');
    check(!host.sockets.some((u) => /evil/.test(u)), 'relay= in the address opened no connection to another relay', host.sockets.join(' '));

    // ---- host ----------------------------------------------------------------------------------------------------
    await typeName(host, 'hosty');
    await host.page.click('#hostbtn', { timeout: 10000 });
    const code = await waitFor(async () => { const p = await host.panel(); return p && !p.hidden && /^[A-Z2-9]{6}$/.test(p.code) ? p.code : null; }, 60000);
    check(!!code, 'the host page shows a room code in its panel', (await host.out()).slice(-600));
    if (!code) { return; }
    const panel = await host.panel();
    check(panel.link === `${SITE}?join=${code}`, 'the invite link is the site\'s address with ?join=CODE', panel.link);
    check(host.sockets.length >= 1 && host.sockets.every((u) => u.startsWith(WS + HOSTNAME + ':') && u.endsWith('/vnet')), 'the host\'s WebSocket is to the relay named in config.js', host.sockets.join(' '));

    // ---- join from the invite link -----------------------------------------------------------------------------
    const joiner = await openPage(browser, 'joiner', panel.link);
    all.push(joiner);
    check((await ready(joiner)) === 'ready', 'the joiner page (the invite link) reaches "ready"');
    check((await joiner.ev(() => document.getElementById('start').textContent)) === `Click to join room ${code}`, 'the invite link\'s page says "Click to join room CODE"');
    await typeName(joiner, 'joiny');
    await joiner.page.click('#start', { timeout: 10000 });
    check(!!(await panelWith(host, ['hosty', 'joiny'], 4, 60000)), 'the host\'s panel lists both players ("Players: 2 of 4", the start screen\'s default)', JSON.stringify(await host.panel()));
    check(!!(await panelWith(joiner, ['hosty', 'joiny'], 4, 30000)), 'the joiner\'s panel lists both players', JSON.stringify(await joiner.panel()));
    check(!!(await waitFor(async () => /joiny entered the game/.test(await host.out()), 30000)), 'the host\'s game says joiny entered the game');
    check(joiner.sockets.length >= 1 && joiner.sockets.every((u) => u.startsWith(WS + HOSTNAME + ':') && u.endsWith('/vnet')), 'the joiner connected through the same relay only', joiner.sockets.join(' '));

    // ---- a native joiner, the guide's command line --------------------------------------------------------------
    let native = null;
    if (NATIVE_ARGS && fs.existsSync(N.QUAKE2) && spawnSync('which', ['xvfb-run']).status === 0) {
      const args = NATIVE_ARGS.map((a) => a.replace('@CODE@', code));
      native = N.startNativeClient('nativey', { udp: RELAY_UDP }, args.concat(['+set', 'name', 'nativey']));
      const listed = await panelWith(host, ['hosty', 'joiny', 'nativey'], 4, 90000);
      check(!!listed, 'the guide\'s native command joins: the host panel lists three players', JSON.stringify(await host.panel()));
      const entered = await waitFor(async () => /nativey entered the game/.test(await host.out()), 60000);
      check(!!entered, 'the host\'s game says nativey entered the game');
      if (!listed || !entered) { console.log('  native client output (last 2000 characters):\n' + native.text.slice(-2000)); }
      await native.close();
    } else {
      console.log('  note: no native client or no xvfb-run here: the native join is not run');
    }

    // ---- nothing went wrong anywhere ------------------------------------------------------------------------------
    for (const m of all) {
      const f = (m.errors || []).concat((N.FAULTS.exec(await m.out()) || [])[0] || []);
      check(f.length === 0, `${m.name}: no page error and no fault in the game's output`, f.join('; ').slice(0, 300));
    }
    check(all.every((m) => m.bad.length === 0), 'no request of any page was answered with an error', all.map((m) => m.bad.join(',')).join(' '));
  } finally {
    for (const m of all) { await m.close(); }
    await browser.close().catch(() => {});
    N.killAll();
  }
}

main().then(() => {
  console.log(`deploy.js: ${checks - failures} passed, ${failures} failed`);
  process.exit(failures === 0 ? 0 : 1);
}, (e) => { console.log('  FAIL ' + (e && e.stack || e)); console.log(`deploy.js: ${checks - failures} passed, ${failures + 1} failed`); process.exit(1); });
