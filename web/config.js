// SPDX-License-Identifier: GPL-2.0-or-later
//
// Settings of a deployed page. Adapted from doomlegacy-browser web/config.js.
//
// A person hosting the game edits this file in the folder that is served (not in build-web/release, which every build
// overwrites).
//
//   data        The game data the page puts into the game's data directory before the game starts.
//               files: a list of { url, path }: url is relative to the page (or a full URL; another origin must send
//               CORS headers), path is where the game sees the file, below its data directory (baseq2/pak0.pak).
//               Only id Software's demo data may be offered for download (doc/browser-port/PLAN.md, D14). The
//               download with checks, the browser cache and uploads of the player's own data come later (C7);
//               until then each visit downloads the files again.
//
//   relay       The vnet relay for online play, as its WebSocket URL: wss://HOST/vnet behind TLS (the game then also
//               tries WebTransport at https://HOST/vnet first and falls back to the WebSocket), or ws://HOST:PORT/vnet.
//               The scheme in lower case, at most 255 characters. '' (the default): no online play is offered.
//               When this names a relay, nothing in the page address can change it, not even with ?test=1 (relay=,
//               relay_wt= and relay_cert= are then ignored), and the game's relay settings are read-only (no console
//               command or command line changes them). A page whose config.js names none takes relay= only with
//               ?test=1 and only when it is served from this machine (localhost, 127.x.x.x, ::1).
//               (Hosting and joining from the page's own buttons come in a later chunk; for now the game's console:
//               a listen server with maxclients > 1 makes a room, "connect room:CODE" joins one.)
//
//   testMode    false (the default, and what a public site must keep). With true, a link with ?test=1 turns on the
//               page's test hooks on any host, among them args=, which hands the visitor's game any command line, and
//               files=. With false, ?test=1 acts only on a page served from this machine (localhost, 127.x.x.x, ::1:
//               scripts/serve-wasm.sh and the tests); anywhere else it does nothing, and the console says so once.
(function () {
  'use strict';

  window.Q2_CONFIG = {
    // The demo's pak (scripts/fetch-test-data.sh puts it into testdata/baseq2/pak0.pak, which
    // scripts/serve-wasm.sh serves next to the page).
    data: {
      files: [
        { url: 'baseq2/pak0.pak', path: 'baseq2/pak0.pak' }
      ]
    },
    relay: '',
    testMode: false
  };
})();
