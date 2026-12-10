// SPDX-License-Identifier: GPL-2.0-or-later
//
// Settings of a deployed page. Adapted from VenKamikaze/doomlegacy-browser web/config.js.
//
// A person hosting the game edits this file in the folder that is served (not in build-web/release, which every build
// overwrites).
//
//   data        The game data. demo: the Quake II demo archive, q2-314-demo-x86.exe, served UNMODIFIED from this site (put it
//               and license.txt next to the page: scripts/fetch-demo-for-deploy.sh DIR does it, with the checks). The page
//               downloads it with progress, checks its size and SHA-256, unpacks it in the browser and keeps baseq2/pak0.pak,
//               the players and license.txt in the browser's IndexedDB, so a reload makes no request. url is relative to the
//               page (a full URL only if that site sends CORS headers; a public site should serve it itself, from its own
//               origin), license is the licence file next to it, shown to the player. Leave demo out for a site that offers
//               uploads only. Only id Software's demo may be offered for download (doc/browser-port/PLAN.md, D14).
//               files: a plain list of { url, path } instead of the archive, for development (nothing is checked or kept).
//               Private copies, opt-in: dataLinks (below) lets a link to the page with ?data=URL make the visitor's browser
//               fetch the owner's own registered files from this site (see dataLinks).
//
//   dataLinks   [] (the default and what a public site must keep): ?data=URL in the page address is ignored. A private
//               copy lists the path prefixes it accepts, e.g. dataLinks: ['/files/']: absolute paths from the site's root
//               (not relative to the page: a page at /quake2/index.html with files in /regfiles/ uses ['/regfiles/'] and the
//               link ?data=../regfiles/QUAKE2.ZIP); each prefix starts and ends with '/'
//               and names a folder, not the whole site. A link ?data=URL (repeatable, at most 16; a zip, pk3 or single
//               file such as a .pak) is then used only when it is a relative or same-origin http(s) address whose
//               path is under a prefix (no redirects, no %2e/%2f tricks). The files are installed like the player's own
//               upload (kept in the browser, never sent to relay players, never replacing the player's own files) and
//               the demo stays beside them. The prefix must be the folder your web server restricts to the owner's
//               network: registered data must never be served publicly, and anything the page can reach under a
//               prefix is installed on a click of a link. doc/browser-port/data-hosting.md, "A private copy with your own
//               registered files".
//
//   point320    Where players can get the 3.20 point release (q2-3.20-x86-full-ctf.exe: pak1, pak2 and Capture the Flag).
//               It must NOT be hosted by this site (id's licence does not allow it). The page shows these links, the
//               player downloads the .exe (these servers send no CORS headers, so the page cannot fetch it) and drops it on
//               the page, which checks the whole file's size and SHA-256 and takes out only pak1.pak, pak2.pak and
//               ctf/pak0.pak. sources: { name, url (https) } of redistributors you trust. Leave point320 out to offer none.
//
//   relay       The vnet relay for online play, as its WebSocket URL: wss://HOST/vnet behind TLS (the game then also
//               tries WebTransport at https://HOST/vnet first and falls back to the WebSocket), or ws://HOST:PORT/vnet.
//               The scheme in lower case, at most 255 characters. '' (the default): no online play is offered.
//               When this names a relay, nothing in the page address can change it, not even with ?test=1 (relay=,
//               relay_wt= and relay_cert= are then ignored), and the game's relay settings are read-only (no console
//               command or command line changes them). A page whose config.js names none takes relay= only with
//               ?test=1 and only when it is served from this machine (localhost, 127.x.x.x, ::1).
//               With a relay the start screen offers "Host an online game" and "Join with a code", and invite links
//               (?host, ?join=CODE) work; doc/browser-port/playing-online.md says how to play.
//
//   testMode    false (the default, and what a public site must keep). With true, a link with ?test=1 turns on the
//               page's test hooks on any host, among them args=, which hands the visitor's game any command line, and
//               files=. With false, ?test=1 acts only on a page served from this machine (localhost, 127.x.x.x, ::1:
//               scripts/serve-wasm.sh and the tests); anywhere else it does nothing, and the console says so once.
(function () {
  'use strict';

  window.Q2_CONFIG = {
    data: {
      demo: {
        url: 'q2-314-demo-x86.exe',
        size: 39015499,
        sha256: '7ace5a43983f10d6bdc9d9b6e17a1032ba6223118d389bd170df89b945a04a1e',
        license: 'license.txt'
      }
    },
    point320: {
      size: 19267584,
      sha256: 'f82197c8c8089202a4b3a85d8833b0c2e827a709d205c760369407c212488baa',
      sources: [
        { name: 'Yamagi mirror (deponie.yamagi.org)', url: 'https://deponie.yamagi.org/quake2/idstuff/q2-3.20-x86-full-ctf.exe' },
        { name: 'Internet Archive', url: 'https://archive.org/download/q2-3.20-x86-full-ctf_202003/q2-3.20-x86-full-ctf.exe' }
      ]
    },
    dataLinks: [],
    relay: '',
    testMode: false
  };
})();
