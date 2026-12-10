# Yamagi Quake II in the browser, with online play through vnet

This directory documents the browser port of this Yamagi Quake II fork and its networking over the
[vnet](../../ext/vnet/README.md) relay library: what it is, how to build, deploy and test it, how the code is
organised, and what is known to be wrong. `PLAN.md` is the work plan and its implementation notes (the history and the
reasons); the files below are the reference.

## What it is

- **The browser build:** the engine, the GLES3 renderer, SDL 3 and vnet compiled to WebAssembly (Emscripten) into
  `quake2.js` and `quake2.wasm`, with the game logic as separate `game.wasm` side modules (`baseq2`, and the official
  addons `ctf`, `xatrix` and `rogue`). The page (`web/`) starts it, keeps the game data and the saved games in the
  browser, and offers **Host an online game** and **Join with a code**.
- **Online play:** rooms on a vnet relay (a small Go server). Browsers reach it over WebTransport or a WebSocket,
  native players over UDP, and all of them share rooms. A browser tab can host a game, also while it is hidden.
- **The native build** (GNU Makefile, `scripts/build-native.sh`) has the same vnet driver, so native and browser
  players play together; the stock Yamagi behaviour is unchanged without a relay.
- **No relay is built in.** The relay is the deployed `config.js`'s `relay` setting, and the native game's
  `net_relay_udp`; both are empty by default.
- **Game data:** the deployed page offers id Software's demo (served unmodified with its licence), and players can add
  their own registered files, which never leave their browser. Nothing else is hosted.

## The documents

| File | What it covers |
|---|---|
| [`building.md`](building.md) | clone, toolchains, the native, CMake and browser builds, running locally, **every test and how to run them** (`scripts/test-all.sh`) |
| [`deploy.md`](deploy.md) | **deploying the site and the relay** (release package, web server, `config.js`, relay behind TLS restricted to your own domain, native players, checks, troubleshooting) |
| [`data-hosting.md`](data-hosting.md) | what game data the site may serve, its licence, the demo archive, caching, uploads |
| [`playing-online.md`](playing-online.md) | hosting and joining from a page and from the native game, what each message means, what a host may send |
| [`code-facts.md`](code-facts.md) | how it works: files, the main loop, the network driver, rooms, the wire format, hidden tabs, the data pipeline, the mods gate, cvars and environment |
| [`bugs.md`](bugs.md) | known problems, limits, and what has not been verified |
| [`PLAN.md`](PLAN.md) | the work plan: decisions D1 to D15, the chunks C1 to C9 with their implementation notes, the user's decisions |

The multiplayer cvars and commands are also in `doc/040_cvarlist.md` and `doc/060_multiplayer.md`.

## Quick start

```bash
git clone --recurse-submodules <this repository> && cd yquake2-browser
scripts/setup-emsdk.sh && scripts/build-wasm.sh      # the browser build into build-web/release/
scripts/fetch-test-data.sh                           # the demo data, into testdata/
scripts/serve-wasm.sh                                # http://127.0.0.1:8000/
scripts/test-all.sh --skip-slow                      # the tests, without the two slowest browser ones (web-lobby and web-netplay)
scripts/package-release.sh --with-demo               # a tarball of the static site (deploy.md)
```

## Settled decisions

- **Relay from deploy configuration only** (D7, D15). No relay URL anywhere in the repository; `web/config.js` ships with
  `relay: ''`, the address bar can never choose a relay on a deployed page, `?test=1` hooks act only on a page served
  from the machine itself or with `testMode: true` (which a public site keeps `false`).
- **Data:** the demo by default and the player's own files by upload (D14). The 3.20 point release is never hosted
  (its licence forbids it); players fetch it themselves and drop it on the page. A host never sends id's own paks to
  a relay player.
- **Addons** `ctf`, `xatrix` and `rogue` are built from their upstream repositories at pinned commits
  (`scripts/fetch-addons.sh`), never committed, as `game.wasm` modules (D12).
- **Mods with their own code:** a player may upload a mod's `game.wasm` to play it alone or host it, after an
  explicit consent dialog; joiners never download or run game code.
- **The native Makefile build gets vnet** and is the primary native build; CMake builds the browser version (D1).
- **Hosting from a browser tab matters most** (D10): the main loop is shaped for hidden-tab hosting.
- **Windows:** cross-compiled with MinGW-w64 (`scripts/build-windows.sh`, a zip with SDL3.dll and its source
  tarball) and run under Wine in the tests; not run on Windows itself (`building.md`, "The Windows build").

## Status

| Chunk | State |
|---|---|
| C1 to C8b | implemented and tested (see `PLAN.md`'s notes) |
| C9 | this documentation, `scripts/package-release.sh`, `scripts/test-all.sh`, `tests/deploy/`, Playwright pinned in `package.json` |
| C10 | wrap-up: the Windows build (`scripts/build-windows.sh`, `tests/net/test-windows.sh`) |

## Tests

`scripts/test-all.sh` runs everything (`--help` for options); `building.md` lists each test. The pinned Playwright
(`package.json`, `package-lock.json`; `npm ci`) drives Chromium; the browsers come from `PLAYWRIGHT_BROWSERS_PATH`, and
`playwright install` is never run.

## Licence

GPL-2.0-or-later, as Yamagi Quake II (`LICENSE`). Parts of the page, scripts and tests are adapted from the
author's other browser ports (the files say so); vnet is MIT. The demo archive a site serves is under id Software's demo
licence, shipped with it.
