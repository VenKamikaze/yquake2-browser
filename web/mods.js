// SPDX-License-Identifier: GPL-2.0-or-later
//
// A mod's own program code (doc/browser-port/PLAN.md, C8b, the user's decision "Upload to play or host"): a player may
// add a third-party mod's game.wasm with its files (web/data.js) and play it alone or host it. Before such code first
// runs the page asks, in plain words, and runs it only on an explicit yes. A joiner runs no game module for the host's
// game (only the server runs it), and a game the host's commands make a joiner start runs no mod's code (below).
//
// The engine enforces it (Sys_GetGameAPI, src/backends/unix/system.c): it loads a game.wasm only if its SHA-256 is one
// of this site's own modules (Module.q2OfficialGames, recorded by page.js from what it fetched itself) or one the player
// allowed (Module.q2TrustedGames, kept here). Anything else ("game mymod" in the console, a menu) is refused before any of
// its code runs, and the engine tells the page (Module.q2GameRefused), which then asks here. A game started while the
// player was in a game on another computer (whose server can send console commands) runs no mod's code at all, allowed
// or not, and is not asked about: the page says so in words.
//
// Allowing is per SHA-256: a changed file is asked about again. "Remember" keeps the yes for that exact file in this
// browser (localStorage, key yq2-allowed-games: { sha256: { name, at } }); the data panel lists it and can take it back.
// What another tab of the site remembers or takes back counts here at once (the storage event).
//
//   Q2Mods.init({ module, running(), canvas, say(text, isError) })    from page.js
//   Q2Mods.gate(FS, dataDir, game)   Promise of true when the game may start (no code of its own, the site's, allowed,
//                                    or the player says yes now), false when not (refused, or Cancel)
//   Q2Mods.refused(info, FS, dataDir)  the engine refused a module ({ kind, path, sha256, size, detail })
//   Q2Mods.remembered(), Q2Mods.forget(sha256), Q2Mods.forgetAll(), Q2Mods.isTrusted(sha256)
//
// window.q2Mods (for the tests): { asked (prompts shown), open (the prompt is up), last: { sha256, answer, remember },
// refusals: [info] }.
(function () {
  'use strict';

  var KEY = 'yq2-allowed-games';
  var HEX = /^[0-9a-f]{64}$/;
  var $ = function (id) { return document.getElementById(id); };
  var cfg = null;
  var session = {};                 // allowed for this visit only
  var current = null;               // the prompt that is up: { sha256, promise, resolve }
  window.q2Mods = { asked: 0, open: false, last: null, refusals: [] };

  function own(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }

  // ---- What the player allowed ----------------------------------------------------------------------------------

  function load() {
    var out = {};
    try {
      var v = JSON.parse(localStorage.getItem(KEY) || '{}');
      if (v && typeof v === 'object') {
        Object.keys(v).forEach(function (k) {
          if (HEX.test(k) && v[k] && typeof v[k] === 'object') { out[k] = { name: String(v[k].name || '').slice(0, 80), at: +v[k].at || 0 }; }
        });
      }
    } catch (e) { /* no storage, or not ours: nothing remembered */ }
    return out;
  }
  function save(all) {
    try { localStorage.setItem(KEY, JSON.stringify(all)); return true; } catch (e) { return false; }
  }
  // What the engine may run besides the site's own modules: allowed now, or remembered.
  function publish() {
    if (!cfg) { return; }
    var t = {};
    Object.keys(session).forEach(function (k) { t[k] = true; });
    Object.keys(load()).forEach(function (k) { t[k] = true; });
    cfg.module.q2TrustedGames = t;
  }
  // Whether the code with this SHA-256 may run. What the engine checks (q2TrustedGames) is published again first, so that
  // it agrees with what another tab of this site remembered or took back.
  function isTrusted(hex) {
    publish();
    var off = cfg && cfg.module.q2OfficialGames;
    return !!(off && own(off, hex)) || own(session, hex) || own(load(), hex);
  }
  // Another tab of this site remembered a yes or took one back ("Ask again", Remove, Forget): what it took back is not
  // allowed here any more either, not even for this visit.
  window.addEventListener('storage', function (e) {
    if (e.key !== KEY && e.key !== null) { return; }
    var now = load(), before = {};
    try { before = e.key === null ? {} : JSON.parse(e.oldValue || '{}') || {}; } catch (err) { before = {}; }
    Object.keys(session).forEach(function (h) {
      if (e.key === null || (own(before, h) && !own(now, h))) { delete session[h]; }
    });
    publish();
    if (window.Q2DataUI) { Q2DataUI.refresh(); }
  });
  function allow(hex, name, remember) {
    session[hex] = true;
    if (remember) { var all = load(); all[hex] = { name: name, at: Date.now() }; save(all); }
    publish();
  }
  function forget(hex) {
    delete session[hex];
    var all = load();
    if (own(all, hex)) { delete all[hex]; save(all); }
    publish();
  }
  function forgetAll() {
    session = {};
    try { localStorage.removeItem(KEY); } catch (e) { /* none */ }
    publish();
  }

  // ---- The question -------------------------------------------------------------------------------------------

  function shownPath(p) { return String(p || '').replace(/^\/q2\//, ''); }
  // The mod's name: the folder its game.wasm is in.
  function modName(file) { var parts = file.split('/').filter(Boolean); return parts.length > 1 ? parts[parts.length - 2] : file; }

  // Asks whether to run the code with this SHA-256 (info: { path, sha256 }). One question at a time: the same file asked
  // again while the question is up gets the same answer. Resolves true (Run this mod) or false (Cancel, Escape).
  function ask(info) {
    if (current && current.sha256 === info.sha256) { return current.promise; }
    var before = current ? current.promise : Promise.resolve();
    var mine = before.then(function () { return show(info); });
    return mine;
  }
  function show(info) {
    if (isTrusted(info.sha256)) { return Promise.resolve(true); }   // allowed while an earlier question was up
    var dlg = $('consent');
    var file = shownPath(info.path);
    $('consentmod').textContent = modName(file);
    $('consentfile').textContent = file;
    $('consenthash').textContent = info.sha256;
    $('consentremember').checked = false;
    // the game has the mouse: give it back, so the question can be answered
    if (document.pointerLockElement && document.exitPointerLock) { document.exitPointerLock(); }
    var resolve;
    var promise = new Promise(function (r) { resolve = r; });
    current = { sha256: info.sha256, promise: promise };
    window.q2Mods.asked++;
    window.q2Mods.open = true;
    var done = function (yes) {
      if (!current || current.promise !== promise) { return; }
      var remember = yes && $('consentremember').checked;
      if (yes) { allow(info.sha256, file, remember); }
      current = null;
      window.q2Mods.open = false;
      window.q2Mods.last = { sha256: info.sha256, answer: yes ? 'run' : 'cancel', remember: remember };
      if (dlg.open) { dlg.close(); }
      if (window.Q2DataUI) { Q2DataUI.refresh(); }
      if (cfg.running() && cfg.canvas) { cfg.canvas.focus(); }
      resolve(yes);
    };
    $('consentcancel').onclick = function () { done(false); };
    $('consentrun').onclick = function () { done(true); };
    // Escape (the dialog's cancel) is Cancel
    dlg.oncancel = function (e) { e.preventDefault(); done(false); };
    if (typeof dlg.showModal === 'function') { dlg.showModal(); } else { dlg.setAttribute('open', ''); }
    // the safe choice has the focus
    $('consentcancel').focus();
    return promise;
  }

  // Keys typed while the question is up are the page's, not the game's (SDL listens on the window and would take
  // Tab, Enter and Escape). A capture handler, added before the game's and page.js's, keeps them for the dialog.
  ['keydown', 'keyup', 'keypress'].forEach(function (type) {
    window.addEventListener(type, function (e) {
      var t = e.target;
      if (t && t.closest && t.closest('#consent')) { e.stopImmediatePropagation(); }
    }, true);
  });

  // ---- Before a game starts, and when the engine refused one ------------------------------------------------------

  function hex(bytes) {
    return window.Q2Data ? Q2Data.sha256(bytes) : crypto.subtle.digest('SHA-256', bytes).then(function (d) {
      return Array.prototype.map.call(new Uint8Array(d), function (x) { return (x < 16 ? '0' : '') + x.toString(16); }).join('');
    });
  }

  // Why the engine would refuse a module, in words ('' none).
  function problemText(file, r) {
    if (!r || !r.problem) { return ''; }
    if (r.problem === 'imports') {
      return 'The mod\'s program code (' + file + ') cannot run here: it needs ' + (r.missing.length === 1 ? 'a function' : r.missing.length + ' functions') +
        ' that this engine does not give game modules (' + r.missing.slice(0, 4).join(', ') + (r.missing.length > 4 ? ' and ' + (r.missing.length - 4) + ' more' : '') + ').';
    }
    return 'The mod\'s program code (' + file + ') is not a game module this engine can load (' + (r.detail || r.problem) + ').';
  }

  // May the game directory 'game' start? Its game.wasm, if it has one, is the site's, allowed, or the player is asked.
  function gate(FS, dataDir, game) {
    publish();
    if (!game || !FS) { return Promise.resolve(true); }
    var file = game + '/game.wasm', bytes;
    try { bytes = FS.readFile(dataDir + '/' + file); } catch (e) { return Promise.resolve(true); }   // the base game's code runs
    return hex(bytes).then(function (h) {
      if (isTrusted(h)) { return true; }
      // a module the engine would refuse anyway is not asked about
      var check = cfg.module.q2CheckGameModule;
      var r = bytes.length > (window.Q2Data ? Q2Data.MAX_MODULE : 8388608) ? { problem: 'size', detail: 'it is larger than a game module may be' } :
        typeof check === 'function' ? check(bytes) : null;
      var why = problemText(file, r);
      if (why) { cfg.say(why, true); return false; }
      return ask({ path: file, sha256: h, size: bytes.length }).then(function (yes) {
        if (!yes) { cfg.say('The mod ' + game + ' was not started: its program code did not run.', false); }
        return yes;
      });
    });
  }

  // The engine refused a module (Sys_GetGameAPI): a mod's code not allowed yet is asked about; the rest is said in words.
  function refused(info, FS, dataDir) {
    window.q2Mods.refusals.push(info);
    var file = shownPath(info.path);
    if (info.kind === 'remote') {
      // a game another computer's server started (its commands): never asked about, the site's own code only
      cfg.say('The program code of ' + file + ' was not run: this game was started while you were in a game on another ' +
        'computer, and then only this site\'s own game code runs. Start the mod yourself (Play, or the console) when you are not in that game.', true);
      return;
    }
    if (info.kind !== 'consent' || !HEX.test(info.sha256 || '')) {
      var r = info.kind === 'imports' ? { problem: 'imports', missing: String(info.detail || '').split(' ').filter(Boolean) } :
        { problem: info.kind, detail: info.kind === 'size' ? 'it is larger than a game module may be' : info.detail };
      cfg.say(problemText(file, r), true);
      return;
    }
    ask(info).then(function (yes) {
      cfg.say(yes ? 'You allowed the program code of ' + file + ' to run. Start the map again (for example: map demo1) to play it.' :
        'The program code of ' + file + ' was not run.', !yes);
    });
  }

  window.Q2Mods = {
    init: function (c) { cfg = c; publish(); },
    gate: gate,
    refused: refused,
    isTrusted: function (h) { return isTrusted(String(h)); },
    remembered: function () { return load(); },
    forget: forget,
    forgetAll: forgetAll
  };
})();
