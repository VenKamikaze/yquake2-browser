// SPDX-License-Identifier: GPL-2.0-or-later
//
// The game data panel of the page (doc/browser-port/PLAN.md, C7): what the browser keeps, "Use your own Quake II files"
// (a folder, files or a .zip, picked or dropped on the page), the 3.20 point release (links to trusted sources from
// config.js, then the .exe dropped on the page: this page never hosts or fetches it), the demo's licence, and "Forget my
// game data". The data itself is web/data.js's; page.js puts what is kept into the game's data directory.
// Mods with their own program code (C8b): name, size, the SHA-256 of their code, whether they run without asking
// (web/mods.js: "Ask again" takes that back) and "Remove" (the mod's files and the permission go).
// Structure adapted from VenKamikaze/doomlegacy-browser web/pwads.js (the picker and the drop, the plain messages).
//
//   Q2DataUI.init({ config, hooks, changed(), removed(dir), running(), state() })    wiring, from page.js
//   Q2DataUI.refresh()  the list of what is kept     Q2DataUI.needData()  the game has no pak0.pak: the panel opens
//   Q2DataUI.demoFailed(err)  the demo could not be loaded     Q2DataUI.ended()  the game has ended
//
// window.q2Data (for the tests) says what the panel did last: { busy, last: { ok, kind, text }, kept: [paths] }.
(function () {
  'use strict';

  var D = window.Q2Data;
  var $ = function (id) { return document.getElementById(id); };
  var cfg = null;
  var busy = false;
  // seq counts the finished operations (a pick or a drop): a test waits for it to change instead of reading what an earlier one left
  window.q2Data = { busy: false, seq: 0, last: null, kept: [], persisted: null };

  function setText(id, text) { var e = $(id); if (e && e.textContent !== text) { e.textContent = text; } }

  // What the panel last did, in words (role=status) or as an error (role=alert).
  function say(text) { setText('datamsg', text || ''); $('datamsg').hidden = !text; }
  function fail(e) {
    var kind = e && e.kind ? e.kind : 'error';
    var text = e && e.kind ? e.message : 'Something went wrong with these files: ' + D.describe(e);
    if (!(e && e.kind)) { console.warn('data panel:', e); }
    setText('dataerr', text);
    $('dataerr').hidden = false;
    window.q2Data.last = { ok: false, kind: kind, text: text };
  }
  function clearMessages() { say(''); $('dataerr').hidden = true; window.q2Data.last = null; }

  function progress(p) {
    var bar = $('dataprogress');
    if (p.total && p.done !== undefined) { bar.hidden = false; bar.max = 100; bar.value = 100 * p.done / p.total; }
    else if (p.phase === 'download') { bar.hidden = false; bar.removeAttribute('value'); }
    if (p.text) { say(p.text); }
  }
  function setBusy(on) {
    busy = on;
    window.q2Data.busy = on;
    ['pickfolder', 'pickfiles', 'forgetbtn'].forEach(function (id) { $(id).disabled = on; });
    Array.prototype.forEach.call($('modlist').querySelectorAll('button'), function (b) { b.disabled = on; });
    $('datapanel').setAttribute('aria-busy', on ? 'true' : 'false');
    if (!on) { $('dataprogress').hidden = true; }
  }

  // ---- What is kept ------------------------------------------------------------------------------------------

  var SOURCES = { demo: 'the demo', upload: 'your files', link: 'a data link', point320: 'the 3.20 point release' };
  function known(path, size) {
    var paks = window.Q2_PAKS || [];
    for (var i = 0; i < paks.length; i++) { if (paks[i].path === path && paks[i].size === size) { return paks[i].game; } }
    return '';
  }

  function refresh() {
    return D.list(cfg.hooks).then(function (files) {
      window.q2Data.kept = files.map(function (f) { return f.path; });
      var ul = $('datalist');
      while (ul.firstChild) { ul.removeChild(ul.firstChild); }
      var groups = {}, rows = [];
      var mods = {};
      files.forEach(function (f) {
        var code = /^([a-z0-9_]+)\/game\.wasm$/.exec(f.path);
        if (code) { mods[code[1]] = f; return; }
        var m = /^([^/]+\/(?:players|video|music))\//.exec(f.path);
        if (m) {
          var g = groups[m[1]] || (groups[m[1]] = { path: m[1] + '/', count: 0, size: 0, source: f.source });
          g.count++; g.size += f.size;
        } else { rows.push({ path: f.path, size: f.size, source: f.source, what: known(f.path, f.size) }); }
      });
      Object.keys(groups).forEach(function (k) { rows.push({ path: groups[k].path, size: groups[k].size, source: groups[k].source, what: groups[k].count + ' files' }); });
      rows.sort(function (a, b) { return a.path < b.path ? -1 : 1; });
      rows.forEach(function (r) {
        var li = document.createElement('li');
        var name = document.createElement('code'); name.textContent = r.path;
        var info = document.createElement('span');
        info.textContent = ' ' + D.mb(r.size) + (r.what ? ', ' + r.what : '') + ', from ' + (SOURCES[r.source] || r.source);
        li.appendChild(name); li.appendChild(info);
        ul.appendChild(li);
      });
      $('datalistbox').hidden = !rows.length;
      modRows(files, mods);
      $('forgetbtn').hidden = !rows.length;
      var lic = files.some(function (f) { return f.path === 'license.txt'; });
      $('licensebox').hidden = !(lic || (cfg.config.data && cfg.config.data.demo));
      readout(files);
      var vol = D.isVolatile();
      setText('datavolatile', vol ? 'This browser would not let the page keep files, so they are lost when the page is closed.' : '');
      $('datavolatile').hidden = !vol;
    });
  }

  // The mods with their own program code, and the mods allowed to run without asking that are not kept here (any more).
  function modRows(files, mods) {
    var ul = $('modlist');
    while (ul.firstChild) { ul.removeChild(ul.firstChild); }
    var M = window.Q2Mods;
    var remembered = M ? M.remembered() : {};
    var shown = {};
    Object.keys(mods).sort().forEach(function (dir) {
      var code = mods[dir], hex = code.sha256 || '';
      var mine = files.filter(function (f) { return f.path.indexOf(dir + '/') === 0; });
      var total = mine.reduce(function (n, f) { return n + f.size; }, 0);
      shown[hex] = true;
      var li = document.createElement('li');
      li.dataset.mod = dir;
      var name = document.createElement('span'); name.className = 'modname'; name.textContent = dir;
      var facts = document.createElement('span'); facts.className = 'modfacts';
      facts.textContent = mine.length + (mine.length === 1 ? ' file, ' : ' files, ') + D.mb(total) + '; its code game.wasm ' + D.mb(code.size) +
        ', SHA-256 ' + (hex ? hex.slice(0, 12) + '...' : 'unknown');
      facts.title = hex;
      li.appendChild(name); li.appendChild(facts);
      li.appendChild(document.createElement('br'));
      var trust = document.createElement('span'); trust.className = 'modtrust';
      var rem = hex && own(remembered, hex);
      trust.textContent = rem ? 'Runs without asking (you allowed this exact file). ' : 'The page asks before its code runs. ';
      if (rem) { trust.className += ' allowed'; }
      li.appendChild(trust);
      if (rem) { li.appendChild(button('Ask again', 'askagain', function () { M.forget(hex); say('The page will ask again before the code of ' + dir + ' runs.'); refresh(); })); }
      li.appendChild(button('Remove', 'removemod', function () { removeMod(dir, hex); }));
      ul.appendChild(li);
    });
    Object.keys(remembered).filter(function (h) { return !shown[h]; }).sort().forEach(function (h) {
      var li = document.createElement('li');
      var name = document.createElement('span'); name.className = 'modname'; name.textContent = remembered[h].name || 'a mod';
      var facts = document.createElement('span'); facts.className = 'modtrust allowed';
      facts.textContent = 'Not kept here; this exact code (SHA-256 ' + h.slice(0, 12) + '...) runs without asking. ';
      li.appendChild(name); li.appendChild(facts);
      li.appendChild(button('Ask again', 'askagain', function () { M.forget(h); say('The page will ask again before that code runs.'); refresh(); }));
      ul.appendChild(li);
    });
    $('modbox').hidden = !ul.firstChild;
  }
  function own(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  function button(text, cls, fn) {
    var b = document.createElement('button');
    b.type = 'button'; b.className = cls; b.textContent = text; b.disabled = busy;
    b.addEventListener('click', fn);
    return b;
  }
  // A mod's files out of the browser's copy and the game's data directory, and its permission to run.
  function removeMod(dir, hex) {
    if (busy) { notBusyYet(); return; }
    if (cfg.running()) { fail(D.DataError('refused', 'A mod cannot be removed while the game runs: reload the page first.')); return; }
    clearMessages();
    setBusy(true);
    D.removeDir(dir, cfg.hooks).then(function (gone) {
      if (hex && window.Q2Mods) { Q2Mods.forget(hex); }
      if (cfg.removed) { cfg.removed(dir); }
      dropDataParams();       // or a reload would install it again from the link
      say('Removed the mod ' + dir + ' (' + gone.length + (gone.length === 1 ? ' file' : ' files') + ') and its permission to run.');
      window.q2Data.last = { ok: true, kind: 'removed', text: dir };
    }, fail).then(function () { setBusy(false); return refresh(); }).then(function () { window.q2Data.seq++; });
  }

  // The three readings under the start button: what the game will play, whether online games are offered, and whether
  // saved games are kept.
  function readout(files) {
    var pak0 = files.filter(function (f) { return f.path === 'baseq2/pak0.pak'; })[0];
    var total = files.reduce(function (n, f) { return n + f.size; }, 0);
    var dd = $('ro-data');
    if (pak0) {
      var what = pak0.source === 'demo' ? 'The free demo' : known(pak0.path, pak0.size) || 'Your Quake II files';
      dd.textContent = what + ' (' + D.mb(total) + (D.isVolatile() ? ', until the page closes)' : ', kept in this browser)');
    } else { dd.textContent = 'None yet: add your files below'; }
    setText('ro-online', cfg.online() ? 'Host or join with a room code' : 'Off: this site has no relay');
    setText('ro-saves', cfg.persist() ? 'Kept in this browser' : 'Not kept in this browser');
    $('readout').hidden = false;
  }

  // The demo's licence text, from the kept copy, shown on request next to the link to the licence file of the site.
  function showLicense() {
    var box = $('licensetext');
    if (!box.hidden) { box.hidden = true; $('licensebtn').setAttribute('aria-expanded', 'false'); return; }
    D.getRecord('license.txt', cfg.hooks).then(function (rec) {
      var text = rec ? new TextDecoder('windows-1252').decode(new Uint8Array(rec.bytes)) : '';
      if (!text) { return fetch(licenseUrl()).then(function (r) { return r.ok ? r.text() : ''; }, function () { return ''; }); }
      return text;
    }).then(function (text) {
      box.textContent = text || 'The licence could not be loaded here; open the link above.';
      box.hidden = false;
      $('licensebtn').setAttribute('aria-expanded', 'true');
    });
  }
  function licenseUrl() { var d = cfg.config.data && cfg.config.data.demo; return (d && d.license) || 'license.txt'; }

  // ---- Picking and dropping ----------------------------------------------------------------------------------

  function plainReport(res) {
    var lines = res.stored.map(function (s) { return s.path + ' (' + D.mb(s.size) + ')' + (s.what && s.what !== 'file' ? ': ' + s.what : ''); });
    var head = 'Added ' + res.stored.length + (res.stored.length === 1 ? ' file' : ' files') + ': ' + lines.slice(0, 6).join('; ') + (lines.length > 6 ? '; and ' + (lines.length - 6) + ' more' : '') + '.';
    if (res.skipped) { head += ' ' + res.skipped + ' other file' + (res.skipped === 1 ? ' was' : 's were') + ' left out (not game data).'; }
    if (res.problems && res.problems.length) { head += ' Not used: ' + res.problems.join(' '); }
    return head;
  }

  function point320() { return (cfg.point320 && cfg.point320()) || cfg.config.point320 || null; }

  // One .exe: the 3.20 point release (checked whole against config.js's size and SHA-256), or the demo's installer.
  function handleExe(f) {
    var p = point320(), demo = cfg.config.data && cfg.config.data.demo;
    return f.arrayBuffer().then(function (ab) {
      var bytes = new Uint8Array(ab);
      if (demo && demo.size && bytes.length === demo.size && !(p && p.size === bytes.length)) {
        return D.addDemo(bytes, demo, cfg.hooks, progress).then(function () {
          return { stored: [{ path: 'baseq2/pak0.pak', size: 0, what: 'Quake II demo' }], demo: true };
        });
      }
      if (!p) { throw D.DataError('wrongfile', f.name + ' is a program, and this page cannot use it. (This page offers no download of the 3.20 point release: its config.js names none.)'); }
      return D.addPoint320(bytes, p, cfg.hooks, progress);
    });
  }

  function handle(files) {
    if (!files || !files.length) { return Promise.resolve(); }
    if (busy) { notBusyYet(); return Promise.resolve(); }
    if (cfg.running()) { return Promise.resolve(); }
    clearMessages();
    setBusy(true);
    $('datapanel').open = true;
    var summaries = [];
    var again = false;
    var p0 = point320(), d0 = cfg.config.data && cfg.config.data.demo;
    return D.collect(files, cfg.hooks, [p0 && p0.size, d0 && d0.size].filter(Boolean)).then(function (c) {
      var chain = Promise.resolve();
      if (c.items.length) {
        chain = chain.then(function () { return D.addFiles(c.items, cfg.hooks, progress); }).then(function (r) { again = true; summaries.push(plainReport(r)); });
      }
      c.exes.forEach(function (f) {
        chain = chain.then(function () { return handleExe(f); }).then(function (r) {
          again = true;
          summaries.push(r.demo ? 'The demo from ' + f.name + ' is in.' : 'From ' + f.name + ' (the 3.20 point release, checked): ' + plainReport(r).replace(/^Added /, 'added '));
        });
      });
      return chain;
    }).catch(function (e) {
      say('');                // not the progress line of the file that failed
      fail(e);
      // what was stored before the failure stays, and the game may be able to use it
      if (e && e.stored && e.stored.length) { again = true; }
    }).then(function () {
      if (!again) { return false; }
      return cfg.changed().then(function () {
        if (summaries.length) { say(summaries.join(' ')); window.q2Data.last = window.q2Data.last || { ok: true, kind: 'added', text: summaries.join(' ') }; }
        return D.askPersistent().then(function (g) { window.q2Data.persisted = g; });
      });
    }).then(function () { setBusy(false); return refresh(); }, function (e) { fail(e); setBusy(false); }).then(function () { window.q2Data.seq++; });
  }

  // Files dropped or picked while the last ones are still being taken in: said, not ignored.
  var busyTimer = 0;
  function notBusyYet() {
    setText('databusy', 'Still taking in the last files. Drop these again when that is done.');
    $('databusy').hidden = false;
    window.q2Data.busyNotices = (window.q2Data.busyNotices || 0) + 1;
    clearTimeout(busyTimer);
    busyTimer = setTimeout(function () { $('databusy').hidden = true; }, 6000);
  }

  function bind() {
    $('pickfolder').addEventListener('click', function () { $('folderinput').click(); });
    $('pickfiles').addEventListener('click', function () { $('fileinput').click(); });
    ['folderinput', 'fileinput'].forEach(function (id) {
      $(id).addEventListener('change', function () {
        var list = Array.prototype.slice.call(this.files);
        this.value = '';
        handle(list);
      });
    });
    // dropping on the page
    var depth = 0;
    function allowed() { return !cfg.running() && !busy; }
    document.addEventListener('dragenter', function (e) { if (allowed() && hasFiles(e)) { depth++; document.body.classList.add('dragging'); } });
    document.addEventListener('dragleave', function () { depth = Math.max(0, depth - 1); if (!depth) { document.body.classList.remove('dragging'); } });
    // a file dropped anywhere is never opened by the browser itself (that would leave the page, and the game)
    document.addEventListener('dragover', function (e) { if (hasFiles(e)) { e.preventDefault(); } });
    document.addEventListener('drop', function (e) {
      depth = 0; document.body.classList.remove('dragging');
      if (!hasFiles(e)) { return; }
      e.preventDefault();
      if (busy) { notBusyYet(); return; }
      if (!allowed()) { return; }
      D.filesOfDrop(e.dataTransfer).then(handle);
    });
    $('forgetbtn').addEventListener('click', function () { $('forgetask').hidden = false; $('forgetyes').focus(); });
    $('forgetno').addEventListener('click', function () { $('forgetask').hidden = true; $('forgetbtn').focus(); });
    $('forgetyes').addEventListener('click', function () {
      setBusy(true);
      say('Removing the game data kept in this browser...');
      // the mods go with the rest, and so does every permission to run a mod's code
      if (window.Q2Mods) { Q2Mods.forgetAll(); }
      D.forgetAll(cfg.hooks).then(function () {
        window.q2Data.forgotten = true;
        // a link in the address would put the files straight back: forgetting means forgetting
        dropDataParams();
        location.reload();
      }, function (e) { fail(e); setBusy(false); });
    });
    $('licensebtn').addEventListener('click', showLicense);
  }
  function hasFiles(e) { var t = e.dataTransfer && e.dataTransfer.types; return !!t && Array.prototype.indexOf.call(t, 'Files') >= 0; }

  // The links to the 3.20 point release, from config.js. Only https links are made; the page never fetches them: these
  // servers send no CORS headers, and the licence does not let this site host the file.
  function fillSources() {
    var p = point320();
    var box = $('point320box');
    box.hidden = !p;
    if (!p) { return; }
    var ul = $('point320links');
    while (ul.firstChild) { ul.removeChild(ul.firstChild); }
    (p.sources || []).forEach(function (s) {
      if (!s || typeof s.url !== 'string' || !/^https:\/\/[^\s"'<>]+$/.test(s.url)) { return; }
      var li = document.createElement('li');
      var a = document.createElement('a');
      a.href = s.url; a.textContent = s.name || s.url;
      a.target = '_blank'; a.rel = 'noopener noreferrer';
      li.appendChild(a);
      ul.appendChild(li);
    });
    setText('point320facts', 'The file is ' + D.fmt(p.size) + ' bytes. The page checks it against its SHA-256 (' + p.sha256 + ') before it uses anything in it.');
  }

  // The page address's data=URL links (web/data.js loadLinks: this site only), at page start, after the demo and before the
  // kept files go into the game. Never rejects: resolves { text, error } for the page's status line; the panel says it too.
  // also: a function for the page's own progress line.
  // The page's address without its data= links (after "Forget" or removing a mod: a reload must not put the files back).
  function dropDataParams() {
    try {
      var u = new URL(location.href);
      if (u.searchParams.has('data')) { u.searchParams.delete('data'); history.replaceState(null, '', u.pathname + u.search + u.hash); }
    } catch (e) { /* the address stays */ }
  }

  function fromLinks(values, also, prefixes) {
    clearMessages();
    setBusy(true);
    var text = '', error = false;
    return D.loadLinks(values, location.href, cfg.hooks, function (p) { progress(p); if (also) { also(p); } }, { prefixes: prefixes }).then(function (r) {
      say('');
      if (r.fromCache) {
        text = 'The game files from the link in the page address are already installed.';
      } else {
        var names = r.stored.map(function (s) { return s.path; });
        text = names.length ? 'Added ' + names.slice(0, 6).join(', ') + (names.length > 6 ? ' and ' + (names.length - 6) + ' more' : '') + ' from a data link (' + r.from.join(', ') + ').' : 'Nothing was added from the link in the page address.';
        if (r.skipped) { text += ' ' + r.skipped + ' other file' + (r.skipped === 1 ? ' was' : 's were') + ' left out (not game data).'; }
        if (r.problems && r.problems.length) { text += ' Not used: ' + r.problems.join(' '); }
      }
      // the page's status line says it too (page.js): only that one is read out
      var dm = $('datamsg');
      dm.setAttribute('aria-live', 'off');
      say(text);
      setTimeout(function () { dm.setAttribute('aria-live', 'polite'); }, 1000);
      window.q2Data.last = { ok: true, kind: 'link', text: text };
    }, function (e) {
      say('');
      fail(e);
      text = e && e.kind ? e.message : 'The link in the page address could not be used: ' + D.describe(e);
      error = true;
      $('datapanel').open = true;
      // what was stored before a failure stays (a full disk)
    }).then(function () { setBusy(false); return refresh(); }).then(function () { window.q2Data.seq++; return { text: text, error: error }; });
  }

  window.Q2DataUI = {
    links: fromLinks,
    init: function (c) { cfg = c; bind(); fillSources(); refresh(); },
    refresh: function () { fillSources(); return cfg ? refresh() : Promise.resolve(); },
    needData: function () { $('datapanel').open = true; },
    demoFailed: function (e) { fail(e); $('datapanel').open = true; },
    ended: function () { $('datapanel').hidden = true; }
  };
})();
