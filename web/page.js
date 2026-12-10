// SPDX-License-Identifier: GPL-2.0-or-later
//
// The page around the browser build of Yamagi Quake II.
// Adapted from doomlegacy-browser web/page.js (the click-to-start overlay, primeAudio, fit, the IndexedDB sync queue,
// the test hooks and the rule that ?test=1 acts only on a page served from this machine); parts of that follow
// jfsw-browser's page.
//
// Loads quake2.js, puts the game module (baseq2/game.wasm, served next to the page) and the game data into the game's
// data directory /q2, keeps the config and saved games ($HOME/.yq2) in IndexedDB (IDBFS), starts the game from a click
// (so that audio may start) and ends in a clear "the game has ended" state. The game data (web/data.js: the demo
// archive of config.js downloaded, checked and read in the browser, kept in IndexedDB; the player's own files; the 3.20
// point release) and the panel for it (web/dataui.js) are theirs. Hosting and joining online games (the start screen's
// choices, invite links, the room panel, plain words for failures) are web/lobby.js's.
// Pointer lock, Escape under it, browser keys, full screen and the audio unlock are adapted from
// VenKamikaze/doomlegacy-browser web/page.js.
// Game modules (C8b): the page records the SHA-256 of each module it fetched itself from this site (baseq2's, the official
// addons') in Module.q2OfficialGames; the engine runs no other game.wasm unless the player allowed that exact one
// (Module.q2TrustedGames, web/mods.js, which asks before a mod's own code first runs: when it is started from the page,
// and when the engine refused it, Module.q2GameRefused).
//
// Test hooks, only with ?test=1, and ?test=1 acts only on a page served from this machine or when config.js has
// testMode: true:
//   args=JSON|TEXT   game arguments after the page's own (a JSON array, or words split at spaces)
//   files=URL[=PATH],...  fetched into /q2/PATH instead of config.js's data; PATH defaults to the URL's path
//                    (files=/baseq2/pak0.pak goes to /q2/baseq2/pak0.pak); nothing is kept in the browser then
//   idb=off|quota    the data cache fails as a browser without IndexedDB, or one with no room, does (tests)
//   q2Test.setPoint320({size, sha256, paks: [{entry, path, size}]})   (only on a page served from this machine, never by
//                    testMode alone) what the 3.20 .exe is expected to be, so that a stand-in archive can be dropped
//   persist=0        no IndexedDB: config and saved games are in memory only
//   nolock=1         never lock the pointer (a locked pointer stalls headless Chromium)
//   audio=dummy      SDL's dummy audio driver
//   fast=1           test pacing: the page runs the game's frames from MessageChannel messages, not display frames
//                    (Module.q2Fast, Module.q2DriveFrames; src/common/frame.c)
//   relay=URL        the vnet relay's WebSocket URL (ws://HOST:PORT/vnet) in place of config.js's relay, which must
//                    name none, and only on a page served from this machine (see "The relay" below)
//   relay_wt=URL     the relay's WebTransport URL (https://HOST:PORT/vnet), tried first; same rules as relay=
//   relay_cert=HEX   the SHA-256 of a development relay's certificate (-dev-cert), 64 hex digits; same rules
//   impair=SPEC      VNET_IMPAIR for the game's relay connections (lat=60,jit=20,loss=2,seed=3)
//   wakeevery=N      let only every Nth wake from the network run a hidden pass (0: none; a failure proof of the
//                    hidden-tab tests, src/backends/emscripten/web.c)
//   ticker=0         no ticker worker for hidden passes (the same); ticker=blob: only the blob: one, not ticker.js
//   nogate=1         hidden passes without a network game too (a failure proof: a hidden single-player game runs)
//   window.q2State   loading, ready, needdata (no pak0.pak yet: the data panel asks for files), running, ended, error
//   window.q2SyncRequests  how often the game asked for its files to be written to IndexedDB (Sys_SyncPersistent)
//   window.q2Out, q2Err  the game's output lines; window.q2Exit {code, message}; window.q2Starts
//   window.q2Net     the network game as the game last reported it (Module.q2NetStatus) and the line shown
//   window.q2Test    FS, pacing, pacedFrames, readFile, writeFile, listFiles, syncNow, command(text) (a console
//                    command, run before the next frame), stats (Module.q2Stats), hidden (Module.q2Hidden.stat),
//                    netPending (Module.q2NetPending), holdLoad (Module.q2HoldLoad: the game's configstrings
//                    requests wait while it is true)
(function () {
  'use strict';

  var params = new URLSearchParams(location.search);
  var CONFIG = window.Q2_CONFIG || {};

  // ---- Test mode --------------------------------------------------------------------------------------
  // ?test=1 and every hook it turns on act only when config.js has testMode: true, or when the page is served from
  // this machine (a loopback host name: scripts/serve-wasm.sh and the tests). On a deployed page with testMode false
  // ?test=1 does nothing: otherwise a crafted link could hand a visitor's game any command line (args=).
  var LOOPBACK_RE = /^(localhost|127(\.[0-9]{1,3}){3}|\[::1\]|::1)$/i;
  var TEST_ASKED = params.get('test') === '1';
  var LOOPBACK = LOOPBACK_RE.test(location.hostname);
  var TEST = TEST_ASKED && (LOOPBACK || CONFIG.testMode === true);
  if (TEST_ASKED && !TEST) { console.warn('?test=1 is ignored: this page is not served from this machine and config.js does not set testMode: true.'); }
  var PERSIST = !(TEST && params.get('persist') === '0');
  var NOLOCK = TEST && params.get('nolock') === '1';

  // ---- The relay --------------------------------------------------------------------------------------
  // Adapted from doomlegacy-browser web/page.js. The relay is config.js's (Q2_CONFIG.relay), and nothing else: when
  // it names one, relay=, relay_wt= and relay_cert= in the address are ignored (a page with testMode: true acts on
  // ?test=1, and a crafted link must not send its visitors to another relay). When config.js names none, a test page
  // (?test=1) served from this machine (a loopback host name) may take one from the address; anywhere else no network
  // game is offered. The game gets the relay in its environment (Q2_NET_RELAY, ...), and its relay settings are
  // read-only (src/backends/generic/net_vnet.c): no command line from a link, no console command can change them.
  // impair= is a test hook like the others.
  var MAX_RELAY = 255;
  // The scheme in lower case: vnet compares it case-sensitively.
  var RELAY_RE = /^wss?:\/\/(\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(:[0-9]{1,5})?\/[\x21-\x7e]*$/;
  var NET = { relay: '', relayWt: '', relayCert: '', impair: '', note: '', locked: false };
  (function () {
    var cfg = CONFIG.relay;
    if (cfg) {
      NET.locked = true;
      if (typeof cfg !== 'string') { NET.note = 'config.js: relay must be a string, ws://HOST:PORT/vnet: no network game is offered.'; }
      else if (cfg.length > MAX_RELAY) { NET.note = 'config.js: relay is ' + cfg.length + ' characters long (at most ' + MAX_RELAY + '): no network game is offered.'; }
      else if (!RELAY_RE.test(cfg)) { NET.note = 'config.js: relay is not a ws:// or wss:// URL in lower case (wss://HOST/vnet): no network game is offered.'; }
      else { NET.relay = cfg; }
    }
    if (NET.note) { console.warn(NET.note); }
    if (!TEST) { return; }
    function knob(name, max, re, what) {
      var v = params.get(name);
      if (v === null || v === '') { return ''; }
      if (name !== 'impair') {
        if (!LOOPBACK) { console.warn('Ignored ' + name + '= in the address: it acts only on a page served from this machine (localhost, 127.x.x.x, ::1).'); return ''; }
        if (NET.locked) { console.warn('Ignored ' + name + '= in the address: config.js names a relay, and only it is used.'); return ''; }
      }
      if (v.length > max || !re.test(v)) { console.warn('Ignored ' + name + '= in the address: ' + what); return ''; }
      return v;
    }
    var r = knob('relay', MAX_RELAY, RELAY_RE, 'give the relay as ws://HOST:PORT/vnet or wss://HOST/vnet, the scheme in lower case');
    if (r) { NET.relay = r; }
    NET.relayWt = knob('relay_wt', MAX_RELAY, /^https:\/\/[\x21-\x7e]+$/, 'give the WebTransport address as https://HOST:PORT/vnet');
    NET.relayCert = knob('relay_cert', 64, /^[0-9a-fA-F]{64}$/, 'give the certificate hash as 64 hex digits');
    NET.impair = knob('impair', 120, /^[a-z]+=[0-9.]+(,[a-z]+=[0-9.]+)*$/, 'for example lat=30,jit=10,loss=3,seed=7');
  })();

  var DATA_DIR = '/q2';                 // the game's -datadir
  var HOME = '/home/web_user';
  var HOME_DIR = HOME + '/.yq2';        // Sys_GetHomeDir(): config, saved games, the console log
  var CLOSE_DELAY_MS = 10;

  var canvas = document.getElementById('canvas');
  var overlay = document.getElementById('overlay');
  var statusEl = document.getElementById('status');
  var progressEl = document.getElementById('progress');
  var startBtn = document.getElementById('start');
  var stageEl = document.getElementById('stage');
  var fullscreenBtn = document.getElementById('fullscreen');
  var reloadBtn = document.getElementById('reload');
  var helpEl = document.getElementById('help');
  var testInfoEl = document.getElementById('testinfo');
  var netEl = document.getElementById('net');

  var FS = null;
  var running = false;
  var ended = false;
  var storageNote = '';
  var exitedAt = 0;

  window.q2State = 'loading';
  window.q2Starts = 0;
  window.q2Out = [];
  window.q2Err = [];
  window.q2Syncs = 0;
  function setState(s) { window.q2State = s; }

  function showStatus(text, isError) {
    statusEl.textContent = text;
    statusEl.className = isError ? 'error' : '';
  }
  function describe(e) { return (e && (e.message || e.name)) ? (e.message || e.name) : String(e); }

  // The end: a message and a reload button, never a frozen picture.
  // The game's hidden-tab driver (src/backends/emscripten/web.c) must not call into a runtime that has ended.
  function stopHidden() {
    if (Module && Module.q2Hidden) { Module.q2Hidden.stop(); }
  }
  function finish(message, isError, replace) {
    stopHidden();
    if (ended && !replace) { return; }
    ended = true;
    running = false;
    setState(isError ? 'error' : 'ended');
    overlay.hidden = false;
    stageEl.classList.remove('running');
    progressEl.hidden = true;
    startBtn.hidden = true;
    helpEl.hidden = true;
    fullscreenBtn.hidden = true;
    if (document.fullscreenElement) { document.exitFullscreen().catch(function () {}); }
    if (window.Q2DataUI) { Q2DataUI.ended(); }
    if (document.pointerLockElement) { document.exitPointerLock(); }
    if (window.Q2Lobby) { Q2Lobby.ended(); }
    showStatus(message, isError);
    reloadBtn.hidden = false;
    reloadBtn.focus();
  }
  reloadBtn.addEventListener('click', function () { location.reload(); });

  function capped(arr, max) { if (arr.length > max) { arr.splice(0, max / 2); } return arr; }

  var Module = {
    canvas: canvas,
    print: function (text) {
      console.log(text);
      capped(window.q2Out, 20000).push(text);
    },
    printErr: function (text) {
      console.warn(text);
      capped(window.q2Err, 20000).push(text);
    },
    preRun: [function (m) {
      // the environment is read when the runtime starts
      m.ENV.HOME = HOME;
      if (TEST && params.get('audio') === 'dummy') { m.ENV.SDL_AUDIODRIVER = 'dummy'; }
      // The relay (above) and the test knobs for it: the game reads them once, at its start.
      if (NET.relay) { m.ENV.Q2_NET_RELAY = NET.relay; }
      if (NET.relayWt) { m.ENV.Q2_NET_RELAY_WT = NET.relayWt; }
      if (NET.relayCert) { m.ENV.Q2_NET_RELAY_CERTHASH = NET.relayCert; }
      if (NET.impair) { m.ENV.VNET_IMPAIR = NET.impair; }
    }],
    onRuntimeInitialized: function () { prepare().catch(function (e) { finish('Could not start: ' + describe(e), true); }); },
    // exit() was called: Sys_Quit (status 0) or Sys_Error (Module.q2ExitMessage says why), src/backends/unix/system.c.
    onExit: function (code) {
      stopHidden();
      var why = Module.q2ExitMessage || '';
      window.q2Exit = { code: code, message: why };
      exitedAt = performance.now();
      stopSyncing();
      var msg = code === 0 ? 'The game has ended.' : 'The game stopped with an error' + (why ? ':\n' + why : ' (exit status ' + code + ').');
      msg += '\nReload the page to play again.';
      syncNow().then(function () { finish(msg, code !== 0); },
                     function () { finish(msg + '\n(Saving to the browser failed.)', code !== 0); });
    },
    onAbort: function (what) {
      stopHidden();
      finish('The game crashed: ' + describe(what) + '\nReload the page to try again.', true);
    },
    // SHA-256 -> path of the game modules this page fetched from its own site (the engine runs these, and the mods the
    // player allowed: Module.q2TrustedGames, web/mods.js)
    q2OfficialGames: {}
  };
  // Test pacing (fast=1): the page runs the game's frames itself, one per MessageChannel message, instead of one per
  // display frame (src/common/frame.c, Sys_WebFrame). Messages are not throttled in a hidden tab: later chunks wake
  // the game this way while the tab is hidden. Module.q2Pacing counts the frames run so.
  if (TEST && params.get('fast') === '1') {
    Module.q2Fast = 1;
    Module.q2DriveFrames = function (frame) {
      var ch = new MessageChannel();
      var stat = Module.q2Pacing = { how: 'message', frames: 0 };
      ch.port1.onmessage = function () {
        if (ended) { return; }
        stat.frames++;
        try {
          frame();
        } catch (e) {
          if (e && e.name === 'ExitStatus') { return; }     // exit(): Module.onExit says the rest
          if (e === 'unwind') { ch.port2.postMessage(0); return; }
          throw e;                                         // the page's error handler shows it; no more frames
        }
        ch.port2.postMessage(0);
      };
      ch.port2.postMessage(0);
    };
  }

  // Failure proofs of the hidden-tab tests (src/backends/emscripten/web.c): fewer or no wakes, no ticker worker.
  if (TEST && params.get('wakeevery') !== null) { Module.q2WakeEvery = +params.get('wakeevery') | 0; }
  if (TEST && params.get('ticker') === '0') { Module.q2NoTicker = 1; }
  if (TEST && params.get('nogate') === '1') { Module.q2NoGate = 1; }
  // The ticker worker's file (web/ticker.js, next to this page), else web.c makes it from a blob: URL.
  Module.q2TickerUrl = TEST && params.get('ticker') === 'blob' ? '' : 'ticker.js';

  // ---- The network game, as the game reports it -------------------------------------------------------
  // Module.q2NetStatus(st) after a change (src/backends/emscripten/web.c): st.host and st.join are the rooms ({state:
  // off, connecting, ready, failed; room, wanted, self, transport, error, max, retryMs}), st.client the client's state,
  // st.ended how its last game with another machine ended. Module.q2Stats.clSilentMs says how long the host has been
  // silent. One line under the picture says it in words; window.q2Net keeps it for the tests.
  window.q2Net = { status: null, text: '' };
  var SILENT_MS = 3000;
  function netText(st) {
    if (!st) { return ''; }
    var h = st.host, j = st.join, lines = [];
    var stats = Module.q2Stats || {};
    var playing = st.client === 'connected' || st.client === 'active';
    if (h.state === 'connecting') { lines.push('Creating a room on the relay...'); }
    else if (h.state === 'ready' && st.announced !== h.room) {
      // the code is given out once the host's own player is in the game (web/lobby.js says why)
      lines.push('The room is ready; its code shows once your game has loaded.');
    } else if (h.state === 'ready') {
      lines.push('Hosting room ' + h.room + ' (' + h.transport + '): others join with the code ' + h.room + '.');
    } else if (h.state === 'failed' && h.error) {
      lines.push('No room: ' + h.error + '.' + (h.retryMs >= 0 ? ' A new room in ' + Math.round(h.retryMs / 1000) + ' s.' : ''));
    }
    if (st.ended && st.client === 'disconnected') {
      lines.push('The network game ended: ' + st.ended + '.');
    } else if (j.state === 'connecting' && st.client === 'connecting') {
      lines.push('Joining room ' + j.wanted + '...');
    } else if (j.state === 'ready' && playing) {
      lines.push('In room ' + j.room + ' (' + j.transport + ').');
    } else if (j.state === 'failed' && j.error && st.client !== 'disconnected') {
      lines.push('Room ' + j.wanted + ': ' + j.error + '.');
    }
    if (playing && st.server !== 'localhost' && stats.clSilentMs > SILENT_MS) {
      // Silent since (shortly after) this page thawed from a freeze: the page went silent, not the host.
      if (stats.freezeMs >= SILENT_MS && stats.sinceThawMs >= 0 && stats.sinceThawMs - stats.clSilentMs < 2000) {
        lines.push('This page was frozen for ' + Math.round(stats.freezeMs / 1000) + ' s: the host may have dropped this player.');
      } else {
        lines.push('The host stopped answering ' + Math.floor(stats.clSilentMs / 1000) + ' s ago.');
      }
    }
    return lines.join(' ');
  }
  function showNet() {
    var text = netText(window.q2Net.status);
    window.q2Net.text = text;
    if (netEl.textContent !== text) { netEl.textContent = text; }
    netEl.hidden = !text;
    netEl.className = /ended|stopped answering|was frozen|No room|Room [A-Z0-9]{6}:/.test(text) ? 'trouble' : '';
  }
  Module.q2NetStatus = function (st) {
    window.q2Net.status = st;
    showNet();
    if (window.Q2Lobby) { Q2Lobby.netStatus(st); }     // the room panel, the plain words (web/lobby.js)
  };
  Module.q2NetRoom = function (code) { window.q2Net.room = code; };
  // The game wrote its config or a saved game (Sys_SyncPersistent, src/backends/emscripten/web.c): write to IndexedDB
  // a moment from now (the game writes several files in a row). The close hook below is the safety net.
  window.q2SyncRequests = 0;
  Module.q2SyncPersistent = function () {
    window.q2SyncRequests++;
    if (!PERSIST || !syncing) { return; }
    clearTimeout(closeTimer);
    closeTimer = setTimeout(function () { syncNow().catch(function () {}); }, CLOSE_DELAY_MS);
  };
  setInterval(function () { if (running && window.q2Net.status) { showNet(); } }, 500);

  // A trap in WebAssembly would otherwise freeze the picture. Errors from elsewhere (an extension) are logged.
  function fromGame(err, file) {
    if (typeof WebAssembly !== 'undefined' && err instanceof WebAssembly.RuntimeError) { return true; }
    var where = (file || '') + ' ' + ((err && err.stack) || '');
    return /(^|\/)(quake2|page)\.(js|wasm)/.test(where) || /quake2\.wasm|game\.wasm/.test(where);
  }
  function gameError(err, file) {
    if (!fromGame(err, file)) { return false; }
    if (err && err.name === 'ExitStatus') { return false; }     // how exit() unwinds
    if (running) { return true; }
    return exitedAt > 0 && performance.now() - exitedAt < 250;
  }
  window.addEventListener('error', function (e) {
    if (gameError(e.error, e.filename)) { finish('Something went wrong: ' + describe(e.error || e) + '\nReload the page to try again.', true, true); }
    else { console.warn('page error (not from the game):', describe(e.error || e)); }
  });
  window.addEventListener('unhandledrejection', function (e) {
    if (gameError(e.reason)) { finish('Something went wrong: ' + describe(e.reason) + '\nReload the page to try again.', true, true); return; }
    console.warn('unhandled rejection (not from the game):', describe(e.reason));
  });

  // ---- Files ------------------------------------------------------------------------------------------

  function exists(path) { try { FS.stat(path); return true; } catch (e) { return false; } }
  function mkdirs(path) {
    var at = '';
    path.split('/').filter(Boolean).forEach(function (part) {
      at += '/' + part;
      if (!exists(at)) { FS.mkdir(at); }
    });
  }
  function syncfs(populate) {
    return new Promise(function (resolve, reject) {
      FS.syncfs(populate, function (err) { if (err) { reject(err); } else { resolve(); } });
    });
  }

  // What is in the persisted folder, without the console log (the game keeps it open and writes it all the time).
  function walk(dir, out) {
    FS.readdir(dir).forEach(function (name) {
      if (name === '.' || name === '..') { return; }
      var p = dir + '/' + name;
      var st;
      try { st = FS.stat(p); } catch (e) { return; }
      if (FS.isDir(st.mode)) { walk(p, out); } else if (name !== 'qconsole.log') { out.push(p + ':' + st.size + ':' + (+st.mtime)); }
    });
    return out;
  }
  function persistSignature() { return walk(HOME_DIR, []).sort().join('|'); }

  // The IndexedDB sync queue (doomlegacy-browser): a request that arrives while a write is running is not dropped,
  // one more write follows it (several requests share that one), and the promise settles when the write that covers
  // this request has finished.
  var lastSignature = '';
  var writing = false;
  var current = Promise.resolve();
  var queued = null;
  var syncTimer = 0;
  var closeTimer = 0;

  function run() {
    writing = true;
    var sig = persistSignature();
    current = syncfs(false).then(function () { lastSignature = sig; window.q2Syncs++; writing = false; },
      function (e) { writing = false; console.warn('Saving to the browser failed:', e); throw e; });
    return current;
  }
  function syncNow() {
    if (!PERSIST) { return Promise.resolve(); }
    if (!writing) { return run(); }
    if (!queued) {
      var go = function () { queued = null; return run(); };
      queued = current.then(go, go);
    }
    return queued;
  }
  function syncIfChanged() { if (persistSignature() !== lastSignature) { syncNow().catch(function () {}); } }

  var syncing = false;
  function startSyncing() {
    if (!PERSIST || syncing) { return; }
    syncing = true;
    lastSignature = persistSignature();
    // The game writes its files with plain C file calls. Watch the closes of files opened for writing in the
    // persisted folder (config.cfg, a saved game) and write to IndexedDB a moment after the last one.
    var realClose = FS.close;
    FS.close = function (stream) {
      var path = stream && stream.path;
      var wrote = stream && (stream.flags & 3) !== 0;
      var r = realClose.apply(FS, arguments);
      if (wrote && path && path.indexOf(HOME_DIR + '/') === 0 && !/\/qconsole\.log$/.test(path)) {
        clearTimeout(closeTimer);
        closeTimer = setTimeout(function () { syncNow().catch(function () {}); }, CLOSE_DELAY_MS);
      }
      return r;
    };
    // A safety net for anything changed without a close.
    syncTimer = setInterval(syncIfChanged, 1000);
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'hidden') { syncIfChanged(); } });
    window.addEventListener('pagehide', syncIfChanged);
  }
  function stopSyncing() { clearInterval(syncTimer); }

  function fetchBytes(url, label) {
    return fetch(url).then(function (resp) {
      if (!resp.ok) { throw new Error(label + ': ' + url + ' answered ' + resp.status + ' ' + resp.statusText); }
      var total = +resp.headers.get('content-length') || 0;
      if (!resp.body || !resp.body.getReader) { return resp.arrayBuffer().then(function (b) { return new Uint8Array(b); }); }
      var reader = resp.body.getReader();
      var chunks = [];
      var got = 0;
      function pump() {
        return reader.read().then(function (r) {
          if (r.done) { return; }
          chunks.push(r.value);
          got += r.value.length;
          if (total) {
            progressEl.hidden = false;
            progressEl.value = 100 * got / total;
            showStatus(label + ': ' + (got / 1048576).toFixed(1) + ' of ' + (total / 1048576).toFixed(1) + ' MB');
          }
          return pump();
        });
      }
      return pump().then(function () {
        var out = new Uint8Array(got);
        var at = 0;
        chunks.forEach(function (c) { out.set(c, at); at += c.length; });
        progressEl.hidden = true;
        return out;
      });
    }, function (e) { throw new Error(label + ': could not fetch ' + url + ' (' + describe(e) + ')'); });
  }

  // Plain files to put into the data directory: the test hook's files=URL[=PATH],... or config.js's data.files when it
  // names no demo archive (a development setup: nothing is checked or kept). null: the demo archive and the player's
  // own files (web/data.js).
  function plainFiles() {
    if (TEST && params.get('files') !== null) {
      return params.get('files').split(',').filter(Boolean).map(function (item) {
        var eq = item.indexOf('=');
        var url = eq < 0 ? item : item.slice(0, eq);
        var path = eq < 0 ? decodeURIComponent(new URL(url, location.href).pathname) : item.slice(eq + 1);
        return { url: url, path: path };
      });
    }
    var d = CONFIG.data || {};
    return !d.demo && d.files && d.files.length ? d.files : null;
  }

  // The data=URL links of the page address (repeatable; web/data.js loadLinks: this site only, installed like an upload).
  // Resolves the text for the status line ('' when there are none), { text, error } as web/dataui.js gives it.
  function linkStep() {
    var values = params.getAll('data');
    if (!values.length) { return Promise.resolve({ text: '', error: false }); }
    // opt-in: only under the path prefixes config.js's dataLinks lists (data-hosting.md)
    var pf = Q2Data.linkPrefixes(CONFIG.dataLinks);
    pf.bad.forEach(function (n) { console.warn('config.js: ' + n); });
    if (!pf.ok.length) {
      console.info('This site does not accept data links (config.js has no dataLinks): the data= in the address is ignored.');
      return Promise.resolve({ text: 'This site does not accept data links, so the data= in the address was ignored.', error: false });
    }
    showStatus('Fetching the game files named by the page address...');
    return Q2DataUI.links(values, showProgress, pf.ok);
  }

  // A path below the data directory: no '..', no empty parts.
  function dataPath(p) {
    var parts = String(p).split('/').filter(Boolean);
    if (!parts.length || parts.some(function (x) { return x === '.' || x === '..'; })) { throw new Error('bad data path ' + p); }
    return DATA_DIR + '/' + parts.join('/');
  }

  var DATA_HOOKS = {
    idb: TEST ? (params.get('idb') || '') : '',
    // the engine's own check of a game module's imports (src/backends/unix/system.c), once the engine has loaded
    checkGame: function (bytes) { return typeof Module.q2CheckGameModule === 'function' ? Module.q2CheckGameModule(bytes) : null; }
  };
  var P320 = null;                      // a test page's own idea of the 3.20 .exe (q2Test.setPoint320)

  function showProgress(p) {
    if (p.total && p.done !== undefined) {
      progressEl.hidden = false;
      progressEl.value = 100 * p.done / p.total;
    } else if (p.phase === 'download') { progressEl.hidden = false; }
    if (p.text) { showStatus(p.text); }
  }

  // Writes everything kept in the browser into the game's data directory (a file the page keeps wins over the build's)
  // and tells the lobby which games and maps there are.
  function installKept() {
    return Q2Data.install(FS, DATA_DIR, mkdirs, DATA_HOOKS, showProgress).then(function (files) {
      return addonModules().then(function () { return files; });
    }).then(function (files) {
      if (window.Q2Lobby) { Q2Lobby.dataReady(FS, DATA_DIR); }
      return files;
    });
  }

  // Data in place: the start button, or (no pak0.pak) the data panel asking for files.
  function dataIsIn(note, error) {
    startSyncing();
    progressEl.hidden = true;
    var have = exists(DATA_DIR + '/baseq2/pak0.pak');
    if (window.Q2DataUI) { Q2DataUI.refresh(); }
    if (have) {
      setState('ready');
      showStatus(note || storageNote);
      startBtn.hidden = false;
      // the lobby may hide it again (?host or ?join on a page that can't play online)
      if (window.Q2Lobby) { Q2Lobby.dataReady(FS, DATA_DIR); }
      if (!startBtn.hidden) { startBtn.focus(); }
    } else {
      setState('needdata');
      startBtn.hidden = true;
      showStatus((note ? note + '\n' : '') + 'The game needs its data (pak0.pak). Use your own Quake II files below' + (CONFIG.data && CONFIG.data.demo ? ', or try the demo again.' : '.'), !!error);
      if (window.Q2DataUI) { Q2DataUI.needData(); }
    }
  }

  // The official addons' game modules (ctf, xatrix, rogue: <dir>/game.wasm next to the page, when the build has them, C8)
  // go into their game directories, but only for a directory that has a pak (a page with the demo only never fetches
  // the 1.5 MB of them). Called after the data is installed, and again when data is added. A 404, an error or something
  // that is not WebAssembly just means "not offered": web/lobby.js offers an addon only with both its data and its
  // module, and a build without addons works as before.
  var ADDON_DIRS = ['ctf', 'xatrix', 'rogue'];
  // The SHA-256 of a module the page fetched from this site, recorded as one of the site's own (see the top).
  function sha256hex(bytes) {
    if (window.Q2Data) { return Q2Data.sha256(bytes); }
    return crypto.subtle.digest('SHA-256', bytes).then(function (d) {
      return Array.prototype.map.call(new Uint8Array(d), function (x) { return (x < 16 ? '0' : '') + x.toString(16); }).join('');
    });
  }
  function official(bytes, path) {
    return sha256hex(bytes).then(function (hex) { Module.q2OfficialGames[hex] = path; });
  }
  function hasPak(dir) {
    try { return FS.readdir(dir).some(function (n) { return /\.(pak|pk3)$/i.test(n); }); } catch (e) { return false; }
  }
  function addonModules() {
    return Promise.all(ADDON_DIRS.map(function (g) {
      var dir = DATA_DIR + '/' + g;
      if (!hasPak(dir) || exists(dir + '/game.wasm')) { return null; }
      return fetch(g + '/game.wasm').then(function (resp) {
        return resp.ok ? resp.arrayBuffer() : null;
      }).then(function (buf) {
        if (!buf) { return; }
        var b = new Uint8Array(buf);
        // a server answering a missing file with its home page is not a game module
        if (b.length < 8 || b[0] !== 0 || b[1] !== 0x61 || b[2] !== 0x73 || b[3] !== 0x6d) { console.warn(g + '/game.wasm is not a WebAssembly module: ' + g + ' is not offered'); return; }
        return official(b, g + '/game.wasm').then(function () { FS.writeFile(dir + '/game.wasm', b); });
      }).catch(function (e) { console.warn('no game module for ' + g + ':', describe(e)); });
    }));
  }

  function prepare() {
    FS = Module.FS;
    mkdirs(DATA_DIR + '/baseq2');
    mkdirs(HOME_DIR);
    var ready = Promise.resolve();
    if (PERSIST) {
      FS.mount(Module.IDBFS, {}, HOME_DIR);
      showStatus('Loading saved settings...');
      // Private windows and blocked site data can make IndexedDB fail: play without keeping anything.
      ready = syncfs(true).catch(function (e) {
        PERSIST = false;
        storageNote = 'Saved games and settings will not be kept: this browser would not let the page use its storage (' + describe(e) + ').';
        console.warn('IndexedDB unavailable:', e);
      });
    }
    return ready.then(function () {
      // The game module is part of the build, served next to the page.
      return fetchBytes('baseq2/game.wasm', 'The game module').then(function (b) {
        return official(b, 'baseq2/game.wasm').then(function () { FS.writeFile(DATA_DIR + '/baseq2/game.wasm', b); });
      });
    }).then(function () {
      var plain = plainFiles();
      if (plain) {
        return plain.reduce(function (p, f) {
          return p.then(function () {
            var dest = dataPath(f.path);
            return fetchBytes(f.url, 'Game data ' + f.path).then(function (b) {
              mkdirs(dest.slice(0, dest.lastIndexOf('/')));
              FS.writeFile(dest, b);
            });
          });
        }, Promise.resolve()).then(function () {
          // data= links work beside the test hook's files too: the kept copy then also goes into the data directory
          return params.getAll('data').length ? linkStep().then(function (l) { return installKept().then(function () { return l; }); }) : { text: '', error: false };
        }).then(function (l) { return addonModules().then(function () { dataIsIn(l.text, l.error); }); });
      }
      var demo = CONFIG.data && CONFIG.data.demo;
      var problem = '';
      var step = demo ? Q2Data.loadDemo(demo, DATA_HOOKS, showProgress).catch(function (e) {
        // no demo (not hosted, damaged, no room to keep it): the player's own files still work
        problem = describe(e);
        if (window.Q2DataUI) { Q2DataUI.demoFailed(e); }
        console.warn('the demo could not be loaded:', problem);
      }) : Promise.resolve();
      var linked = { text: '', error: false };
      return step.then(function () { return linkStep(); }).then(function (l) {
        linked = l;
        showStatus('Preparing the game data...');
        return installKept();
      }).then(function () {
        var note = [problem ? 'The demo could not be loaded: ' + problem : '', linked.text].filter(Boolean).join('\n');
        dataIsIn(note, !!problem || linked.error);
      });
    });
  }

  // For web/dataui.js: a mod was removed from the browser's copy (Q2Data.removeDir): out of the data directory too.
  function rmTree(path) {
    var st;
    try { st = FS.stat(path); } catch (e) { return; }
    if (FS.isDir(st.mode)) {
      FS.readdir(path).forEach(function (n) { if (n !== '.' && n !== '..') { rmTree(path + '/' + n); } });
      FS.rmdir(path);
    } else { FS.unlink(path); }
  }
  function dataRemoved(dir) {
    if (!FS || running || !/^[a-z0-9_]{1,32}$/.test(dir) || ['baseq2', 'ctf', 'xatrix', 'rogue'].indexOf(dir) >= 0) { return; }
    rmTree(DATA_DIR + '/' + dir);
    if (window.Q2Lobby) { Q2Lobby.dataReady(FS, DATA_DIR); }
  }

  // For web/dataui.js: more data was added (or all forgotten): put it into the data directory, then the state follows.
  function dataChanged() {
    return installKept().then(function () {
      var have = exists(DATA_DIR + '/baseq2/pak0.pak');
      if (have && window.q2State === 'needdata') { dataIsIn(''); }
      else if (window.Q2DataUI) { Q2DataUI.refresh(); }
      return have;
    });
  }

  // ---- Running ----------------------------------------------------------------------------------------

  function gameArgs() {
    // A 640x480 window: SDL makes the canvas that size, and the page scales it to the window (fit).
    var a = ['-datadir', DATA_DIR, '+set', 'vid_fullscreen', '0', '+set', 'r_mode', '4'];
    if (!TEST) { return a; }
    var extra = params.get('args') || '';
    if (/^\s*\[/.test(extra)) { try { return a.concat(JSON.parse(extra).map(String)); } catch (e) { /* as words */ } }
    return a.concat(extra.split(/\s+/).filter(Boolean));
  }

  // The audio must start inside the click: the page makes the AudioContext here and hands it to SDL, which uses
  // Module.SDL3.audioContext when it is there (SDL_emscriptenaudio.c).
  function primeAudio() {
    if (TEST && params.get('audio') === 'dummy') { return; }
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) { return; }
    try {
      var ctx = new AC();
      if (ctx.state === 'suspended') { ctx.resume().catch(function () {}); }
      Module.SDL3 = Module.SDL3 || {};
      Module.SDL3.audioContext = ctx;
    } catch (e) { console.warn('could not create the audio context in the click:', e); }
  }

  // Starts the game (the start button, or web/lobby.js). A mod's own program code first needs the player's yes
  // (web/mods.js): resolves true once the game runs, false if it did not start.
  function start() {
    if (running || ended || window.q2State !== 'ready') { return Promise.resolve(false); }
    var game = window.Q2Lobby ? Q2Lobby.gameToRun() : '';
    if (!game || !window.Q2Mods) { return Promise.resolve(launch()); }
    startBtn.disabled = true;
    return Q2Mods.gate(FS, DATA_DIR, game).then(function (ok) {
      startBtn.disabled = false;
      if (!ok) { if (!startBtn.hidden) { startBtn.focus(); } return false; }
      return launch();
    }, function (e) { startBtn.disabled = false; showStatus('The mod could not be checked: ' + describe(e), true); return false; });
  }
  function launch() {
    if (running || ended || window.q2State !== 'ready') { return false; }
    startBtn.hidden = true;
    overlay.hidden = true;
    helpEl.hidden = false;
    stageEl.classList.add('running');
    fullscreenBtn.hidden = !stageEl.requestFullscreen;
    running = true;
    window.q2Starts++;
    setState('running');
    canvas.focus();
    fit();
    primeAudio();
    var lobbyArgs = window.Q2Lobby ? Q2Lobby.args() : [];
    // a network game asked for: the game runs while the page is hidden until it is under way (web.c), even if the
    // player switches to another tab before the game's first frame
    if (window.Q2Lobby && Q2Lobby.wantsNet()) { Module.q2NetPending = performance.now(); }
    if (window.Q2Lobby) { Q2Lobby.started(); }
    try {
      Module.callMain(gameArgs().concat(lobbyArgs));
    } catch (e) {
      if (e === 'unwind') { return true; }                  // the main loop took over, as it should
      if (e && e.name === 'ExitStatus') { return true; }    // exit(), reported by onExit
      finish('The game could not start: ' + describe(e), true);
    }
    return true;
  }
  startBtn.addEventListener('click', start);

  // ---- Canvas size ------------------------------------------------------------------------------------

  // The picture is the video mode the game chose; scale it to the window, keeping its shape. SDL sets the canvas
  // size itself, so this runs from outside, now and then.
  function fit() {
    var w = canvas.width, h = canvas.height;
    if (!w || !h) { return; }
    var below = 0;
    Array.prototype.forEach.call(document.body.children, function (el) {
      if (el.id === 'stage' || el.tagName === 'SCRIPT' || el.hidden) { return; }
      var cs = getComputedStyle(el);
      below += el.offsetHeight + (parseFloat(cs.marginTop) || 0) + (parseFloat(cs.marginBottom) || 0);
    });
    var availW = document.documentElement.clientWidth - 32;
    var availH = window.innerHeight - below - 32;
    if (document.fullscreenElement === stageEl) {            // the game alone on the screen: all of it
      availW = window.innerWidth;
      availH = window.innerHeight;
    }
    var scale = Math.max(0.25, Math.min(availW / w, availH / h));
    canvas.style.width = Math.floor(w * scale) + 'px';
    canvas.style.height = Math.floor(h * scale) + 'px';
  }
  window.addEventListener('resize', fit);
  setInterval(fit, 500);
  fit();

  // SDL makes a window by setting the canvas to 1x1 and then reading its CSS size: a canvas the page sizes with CSS
  // becomes a window of that size, and the game's video mode is no longer the canvas's. The page's scaling is not
  // meant that way, so it is dropped whenever the canvas is set to 1x1 (a new window: start, vid_restart) and put
  // back once the canvas has its size.
  ['width', 'height'].forEach(function (prop) {
    var d = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, prop);
    if (!d || !d.set) { return; }
    Object.defineProperty(canvas, prop, {
      configurable: true,
      enumerable: true,
      get: function () { return d.get.call(this); },
      set: function (v) {
        if (+v === 1) { canvas.style.width = ''; canvas.style.height = ''; }
        d.set.call(this, v);
        if (+v !== 1) { setTimeout(fit, 0); }
      }
    });
  });

  // ---- Keys the browser would use --------------------------------------------------------------------------
  // Adapted from VenKamikaze/doomlegacy-browser web/page.js.
  // While the game runs, the keys it uses must not scroll or navigate the page: arrows, Tab (focus), Backspace (back, in
  // old browsers), page keys, F1 to F10 (F1 is help in some browsers, F5 reloads and is a game key) with Alt held too
  // (Alt+Left is "back"). F11 is the page's full screen, below. F12 (developer tools) and Ctrl+R, Ctrl+L stay the
  // browser's; so does Ctrl+W and the rest the page cannot take. Not the keys that type text (Space, ' and /): stopping
  // the default of their keydown would stop the keypress SDL types the console with, so those are stopped at keypress,
  // which is where Firefox starts its quick find (' and /) and where a page scrolls on Space.
  var GAME_KEYS = /^(Arrow(Up|Down|Left|Right)|Tab|Backspace|Page(Up|Down)|Home|End|F([1-9]|10|11))$/;
  // SDL keeps the default of every key it handles, which would take F12 and Ctrl+R from the browser: those never reach it.
  function browserKey(e) {
    return e.code === 'F12' || ((e.ctrlKey || e.metaKey) && (e.code === 'KeyR' || e.code === 'KeyL'));
  }
  ['keydown', 'keyup', 'keypress'].forEach(function (type) {
    window.addEventListener(type, function (e) {
      if (!running) { return; }
      // F11 is the page's: the game alone on the screen, or back
      if (e.code === 'F11') {
        e.stopImmediatePropagation(); e.preventDefault();
        if (type === 'keydown' && !e.repeat) { toggleFullscreen(); }
        return;
      }
      // typing in one of the page's own fields (the name, the invite link) is the page's, not the game's: while the game
      // has the keyboard that is the canvas
      var t = e.target;
      // (and the game never sees those keys: SDL would take them and stop their default, so the field stays empty)
      if (t && t !== canvas && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) { e.stopImmediatePropagation(); return; }
      if (type !== 'keypress' && browserKey(e)) { e.stopImmediatePropagation(); return; }
      if (type === 'keydown' && GAME_KEYS.test(e.code)) { e.preventDefault(); }
      if (type === 'keypress' && !e.ctrlKey && !e.metaKey) { e.preventDefault(); }
    }, true);
  });
  var lastEscape = 0;
  window.addEventListener('keydown', function (e) { if (e.code === 'Escape') { lastEscape = performance.now(); } }, true);

  // ---- Full screen ------------------------------------------------------------------------------------------

  // The game alone on the screen: the stage (the picture and its overlay) in the browser's full screen, by the button
  // under the picture or F11. Escape (the browser's) leaves it. The browser may drop the pointer lock on the way in or
  // out; that is not an Escape for the game (see pointerlockchange), and the next click locks again.
  var lastFullscreenChange = 0;
  function toggleFullscreen() {
    if (document.fullscreenElement) { document.exitFullscreen().catch(function () {}); return; }
    if (!stageEl.requestFullscreen) { return; }
    stageEl.requestFullscreen({ navigationUI: 'hide' }).then(function () { canvas.focus(); }, function (e) { console.warn('full screen refused:', describe(e)); });
  }
  fullscreenBtn.addEventListener('click', function () { toggleFullscreen(); canvas.focus(); });
  document.addEventListener('fullscreenchange', function () {
    lastFullscreenChange = performance.now();
    fullscreenBtn.textContent = document.fullscreenElement ? 'Leave full screen (F11)' : 'Full screen (F11)';
    fit();
  });

  // ---- The mouse and Escape ---------------------------------------------------------------------------------

  // The game takes the mouse (pointer lock) while a level plays and uses Escape for its menu. A browser takes Escape to
  // leave pointer lock and then does not deliver it to the page, so when the lock is lost and the game did not ask for
  // that, give the game the Escape it would have had (adapted from doomlegacy-browser web/page.js).
  var gameReleasedLock = false;
  if (document.exitPointerLock) {
    var realExit = document.exitPointerLock.bind(document);
    document.exitPointerLock = function () { gameReleasedLock = true; return realExit(); };
  }

  // A refused pointer lock, full screen or audio resume is normal, not a crash: the browser refuses a request while the
  // document has no focus or without a recent click, and the game's libraries drop the rejected promise. Log it once.
  var refusalBursts = {};
  function logRefusal(what, e) {
    var b = refusalBursts[what] || (refusalBursts[what] = { more: 0, timer: 0 });
    if (b.timer) { b.more++; clearTimeout(b.timer); } else { console.warn(what + ' refused:', describe(e)); }
    b.timer = setTimeout(function () {
      if (b.more) { console.warn(what + ' refused ' + b.more + ' more time' + (b.more === 1 ? '' : 's') + ' (the same way)'); }
      b.more = 0; b.timer = 0;
    }, 1000);
  }
  function quietRefusal(obj, name, what, skip) {
    var real = obj[name];
    if (typeof real !== 'function') { return; }
    obj[name] = function () {
      if (skip && skip()) { return Promise.resolve(); }
      var r;
      try { r = real.apply(this, arguments); } catch (e) {
        var p = Promise.reject(e);
        p.then(null, function (x) { logRefusal(what, x); });
        return p;
      }
      if (r && typeof r.then === 'function') { r.then(null, function (e) { logRefusal(what, e); }); }
      return r;
    };
  }
  quietRefusal(canvas, 'requestPointerLock', 'pointer lock', function () { return NOLOCK; });
  quietRefusal(canvas, 'requestFullscreen', 'fullscreen');
  quietRefusal(document, 'exitFullscreen', 'leaving fullscreen');
  if (window.AudioContext) { quietRefusal(window.AudioContext.prototype, 'resume', 'audio resume'); }

  document.addEventListener('pointerlockchange', function () {
    if (document.pointerLockElement) { gameReleasedLock = false; return; }
    if (gameReleasedLock) { gameReleasedLock = false; return; }
    if (!running || !document.hasFocus() || performance.now() - lastEscape < 300) { return; }
    if (performance.now() - lastFullscreenChange < 500) { return; }   // full screen on or off, not an Escape
    var init = { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true };
    // at the picture, where a real key press would be, so that it bubbles through the document and the window
    canvas.dispatchEvent(new KeyboardEvent('keydown', init));
    // held long enough for the game's next pass over its input
    setTimeout(function () { canvas.dispatchEvent(new KeyboardEvent('keyup', init)); }, 100);
    if (window.q2EscapesFromLock !== undefined) { window.q2EscapesFromLock++; }
  });
  window.q2EscapesFromLock = 0;

  // ---- Test hooks -------------------------------------------------------------------------------------

  if (TEST) {
    testInfoEl.hidden = false;
    testInfoEl.textContent = 'test mode: args=' + JSON.stringify(gameArgs()) + ' persist=' + PERSIST + ' fast=' + !!Module.q2Fast +
      (NET.relay ? ' relay=' + NET.relay : '') + (NET.relayWt ? ' relay_wt=' + NET.relayWt : '') + (NET.impair ? ' impair=' + NET.impair : '');
    window.q2Test = {
      get FS() { return FS; },
      get pacing() { return Module.q2Pacing ? Module.q2Pacing.how : 'frame'; },   // 'message' with fast=1
      get pacedFrames() { return Module.q2Pacing ? Module.q2Pacing.frames : 0; },
      start: start,
      // SHA-256 -> path of this site's own game modules as the page recorded them (the engine runs these)
      get officialGames() { return Object.assign({}, Module.q2OfficialGames); },
      // what the engine may run besides those (web/mods.js publishes it)
      get trustedGames() { return Object.assign({}, Module.q2TrustedGames); },
      // as if the engine had refused a module (Sys_GetGameAPI): { kind, path, sha256, size, detail }
      gameRefused: function (info) { Module.q2GameRefused(info); },
      readFile: function (name) { try { return FS.readFile(name); } catch (e) { return null; } },
      writeFile: function (name, bytes) { FS.writeFile(name, bytes); },
      listFiles: function (dir) { return FS.readdir(dir).filter(function (n) { return n !== '.' && n !== '..'; }); },
      syncNow: syncNow,
      // a console command, run by the game before its next frame (src/backends/emscripten/web.c)
      command: function (text) { (Module.q2Commands || (Module.q2Commands = [])).push(String(text)); },
      get stats() { return Module.q2Stats ? Object.assign({}, Module.q2Stats) : null; },
      get hidden() { return Module.q2Hidden ? Object.assign({}, Module.q2Hidden.stat) : null; },
      // Module.q2NetPending: when the page last asked for a network game (lobby.js), 0 none
      get netPending() { return Module.q2NetPending || 0; },
      set netPending(t) { Module.q2NetPending = t; },
      // while true, the game's requests for configstrings to its server wait (src/backends/emscripten/web.c): a
      // client loading slowly, so that players can join while the host's own client still loads
      get holdLoad() { return !!Module.q2HoldLoad; },
      set holdLoad(v) { Module.q2HoldLoad = v ? 1 : 0; },
      relay: NET
    };
    // The 3.20 .exe's expected size and SHA-256 and paks, for a stand-in archive: only on a page served from this machine
    // (never by config.js's testMode alone), and never from the address.
    if (LOOPBACK) { window.q2Test.setPoint320 = function (p) { P320 = p; if (window.Q2DataUI) { Q2DataUI.refresh(); } }; }
  }

  // ---- Online games (web/lobby.js) --------------------------------------------------------------------

  // A mod's own program code: the player is asked before it first runs (web/mods.js). The engine refuses a module it was
  // not allowed to run, and says so here.
  var modSay = document.getElementById('modsay');
  if (window.Q2Mods) {
    Q2Mods.init({
      module: Module, running: function () { return running; }, canvas: canvas,
      // plain words about a mod: on the start screen's status line, or under the picture while the game runs
      say: function (text, isError) {
        if (!running) { if (text) { showStatus(text, isError); } return; }
        modSay.textContent = text || '';
        modSay.className = isError ? 'trouble' : '';
        modSay.hidden = !text;
      }
    });
    Module.q2GameRefused = function (info) { Q2Mods.refused(info, FS, DATA_DIR); };
  }
  if (window.Q2Lobby) {
    Q2Lobby.init({ relay: NET.relay, note: NET.note, start: start, started: function () { return running; }, module: Module,
      gate: function (game) { return window.Q2Mods ? Q2Mods.gate(FS, DATA_DIR, game) : Promise.resolve(true); } });
  }
  if (window.Q2DataUI) {
    Q2DataUI.init({ config: CONFIG, hooks: DATA_HOOKS, changed: dataChanged, removed: dataRemoved, running: function () { return running; }, point320: function () { return P320; },
      online: function () { return !!NET.relay; }, persist: function () { return PERSIST; } });
  }

  // ---- Load the game ----------------------------------------------------------------------------------

  var script = document.createElement('script');
  script.src = 'quake2.js';
  script.onload = function () {
    showStatus('Starting...');
    createQuake2(Module).catch(function (e) { finish('Could not start: ' + describe(e), true); });
  };
  script.onerror = function () { finish('Could not load quake2.js. Is the page served with the build next to it?', true); };
  document.head.appendChild(script);
})();
