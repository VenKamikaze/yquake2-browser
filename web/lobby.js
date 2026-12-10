// SPDX-License-Identifier: GPL-2.0-or-later
//
// Hosting and joining an online game from the page (doc/browser-port/PLAN.md, C6).
// Adapted from doomlegacy-browser web/lobby.js (the code check, the invite link, the room panel, the plain words,
// a second game through Module.q2Commands); Quake II's own choices, players list and failure texts are this port's.
//
// Loaded before page.js, which hands it what it needs (Q2Lobby.init) and calls it at a few points:
//
//   the start screen   "Host an online game" (game, deathmatch or co-op, map, most players) and "Join with a code"
//                      (a room code, or an invite link pasted whole), and ?host / ?join=CODE in the address, which only
//                      choose what the start button does: a click always starts the game (sound needs one).
//   the room panel     the room code, the invite link (this page's own address and ?join=CODE, nothing else), the
//                      players (names, how many of how many), the game, and "Leave game"; from the game's network status
//                      (Module.q2NetStatus, src/backends/emscripten/web.c). A host's code and link show only once the
//                      host's own player is in the game: a player joining while the host's client still loads the map
//                      can make the server drop the host's own player (its reliable buffer overflows).
//   plain words        what a network game's end or failure means (the game's own words stay on the line under it).
//
// The relay is config.js's and nothing in the address chooses it (page.js). With none, no online game is offered, and
// ?host and ?join say so and start nothing.
//
// A second game in the same page: "Leave game" ends the network game in the running game ("killserver" on a host,
// "disconnect" on a joiner), and Host and Join then send their console lines to it (Module.q2Commands, run by the game
// before its next frame). Host and Join also set Module.q2NetPending: a page hidden right after the click (another tab)
// still runs the game until the room is being entered (web.c).
(function () {
  'use strict';

  // vnet's room codes: six of ABCDEFGHJKLMNPQRSTUVWXYZ23456789 (no I, O, 0, 1), in either case
  // (src/backends/generic/net_vnet.c, NET_BareRoomCode).
  var CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/;
  // A name is a game argument (+set name NAME): Quake II splits its command line at every + and -, so letters,
  // digits, dot and underscore only; 15 at most (the game keeps 15).
  var NAME_RE = /^[A-Za-z0-9_.]{1,15}$/;
  // Game directories and map names as the game argument takes them.
  var WORD_RE = /^[a-z0-9_]{1,32}$/;
  var GAMES = { baseq2: 'Quake II', ctf: 'Capture the Flag', xatrix: 'The Reckoning', rogue: 'Ground Zero' };
  // The official addons that have a single-player game (ctf is multiplayer only: it is hosted, not started alone).
  var SOLO_ADDONS = ['xatrix', 'rogue'];
  var MOST_PLAYERS = 8;           // a relay room's default size (its -max-members), the host included
  var MOST_COOP = 4;              // the game allows co-op for 4 at most (sv_init.c)

  var $ = function (id) { return document.getElementById(id); };
  var params = new URLSearchParams(location.search);

  var cfg = null;                 // from page.js: relay, note, start(), started(), module (the game's Module)
  var intent = { kind: '', code: '', error: '' };   // what the start button does: '' (single player), 'host', 'join'
  var games = {};                 // game directory -> its maps
  var mods = {};                  // game directory -> true: a mod (not an official game) with its own program code
  var st = null;                  // the game's last network status (web.c)
  var overlayOpen = false;        // the start screen is up over a running game
  var lastEnded = '';             // the last end of a network game seen
  var lastRoom = '';              // the room the panel last showed ('' none)


  // ---- Codes and invite links ---------------------------------------------------------------------------------

  function shorten(s) { s = String(s); return s.length > 40 ? s.slice(0, 37) + '...' : s; }

  // A room code, room:CODE, or an invite link (anything with ?join=CODE) to take it from: { code } or { error }.
  function parseCode(text) {
    var t = String(text || '').trim();
    if (!t) { return { error: 'Type the room code (six letters and digits, such as K7M2QX), or paste the invite link.' }; }
    var raw = t;
    if (/^room:/i.test(t)) { raw = t.slice(5); }
    else if (/[?\/#]/.test(t)) {
      var u = null;
      try { u = new URL(t, location.href); } catch (e) { u = null; }
      var j = u && u.searchParams.get('join');
      if (!j) { return { error: '"' + shorten(t) + '" is not a room code, nor an invite link with ?join=CODE in it.' }; }
      raw = j;
    }
    var up = raw.trim().toUpperCase();
    if (!CODE_RE.test(up)) {
      return { error: '"' + shorten(raw) + '" is not a room code. A room code is six letters and digits, such as K7M2QX (no I, O, 0 or 1).' };
    }
    return { code: up };
  }

  function inviteLink(code) { return location.origin + location.pathname + '?join=' + code; }

  // ---- What the address asks for --------------------------------------------------------------------------------

  function readAddress() {
    var hasHost = params.has('host'), hasJoin = params.has('join');
    if (!hasHost && !hasJoin) { return; }
    if (hasHost && hasJoin) { intent = { kind: '', code: '', error: 'The address has both ?host and ?join: use one of them.' }; return; }
    if (hasHost) { intent = { kind: 'host', code: '', error: '' }; return; }
    var p = parseCode(params.get('join'));
    intent = p.code ? { kind: 'join', code: p.code, error: '' } : { kind: '', code: '', error: p.error };
  }

  // ---- The game's data: games and maps ----------------------------------------------------------------------------

  // The maps in a pak's directory: "PACK", the directory's offset and length; 64 bytes an entry (56 the name).
  function pakMaps(FS, path, out) {
    var stream = null;
    try {
      stream = FS.open(path, 'r');
      var head = new Uint8Array(12);
      FS.read(stream, head, 0, 12, 0);
      if (String.fromCharCode(head[0], head[1], head[2], head[3]) !== 'PACK') { return; }
      var dv = new DataView(head.buffer);
      var at = dv.getInt32(4, true), len = dv.getInt32(8, true);
      if (at < 12 || len <= 0 || len % 64 || len > 64 * 100000) { return; }
      var dir = new Uint8Array(len);
      FS.read(stream, dir, 0, len, at);
      for (var i = 0; i < len; i += 64) {
        var s = '';
        for (var k = 0; k < 56 && dir[i + k]; k++) { s += String.fromCharCode(dir[i + k]); }
        var m = /^maps\/([A-Za-z0-9_]+)\.bsp$/.exec(s);
        if (m) { out[m[1].toLowerCase()] = true; }
      }
    } catch (e) { console.warn('could not read the map list of ' + path + ':', e); }
    finally { if (stream) { try { FS.close(stream); } catch (e) { /* closed */ } } }
  }

  // The maps in a .pk3 (a zip): the names in its central directory.
  function pk3Maps(FS, path, out) {
    var stream = null;
    try {
      stream = FS.open(path, 'r');
      var size = FS.stat(path).size;
      var tail = Math.min(size, 65557);           // the end record (22 bytes) and a comment of up to 64 KB
      var end = new Uint8Array(tail);
      FS.read(stream, end, 0, tail, size - tail);
      var dv = new DataView(end.buffer), e = -1;
      for (var i = tail - 22; i >= 0; i--) { if (dv.getUint32(i, true) === 0x06054b50) { e = i; break; } }
      if (e < 0) { return; }
      var count = dv.getUint16(e + 10, true), cdLen = dv.getUint32(e + 12, true), cdAt = dv.getUint32(e + 16, true);
      if (cdAt + cdLen > size || cdLen > 64 * 1024 * 1024) { return; }
      var cd = new Uint8Array(cdLen);
      FS.read(stream, cd, 0, cdLen, cdAt);
      var cv = new DataView(cd.buffer);
      for (var at = 0, n = 0; n < count && at + 46 <= cdLen && cv.getUint32(at, true) === 0x02014b50; n++) {
        var nameLen = cv.getUint16(at + 28, true), more = cv.getUint16(at + 30, true) + cv.getUint16(at + 32, true);
        var s = '';
        for (var k = 0; k < nameLen && k < 64 && at + 46 + k < cdLen; k++) { s += String.fromCharCode(cd[at + 46 + k]); }
        var m = /^maps\/([A-Za-z0-9_]+)\.bsp$/i.exec(s);
        if (m) { out[m[1].toLowerCase()] = true; }
        at += 46 + nameLen + more;
      }
    } catch (err) { console.warn('could not read the map list of ' + path + ':', err); }
    finally { if (stream) { try { FS.close(stream); } catch (err) { /* closed */ } } }
  }

  function list(FS, dir) {
    try { return FS.readdir(dir).filter(function (n) { return n !== '.' && n !== '..'; }); } catch (e) { return []; }
  }

  // The game directories with data (a .pak or .pk3, as web.c's web_has_paks counts them) and their maps, from the
  // game's data directory. An official addon (ctf, xatrix, rogue) also needs its own game module there
  // (DIR/game.wasm, C8): without it the game can't play it. A mod with its own program code (DIR/game.wasm, uploaded by
  // the player, C8b) is offered with or without paks of its own (the base game's maps then; the page asks before its
  // code first runs, web/mods.js). Data a player adds (C7) must go into this data directory too, or web_has_paks and
  // this must learn where it is.
  function readGames(FS, dataDir) {
    var found = {};
    mods = {};
    list(FS, dataDir).forEach(function (g) {
      if (!WORD_RE.test(g)) { return; }
      var files = list(FS, dataDir + '/' + g);
      var paks = files.filter(function (f) { return /\.(pak|pk3)$/i.test(f); });
      var code = files.indexOf('game.wasm') >= 0;
      if (code && !GAMES[g]) { mods[g] = true; }
      if (!paks.length && !mods[g]) { return; }
      if (g !== 'baseq2' && GAMES[g] && !code) { return; }
      var maps = {};
      paks.sort().forEach(function (p) {
        if (/\.pak$/i.test(p)) { pakMaps(FS, dataDir + '/' + g + '/' + p, maps); } else { pk3Maps(FS, dataDir + '/' + g + '/' + p, maps); }
      });
      list(FS, dataDir + '/' + g + '/maps').forEach(function (f) {
        var m = /^([A-Za-z0-9_]+)\.bsp$/.exec(f);
        if (m) { maps[m[1].toLowerCase()] = true; }
      });
      found[g] = Object.keys(maps).filter(function (m) { return WORD_RE.test(m); }).sort();
    });
    // a mod plays on the base game's maps too (the game searches baseq2 after the mod's own folder)
    Object.keys(mods).forEach(function (g) {
      if (!found[g]) { return; }
      var all = {};
      found[g].concat(found.baseq2 || []).forEach(function (m) { all[m] = true; });
      found[g] = Object.keys(all).sort();
    });
    return found;
  }

  function options(sel, items, keep) {
    while (sel.firstChild) { sel.removeChild(sel.firstChild); }
    items.forEach(function (it) {
      var o = document.createElement('option');
      o.value = it[0]; o.textContent = it[1];
      sel.appendChild(o);
    });
    if (keep && items.some(function (it) { return it[0] === keep; })) { sel.value = keep; }
  }

  function gameLabel(g) { return GAMES[g] ? GAMES[g] + (g === 'baseq2' ? '' : ' (' + g + ')') : mods[g] ? g + ' (a mod with its own code)' : g; }
  function fillGames() {
    var names = Object.keys(games).sort(function (a, b) { return a === 'baseq2' ? -1 : b === 'baseq2' ? 1 : a < b ? -1 : 1; });
    options($('hostgame'), names.map(function (g) { return [g, gameLabel(g)]; }), $('hostgame').value || 'baseq2');
    // what a click on "Click to start" plays: the base game, or a mission pack (an addon with its data and module)
    var solo = names.filter(function (g) { return g === 'baseq2' || SOLO_ADDONS.indexOf(g) >= 0 || mods[g]; });
    options($('startgame'), solo.map(function (g) { return [g, GAMES[g] || gameLabel(g)]; }), $('startgame').value || 'baseq2');
    fillMaps();
  }
  function fillMaps() {
    var maps = games[$('hostgame').value] || [];
    options($('hostmap'), maps.map(function (m) { return [m, m]; }), $('hostmap').value);
    fillMode();
  }
  // Capture the Flag is a deathmatch game: the one mode of ctf is "Capture the Flag" (deathmatch 1, coop 0, as the
  // game forces anyway); the other games have deathmatch and co-op.
  function fillMode() {
    var ctf = $('hostgame').value === 'ctf';
    var keep = $('hostmode').value;
    options($('hostmode'), ctf ? [['dm', 'Capture the Flag']] : [['dm', 'Deathmatch'], ['coop', 'Co-op']], keep);
    fillMost();
  }
  function fillMost() {
    var coop = $('hostmode').value === 'coop';
    var most = coop ? MOST_COOP : MOST_PLAYERS;
    var keep = $('hostmax').value || '4';
    var items = [];
    for (var n = 2; n <= most; n++) { items.push([String(n), String(n)]); }
    options($('hostmax'), items, +keep > most ? String(most) : keep);
  }

  // ---- The game's arguments, and console lines for a game that runs ------------------------------------------------

  function hostChoices() {
    var game = $('hostgame').value, map = $('hostmap').value, most = +$('hostmax').value;
    return {
      game: WORD_RE.test(game) ? game : 'baseq2',
      map: WORD_RE.test(map) ? map : '',
      coop: $('hostmode').value === 'coop',
      most: most >= 2 && most <= MOST_PLAYERS ? most : 4,
    };
  }
  // The game the start button plays alone: the select's, if it is one the page offers (data and module).
  function soloGame() {
    var g = $('startgame').value;
    return g && g !== 'baseq2' && (SOLO_ADDONS.indexOf(g) >= 0 || mods[g]) && games[g] ? g : 'baseq2';
  }
  function nameArg() {
    var n = $('playername').value.trim();
    return NAME_RE.test(n) ? n : '';
  }
  // The settings of a hosted game as [name, value] pairs, and its map.
  function hostSettings() {
    var h = hostChoices();
    return {
      sets: [['deathmatch', h.coop ? '0' : '1'], ['coop', h.coop ? '1' : '0'], ['maxclients', String(h.most)]]
        .concat(h.game !== 'baseq2' ? [['game', h.game]] : []),
      map: h.map,
    };
  }

  // The arguments of the first game (page.js puts them after its own).
  function args() {
    var a = [];
    var n = nameArg();
    if (n) { a.push('+set', 'name', n); }
    // a mission pack chosen on the start screen (single player: from the game's own menu); a host or joiner has its own
    if (!intent.kind && soloGame() !== 'baseq2') { a.push('+set', 'game', soloGame()); }
    if (!cfg || !cfg.relay) { return a; }
    if (intent.kind === 'join') { a.push('+connect', 'room:' + intent.code); }
    if (intent.kind === 'host') {
      var h = hostSettings();
      h.sets.forEach(function (s) { a.push('+set', s[0], s[1]); });
      if (h.map) { a.push('+map', h.map); }
    }
    return a;
  }

  // The console lines that start a network game in a game that already runs. The server is stopped first: a
  // running single-player game would keep its one-player settings through "map".
  function commandsFor(kind, code) {
    var out = [];
    if (nameArg()) { out.push('set name "' + nameArg() + '"'); }
    if (kind === 'join') { out.push('connect room:' + code); return out; }
    var h = hostSettings();
    out.push('killserver');
    h.sets.forEach(function (s) { if (s[0] !== 'game') { out.push('set ' + s[0] + ' "' + s[1] + '"'); } });
    // The game directory with the plain cvar command, not "set": that is what makes it the game to return to
    // (userGivenGame, src/common/cvar.c). With "set" the client's disconnect inside "map" put the game given at
    // the start back (the base game) before the server started.
    var g = h.sets.filter(function (s) { return s[0] === 'game'; })[0];
    out.push('game "' + (g ? g[1] : '') + '"');
    out.push('map ' + h.map);
    return out;
  }
  function sendCommands(lines) {
    var q = cfg.module.q2Commands || (cfg.module.q2Commands = []);
    lines.forEach(function (l) { q.push(l); });
  }
  // The game runs hidden passes for a network game asked for here until it is under way (web.c).
  function pending() { cfg.module.q2NetPending = performance.now(); }

  // ---- Plain words ----------------------------------------------------------------------------------------------

  // What the end or failure of a network game means, for a player. reason: a fixed word the game (web.c) chose, never
  // text from the host or anyone else; what: what it is about (a game's name, a map), shown as it is. The game's own
  // line stays on its console.
  var PLAIN = {
    'no-room': 'There is no room with that code. Check the code, and that the host is still in the game.',
    'room-full': 'The room is full: no more players can join it.',
    'relay-limit': 'The relay is busy (too many rooms or players): try again later.',
    'relay-unreachable': 'The relay cannot be reached. Check your connection and try again.',
    'relay-lost': 'The connection to the relay was lost, so the game ended.',
    'relay-other': 'The relay refused the game (it may be another version): try again later.',
    'no-data': 'The host plays {}, and this page has no game data for it. Add its data first: the paks of id Software are never sent between players.',
    'no-map': 'The host is playing the map {}, which this page\'s game data does not include.',
    'map-differs': 'The host\'s map {} is another version of the one this page has.',
    'version': 'The host has a different version of the game, so you cannot play together. Both players need the same version.',
    'full': 'The game is full: the host allows no more players.',
    'refused': 'The host refused you: {}.',
    'kicked': 'The host removed you from the game.',
    'host-ended': 'The host ended the game.',
    'dropped': 'The host ended the game, or dropped you from it.',
    'frozen': 'This page was frozen for {} s (another program, or the browser, stopped it): the host has probably dropped you.',
    'timeout': 'The host left, or can no longer be reached: it stopped answering.'
  };
  function plain(reason, what) {
    var t = PLAIN[String(reason || '')];
    if (!t) { return ''; }
    if (reason === 'refused' && !what) { what = 'no reason given'; }
    return t.replace('{}', String(what || '?'));
  }

  // ---- The page's elements --------------------------------------------------------------------------------------

  function setText(id, text) { var e = $(id); if (e && e.textContent !== text) { e.textContent = text; } }

  function message(text, isError) {
    var e = $('onlinemsg');
    e.textContent = text || '';
    e.className = isError ? 'error' : '';
    e.hidden = !text;
  }

  function startLabel() {
    if (intent.kind === 'host') { return 'Click to host a game'; }
    if (intent.kind === 'join') { return 'Click to join room ' + intent.code; }
    return soloGame() === 'baseq2' ? 'Click to start' : 'Click to play ' + (GAMES[soloGame()] || soloGame());
  }

  // What the start screen offers before the game runs, from the relay and the address.
  function updateStart() {
    var start = $('start');
    var online = !!(cfg && cfg.relay);
    var asked = intent.kind || intent.error;
    $('online').hidden = !(online && window.q2State === 'ready') && !overlayOpen;
    // more than the base game on offer: the choice of what the start button plays (not for ?host and ?join)
    $('startchoice').hidden = cfg.started() || intent.kind || intent.error || window.q2State !== 'ready' || $('startgame').options.length < 2;
    if (cfg.started()) { return; }
    if (asked && !online) {
      // ?host or ?join on a page with no relay: say so, start nothing
      message(cfg.note || 'This page cannot host or join an online game: it has no relay set up (the "relay" entry of config.js).', true);
      start.hidden = true;
      $('plainlink').hidden = false;
      return;
    }
    if (intent.error) { message(intent.error, true); start.hidden = true; $('plainlink').hidden = false; return; }
    $('plainlink').hidden = true;
    start.textContent = startLabel();
    if (intent.kind === 'join') { $('codefield').value = intent.code; }
  }

  // ---- The buttons ----------------------------------------------------------------------------------------------

  function go(kind, code) {
    if (!cfg || !cfg.relay) { return; }
    if (kind === 'host' && !hostChoices().map) { message('The game data has no maps to host.', true); return; }
    var before = intent;
    intent = { kind: kind, code: code || '', error: '' };
    message('', false);
    showPlain('');
    if (cfg.started()) {
      // a mod's own program code: asked first (web/mods.js); nothing is sent to the game without a yes
      var game = kind === 'host' ? hostChoices().game : '';
      var asked = game && game !== 'baseq2' && cfg.gate ? cfg.gate(game) : Promise.resolve(true);
      asked.then(function (ok) {
        if (!ok) { intent = before; return; }
        pending();
        sendCommands(commandsFor(kind, code));
        closeOverlay();
      }).catch(function (e) {
        intent = before;
        cfg.module.q2NetPending = 0;
        message('The mod could not be checked: ' + (e && e.message || e), true);
      });
    } else {
      pending();
      Promise.resolve(cfg.start()).then(function (ok) {
        if (ok === false) { intent = before; cfg.module.q2NetPending = 0; updateStart(); }
      }).catch(function () { intent = before; cfg.module.q2NetPending = 0; updateStart(); });
    }
  }

  function onHost() { go('host', ''); }
  function onJoin() {
    var p = parseCode($('codefield').value);
    if (!p.code) { message(p.error, true); $('codefield').focus(); return; }
    $('codefield').value = p.code;
    go('join', p.code);
  }

  // Keys typed into the page's own controls are not the game's: SDL listens on the window and would take them (and
  // keep Tab and Backspace from the field). A capture handler on the window, added before the game's, stops them.
  function ours(el) { return !!(el && el.closest && el.closest('#online, #room, #netrow, #overlay')); }
  ['keydown', 'keyup', 'keypress'].forEach(function (type) {
    window.addEventListener(type, function (e) {
      if (!ours(e.target)) { return; }
      e.stopImmediatePropagation();
      if (type === 'keydown' && e.key === 'Enter' && e.target.id === 'codefield') { e.preventDefault(); onJoin(); }
    }, true);
  });

  // ---- The start screen over a running game ---------------------------------------------------------------------

  function openOverlay(why, isError) {
    overlayOpen = true;
    $('overlay').hidden = false;
    $('start').hidden = true;
    $('plainlink').hidden = true;
    $('backtogame').hidden = false;
    $('online').hidden = !(cfg && cfg.relay);
    message(why || '', !!isError);
    if (document.pointerLockElement && document.exitPointerLock) { document.exitPointerLock(); }
    renderRoom();
    ($('online').hidden ? $('backtogame') : $('hostbtn')).focus();
  }
  function closeOverlay() {
    overlayOpen = false;
    $('overlay').hidden = true;
    $('backtogame').hidden = true;
    $('online').hidden = true;
    message('', false);
    renderRoom();
    $('canvas').focus();
  }

  // "Leave game": the network game ends, the game itself goes on (its console), the start screen comes up.
  function leave() {
    if (!cfg || !cfg.started()) { return; }
    var r = room();
    sendCommands([r && r.hosting ? 'killserver' : 'disconnect']);
    intent = { kind: '', code: '', error: '' };
    openOverlay('You left the game.', false);
  }

  // ---- The room panel -------------------------------------------------------------------------------------------

  // The room this page is in, as the panel shows it, or null. A host's room counts once its own player is in.
  function room() {
    if (!st) { return null; }
    var playing = st.client === 'active';
    // announced by the game once the host's own player was in; it stays so while the room is ready (a map change)
    if (st.host && st.host.state === 'ready' && st.announced && st.announced === st.host.room) {
      return { hosting: true, code: st.host.room, max: st.host.max, transport: st.host.transport };
    }
    if (st.join && st.join.state === 'ready' && playing && /^room:/i.test(st.server || '')) {
      return { hosting: false, code: st.join.room, max: st.join.max, transport: st.join.transport };
    }
    return null;
  }

  function renderRoom() {
    var r = room();
    var panel = $('room');
    panel.hidden = !r || overlayOpen;
    window.q2Room = r ? Object.assign({ players: (st.players || []).slice(), maxPlayers: st.maxPlayers, map: st.map }, r) : null;
    var again = $('onlinegame');
    again.hidden = !(cfg && cfg.relay && cfg.started() && !overlayOpen && !r && window.q2State === 'running');
    if (!r) { return; }
    setText('roomrole', r.hosting ? 'You are hosting this room.' : 'You joined this room.');
    setText('roomcode', r.code);
    var link = inviteLink(r.code);
    if ($('roomlink').value !== link) { $('roomlink').value = link; }
    var names = st.players || [];
    // the game's limit, and the room's if it is smaller (the relay's -max-members, the host included)
    var most = st.maxPlayers > 0 ? st.maxPlayers : 0;
    if (r.max > 0 && (!most || r.max < most)) { most = r.max; }
    var count = st.playerCount > names.length ? st.playerCount : names.length;   // the game lists 32 at most
    setText('roomcount', 'Players: ' + count + (most ? ' of ' + most : '') + (count ? ':' : ''));
    setText('roomnames', names.join(', ') + (count > names.length ? ' and ' + (count - names.length) + ' more' : ''));
    var what = [];
    if (st.game && GAMES[st.game]) { what.push(GAMES[st.game]); }
    if (st.map) { what.push('map ' + st.map); }
    if (st.mode) { what.push(st.mode === 'coop' ? 'co-op' : 'deathmatch'); }
    setText('roomgame', what.join(', '));
    renderHint();
  }

  // The game takes the mouse (pointer lock) while a level plays: the panel's buttons need it back (Esc).
  function renderHint() { var h = $('roomhint'); if (h) { h.hidden = !document.pointerLockElement; } }
  document.addEventListener('pointerlockchange', renderHint);

  function showPlain(text) {
    var say = $('netsay');
    window.q2NetPlain = text;
    if (say.textContent !== text) { say.textContent = text; }
    say.hidden = !text;
  }

  // page.js calls this with every network status of the game (web.c).
  function netStatus(status) {
    st = status;
    var ended = st.client === 'disconnected' ? st.ended || '' : '';
    var he = st.host && st.host.state === 'failed' ? st.host.reason || '' : '';
    var p = '';
    if (ended) { p = plain(st.endedReason, st.endedWhat); }
    else if (he) { p = plain(he, ''); if (p) { p += ' The game tries again by itself.'; } }
    showPlain(p);
    // in a room again (the game's console or menu, while the start screen was up): back to the game
    var r = room();
    var now = r ? (r.hosting ? 'host:' : 'join:') + r.code : '';
    if (now && now !== lastRoom && overlayOpen) { closeOverlay(); }
    lastRoom = now;
    // a network game ended, or a connect failed: the start screen comes up to try again, with the plain words
    if (ended !== lastEnded) {
      lastEnded = ended;
      if (ended && p && cfg && cfg.relay && cfg.started() && !overlayOpen) { openOverlay(p, true); }
    }
    renderRoom();
  }

  function copyText(text, done) {
    function fallback() {
      var t = $('roomlink');
      t.focus(); t.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      done(ok);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { done(true); }, fallback);
    } else { fallback(); }
  }

  function bind() {
    $('hostbtn').addEventListener('click', onHost);
    $('joinbtn').addEventListener('click', onJoin);
    $('hostgame').addEventListener('change', fillMaps);
    $('hostmode').addEventListener('change', fillMost);
    $('startgame').addEventListener('change', function () {
      // hosting starts from the game chosen under Play, when that game can be hosted
      var g = $('startgame').value;
      if (games[g] && Array.prototype.some.call($('hostgame').options, function (o) { return o.value === g; })) { $('hostgame').value = g; fillMaps(); }
      updateStart();
    });
    $('copylink').addEventListener('click', function () {
      var r = room();
      if (!r) { return; }
      var text = inviteLink(r.code);
      copyText(text, function (ok) {
        setText('copystate', ok ? 'Copied.' : 'Could not copy: select the link and copy it.');
        window.q2Copied = ok ? text : '';
        setTimeout(function () { setText('copystate', ''); }, 2500);
      });
    });
    $('leavebtn').addEventListener('click', leave);
    $('onlinegame').addEventListener('click', function () { openOverlay('', false); });
    $('backtogame').addEventListener('click', closeOverlay);
    var name = $('playername');
    try {
      var stored = (localStorage.getItem('q2Name') || '').trim();
      name.value = NAME_RE.test(stored) ? stored : '';
    } catch (e) { /* no storage */ }
    name.addEventListener('change', function () {
      var v = name.value.trim();
      var ok = !v || NAME_RE.test(v);
      name.setCustomValidity(ok ? '' : 'Letters, digits, dot and underscore; at most 15');
      if (!ok) { message('A name may have letters, digits, dots and underscores, at most 15 (no spaces).', true); return; }
      message('', false);
      try { localStorage.setItem('q2Name', v); } catch (e) { /* no storage */ }
    });
  }

  window.Q2Lobby = {
    parseCode: parseCode,
    inviteLink: inviteLink,
    plain: plain,
    args: function () { return args(); },
    // the game directory the first start runs ('' the base game, or a joiner's: its host's server sets it), for page.js
    // to ask before a mod's own code runs (web/mods.js)
    gameToRun: function () {
      if (intent.kind === 'join') { return ''; }
      var g = intent.kind === 'host' && cfg && cfg.relay ? hostChoices().game : soloGame();
      return g === 'baseq2' ? '' : g;
    },
    isMod: function (g) { return !!mods[g]; },
    // a network game is asked for: the first game's start (page.js) sets Module.q2NetPending
    wantsNet: function () { return !!(cfg && cfg.relay && intent.kind); },
    // page.js: { relay: the page's relay ('' none), note: why none, start() (Promise: did it start), started(), module,
    // gate(game) (Promise: may a mod's own code run, web/mods.js) }
    init: function (c) {
      cfg = c;
      readAddress();
      bind();
      fillMost();
      updateStart();
    },
    // the game data is in place (page.js prepare): the games and maps to host
    dataReady: function (FS, dataDir) {
      games = readGames(FS, dataDir);
      fillGames();
      if (params.get('map') && WORD_RE.test(params.get('map'))) {
        var want = params.get('map').toLowerCase();
        if ((games[$('hostgame').value] || []).indexOf(want) >= 0) { $('hostmap').value = want; }
      }
      updateStart();
    },
    netStatus: netStatus,
    // the game ended (page.js finish): nothing of a network game is left on the page
    ended: function () { overlayOpen = false; st = null; $('room').hidden = true; $('online').hidden = true; $('onlinegame').hidden = true; $('backtogame').hidden = true; },
    started: function () { $('online').hidden = true; message('', false); renderRoom(); },
    intent: function () { return intent; },
    overlayOpen: function () { return overlayOpen; },
  };
})();
