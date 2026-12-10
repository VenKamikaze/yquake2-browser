# Browser port and vnet networking: work plan

Status: C1 to C9 and the C10 wrap-up (the Windows build) implemented (see their implementation notes), revision 2 (9 Dec 2026, after the user's answers; see section 0).
This file is the hand-off for the chunks below; each chunk is meant to be
finished, reviewed and fixed in one session.

Repos and pins:

| What | Where / pin |
|---|---|
| Yamagi Quake II fork | this repo, branch `ccr-7140e1e3-nzobhp` |
| vnet | git submodule `ext/vnet` of `https://github.com/VenKamikaze/vnet.git` at tag `v0.5.0` (commit `8572c74`). No changes to vnet are needed (D9) |
| Addon game code | `https://github.com/yquake2/ctf.git` `8093d67ecbb55e77c7d40128ca0d074fa7bff2e1`, `.../xatrix.git` `b9cf539176db61240eeac0abaf28ed5a7a4363c3`, `.../rogue.git` `9e7b3160ed27befd5c47872f8e151e5743d0a6ba` (their `master` on 9 Dec 2026, after the latest tags `CTF_1_13`, `XATRIX_2_17`, `ROGUE_2_16`; this engine is upstream `master` too). Fetched by script, pinned by commit (D12) |
| Emscripten | 6.0.13 (the same pin and emsdk revision as vnet's `scripts/setup-emsdk.sh`) |
| SDL3 (Emscripten port) | git tag `release-3.4.2`, fed to emcc through `EMCC_LOCAL_PORTS` |
| CMake | >= 3.31 for the browser build (this repo's `cmake_minimum_required`); the system has 3.28, PyPI has 3.31.10 |
| Demo data | `https://deponie.yamagi.org/quake2/idstuff/q2-314-demo-x86.exe`, 39 015 499 bytes, MD5 `4d1cd4618e80a38db59304132ea0856c`; a self-extracting ZIP (277 entries, readable as a plain ZIP) holding `Install/Data/baseq2/pak0.pak` (MD5 `27d77240466ec4f3253256832b54db8a`, 48 MB), `Install/Data/baseq2/players/` (62 entries), `license.txt`; pak0 has maps `demo1..3` and `demos/q2demo1.dm2` |
| Retail data (never served, only uploaded) | MD5s from `doc/020_installation.md`: `baseq2/pak0.pak` `1ec55a724dc3109fd50dde71ab581d70`, `pak1.pak` `42663ea709b7cd3eb9b634b36cfecb1a`, `pak2.pak` `c8217cc5557b672a87fc210c2347d98d`, `ctf/pak0.pak` `1f6bd3d4c08f7ed8c037b12fcffd2eb5`, `rogue/pak0.pak` `5e2ecbe9287152a1e6e0d77b3f47dcb2`, `xatrix/pak0.pak` `f5e7b04f7d6b9530c59c5e1daa873b51` |
| Reference port | Doom Legacy browser port, `VenKamikaze/doomlegacy-browser`, branch `claudeai` (a read-only clone is provided to implementers). Cited below as `DL:<path>` |

---

## 0. Revision 2: what changed and why

The user answered the open questions of revision 1 (9 Dec 2026):

1. **Relay:** the user runs an unadvertised vnet relay reachable only from
   their own domain and configures it. No relay URL is hardcoded anywhere;
   it comes from deploy-time configuration (`web/config.js`), exactly as
   `DL:web/config.js` does (D7, D15).
2. **Data:** the deployed page serves the demo by default and also accepts
   registered (retail) data uploaded by the player (D5, D14).
3. **Addons:** ctf, xatrix (The Reckoning) and rogue (Ground Zero) are built
   as their own `game.wasm` modules, fetched from their upstream repos at
   pinned commits (D12, chunk C8). Spike: all three build unmodified and pass
   `check-game-abi.sh` (section 5).
4. **The native GNU Makefile build gets vnet** and is the *primary* native
   build: native and browser players together is the point (D1, C3, C4).
5. **Hosting from a browser tab matters more than `q2ded` hosting.** "Simple
   Quake II multiplayer from a browser" is the main goal. The main loop is
   shaped for hidden-tab hosting from C2 on, and hidden/slow-tab hosting is
   part of the first browser-netplay chunk (C5), not an afterthought (D10).

Also: the plan now mirrors the reference port's conventions (top-level
`web/` and `scripts/`, `tests/web`, `tests/net`, `config.js` rules, data
cache, lobby, hidden-tab design, deployment guide) and may reuse its code
(D11). The landing and upload pages get a distinctive Quake II–themed
design (D13).

Chunk changes against revision 1: old C3 (UX and persistence) becomes C7 and
gains the data pipeline and the visual design; old C4/C5 become C3/C4 with
the Makefile as the primary native build; old C6+C7 (browser networking,
hidden tabs) become C5 (netplay core with hidden-tab hosting) and C6 (host
and join lobby); new C8 (addons); old C8 becomes C9 (deployment and docs).

---

## 1. Architecture

```
 browser tab                                         native (Makefile build)
 ┌──────────────────────────────────────────┐        ┌──────────────────────────┐
 │ web/: index.html, page.js, config.js,     │        │ quake2 / q2ded           │
 │   data.js, gamedata.js, mods.js, lobby.js │        │  unix|windows/network.c  │
 │ quake2.wasm  MAIN_MODULE                  │        │   ├ loopback             │
 │   engine (client + server + common)       │        │   ├ UDP sockets (as now) │
 │   GLES3 renderer, linked statically       │        │   └ vnet driver ─┐       │
 │   SDL3 port (video, input, audio)         │        │     RELAY_UDP    │       │
 │   vnet (RELAY_AUTO: WebTransport → WS)    │        └──────────────────┼───────┘
 │   net_vnet.c + net_frag.c (driver, shim)  │                           │ UDP
 │ <gamedir>/game.wasm  SIDE_MODULE, dlopen  │   wss:// (+ WT)     ┌──────┴──────┐
 │   baseq2, ctf, xatrix, rogue, user mods   │ ───────────────────▶│ vnet relay  │
 │ MEMFS /q2/<gamedir> ← IndexedDB data cache│   (-origins: the    │ (Go, rooms) │
 │ IDBFS ~/.yq2 (config, saves)              │    user's domain)   └─────────────┘
 └──────────────────────────────────────────┘
```

- **One wasm for the engine** (client, server, common, GLES3 renderer, SDL3,
  vnet) as `MAIN_MODULE=2`; **game logic as side modules** (`game.wasm` per
  game directory, loaded with `dlopen` like `game.so`).
- **A browser tab is a full listen server.** Hosting from the page or the
  game's menu runs the server in the tab and creates a relay room; the tab
  keeps serving while hidden (D10).
- **Networking:** loopback for single player; OS UDP sockets natively as
  today; the vnet driver (with the fragmentation shim, D8) for rooms, in the
  browser always and natively when a relay is configured.
- **Rooms instead of addresses:** the host is `10.0.0.1:27910` in its room;
  others join by code (page, invite link, menu or `connect room:CODE`).
- **Page around the game** (`web/`): configuration, data download/upload and
  cache, lobby (host/join, room panel, invite link), plain-words failures,
  following `DL:web/`.

---

## 2. Key decisions

**D1. Build systems: GNU Makefile is the primary native build and gets vnet;
CMake (via `emcmake`) builds the browser version.** (Revised.)
- Native: upstream recommends the Makefile, and native players are half of
  the goal, so vnet goes into the Makefile (`WITH_VNET ?= yes`): all of
  `ext/vnet/src/*.c` compiled with vnet's own flags (`-std=c11
  -D_POSIX_C_SOURCE=200809L -Iext/vnet/include -Iext/vnet/src`) on vnet's
  files only, per vnet's "Vendoring without CMake" and as `DL:src/Makefile`
  (lines around 1409 and 1586) does; `net_vnet.c`/`net_frag.c` in the client
  and server object lists; `ws2_32` is already linked on Windows. With
  `WITH_VNET=yes` and no `ext/vnet` checked out, the build stops with a hint
  (`git submodule update --init`), like `DL:scripts/build-native.sh`'s
  `NOVNET=1` rule.
- CMake keeps the browser build of C1 and also gets vnet
  (`add_subdirectory(ext/vnet)`, PIC) so its native configure stays in step;
  it is no longer the vnet-enabled native build of record.
- `scripts/build-native.sh` wraps the Makefile; `scripts/build-wasm.sh` wraps
  `emcmake cmake` (C2 renames C1's `stuff/emscripten/build.sh`).

**D2. Repository layout mirrors the reference.** (Revised.) Top-level
`web/` (the page sources; copied into the build output by
`scripts/build-wasm.sh`), `scripts/` (setup, build, serve, fetch, relay),
`tests/web/` (Playwright), `tests/net/` (shell end-to-end, `lib.sh`),
`tests/tools/` (static server, helpers), `ext/vnet` (submodule). Docs stay in
`doc/browser-port/` with the reference's file names: `README.md` (status and
settled decisions), `building.md`, `deploy.md`, `data-hosting.md`,
`playing-online.md`, `code-facts.md`, `bugs.md`. C1's `stuff/emscripten/*`
moves in C2 (`setup.sh` splits into `scripts/setup.sh` for native packages
and `scripts/setup-emsdk.sh` for emsdk/SDL3/CMake; `fetch-demo-data.sh` →
`scripts/fetch-test-data.sh`; `game-abi.txt` and `check-game-abi.sh` →
`scripts/`; `test/gameload.*` → `tests/web/`). Toolchain bootstrap stays a
script, never `/tmp` state; in the development environment `EMSDK_DIR`
points at the already-installed SDK (the coordinator supplies the path).

**D3. Game module = SIDE_MODULE, engine = `MAIN_MODULE=2` with an explicit
"game ABI" export list.** As built in C1 (see its notes: `game-abi.txt`, 168
symbols; `check-game-abi.sh`; no setjmp in game modules; dlopen does not fail
on missing imports, so a pre-check in `Sys_GetGameAPI` is a C2 follow-up).
Known behaviour: Emscripten never unloads a module, so a game loaded again
keeps its globals (as upstream's `USE_SANITIZER` builds); document it.

**D4. Renderer: GLES3 only, linked statically** (as built in C1).

**D5. Browser runtime model.** (Revised for data.)
- Main loop: `emscripten_set_main_loop` (rAF) calling one C function
  `Sys_WebFrame()` that computes elapsed time and calls `Qcommon_Frame`. The
  same function is what a hidden-tab pass calls (D10), so C2 builds it that
  way from the start: no ASYNCIFY (Quake II has no blocking loops besides the
  main loop; this differs from `DL`, which yields inside its loops).
- Data: `-datadir /q2`; `/q2/<gamedir>/` is MEMFS, filled before `main` by
  the page from its data cache (D14). `game.wasm` files are served next to
  the page and written to `/q2/<gamedir>/game.wasm`.
- Persistent user data: IDBFS on `$HOME/.yq2`, loaded before `main`, synced
  after config and save writes, on `visibilitychange`→hidden, `pagehide` and
  quit, with `DL:web/page.js`'s sync queue (`syncNow`/`syncIfChanged`).
- Disabled under Emscripten: cURL, OpenAL, stdin console, signal handlers,
  the root check (`getuid()` is 0 under Emscripten), master server
  heartbeats/queries, LAN broadcast.
- Memory/stack/hunk as built in C1.

**D6. vnet driver behind the existing `NET_*` API** (unchanged):
`src/backends/generic/net_frag.c` (pure shim) and `net_vnet.c` (context,
sockets, rooms, cvars); hooks in `unix/network.c` and `windows/network.c`;
new address type `NA_VNET` (engine-internal) so replies route unambiguously
and a native server can serve UDP players and a room at once. No OS sockets
under Emscripten. `DL:src/i_vnet.c`/`i_vnet.h` is the model for the
status API the page and menus read (state, room code, own address, member
cap, last error).

**D7. Room lifecycle and addresses.** (Revised: no relay default.)
- Host: `NET_Config(true)` with a server active and `maxclients > 1` and a
  relay configured → create a room (host `10.0.0.1`, server socket `port`
  27910). On READY: console/stdout line `Room code: K7M2QX`, read-only cvar
  `net_room`, and in the browser a page callback (`Module.q2NetRoom`, after
  `DL:web/page.js` `Module.dlNetRoom`). A map change keeps the room;
  `NET_Config(false)` leaves it. Warn if `maxclients` exceeds the room's
  `max_members`.
- Join: `connect room:CODE` (case-insensitive; the browser build and the page
  also accept a bare 6-symbol code, since a browser has no DNS anyway). Sends
  while CONNECTING are drops; `CL_CheckForResend` retries every 3 s.
- Failure: permanent ones (`ENOROOM`, `EROOMFULL`, `ELIMIT`) end the connect
  with a plain message; transient ones retry at most every 5 s; a host whose
  room fails announces it and creates a new room after 5 s.
- Polling: once per frame in every state; drain to `VNET_EAGAIN`; `q2ded`'s
  `NET_Sleep` uses `vnet_wait` when vnet is the only transport.
- **Relay configuration:** cvars `net_relay` (WebSocket URL; the browser's
  relay), `net_relay_udp` (native `host:port`), `net_relay_wt`,
  `net_relay_certhash` (development WebTransport), all **empty by default in
  the code**. The page sets them only from `config.js` (D15). Natively the
  player sets `net_relay_udp` (command line, `config.cfg`, or a menu field).
  With no relay, nothing about rooms is offered and `connect room:...` says
  "no relay is configured".

**D8. Fragmentation shim wire format** (unchanged):
```
byte 0 = (version << 4) | kind          version = 1
  kind 0  whole packet: bytes 1.. = the Quake packet (<= 1099 bytes)
  kind 1  fragment:     byte 1 = (index << 4) | count   (count 2, index 0..1)
                        bytes 2..3 = packet id (big-endian, per sending socket)
                        bytes 4.. = slice (<= 1096 bytes)
anything else: dropped and counted
```
Reassembly table per socket keyed by (source, id), 1 s expiry, duplicates
ignored, bounds-checked copy into `net_message`.

**D9. No vnet changes** (unchanged). Room defaults (8 members, 600 packets/s
per member) fit Quake II.

**D10. Hidden and slow tabs: designed in from C2, delivered in C5.** (Revised;
follows `DL:doco/browser/04b-hidden-slow-tabs.md` and `code-facts.md` §6/§13.)
- `vnet_config.wake` posts a message through a `MessageChannel` (not
  throttled; calls nothing of vnet); while the page is hidden *and a network
  game is running*, that message runs one `Sys_WebFrame()` pass (coalesced; a
  pass at most every few ms). A ~1 Hz timer (and a 250 ms one while hidden)
  keeps vnet's own deadlines and the server's clock moving when nothing
  arrives.
- A hidden pass runs `Qcommon_Frame` without drawing (skip
  `SCR_UpdateScreen`/renderer frame; keep sound mixing cheap or off) and
  sends at once. Check, as `DL` did, that nothing the client sends depends on
  a drawn frame.
- A hidden **host** keeps its room playing: joiners' datagrams wake it (a
  client sends every frame, so a room with players gives tens of wakes a
  second). Clamp the elapsed time handed to `Qcommon_Frame` after a long gap
  so the server does not burst catch-up frames.
- A hidden **single-player** game pauses as now (no network game, no hidden
  passes).
- Frozen tabs: a short freeze recovers; a long one ends with Quake's own
  timeouts and a plain message on the page.

**D11. Reuse of the reference port.** Doom Legacy is GPL-2.0-or-later (its
`LICENSE`, and `SPDX-License-Identifier: GPL-2.0-or-later` on every
`web/*.js` and script); Yamagi Quake II's sources are "version 2 of the
License, or (at your option) any later version". So code from `DL:web/` and
`DL:scripts/` may be copied and adapted: keep the SPDX header and a line
"Adapted from doomlegacy-browser web/<file>" (several of its files already
credit jfsw-browser, the user's own work). Its `setup-emsdk.sh` is MIT (from
vnet). Reuse conventions and code; do not copy Doom-specific behaviour
(IWAD checks, PWAD transfer from the host, OPL music, ASYNCIFY yields).

**D12. Addon game modules.** `scripts/fetch-addons.sh` clones ctf, xatrix and
rogue at the pinned commits (git, never archives) into `$DEPS_DIR/addons/`;
the browser build compiles each into `release/<addon>/game.wasm` with the
same side-module flags as baseq2 and runs `check-game-abi.sh` on each; the
native build of an addon uses that addon's own Makefile (`scripts/build-native.sh
--addons`). Not submodules, to keep the engine tree as upstream's; vnet is a
submodule because the primary native build needs it in every clone.

**D13. Visual design requirement.** The landing (start) page, the data
upload page and the lobby/room panel must look noticeably more polished
than `DL:web/page.css`: a distinctive Quake II–themed design (industrial
sci-fi: dark gunmetal and rust/amber palette, hard edges, HUD-like panels,
strong typography, tasteful motion), responsive and accessible (keyboard,
contrast, reduced motion). Behaviour and structure follow `DL:web/`; only the
look differs. Use no id Software or Quake trademarks' artwork, logos or fonts
in the repo (text naming the game is fine); imagery may be drawn at run time
from the player's own paks if wanted.

**D14. Game data.**
- **Default:** the page downloads the demo archive
  `q2-314-demo-x86.exe` **unmodified** from its own origin (the operator
  copies it there; `config.js` names it with size and SHA-256), checks it,
  reads it as a ZIP in the browser (`DecompressionStream('deflate-raw')`,
  with `DL:web/pwads.js`'s `unzip`/`inflateRaw` as the model), and keeps
  `baseq2/pak0.pak`, `baseq2/players/**` and `license.txt` in its IndexedDB
  cache. Serving the unmodified archive keeps id's licence text with the data
  and avoids repackaging. `config.js` may instead list plain files.
- **Retail upload:** "Use your own Quake II files": a folder picker
  (`webkitdirectory`, a Quake II install or its `baseq2` folder), plain files
  (`.pak`, `.pkz`) or a `.zip`. Files are identified by name and checksum
  against `web/gamedata.js` (the analogue of `DL:web/iwads.js`: demo and
  retail paks with sizes and hashes, checked against
  `scripts/fetch-test-data.sh` by a test like `DL:tests/web/iwad-table.js`).
  Also `players/`, `video/` and `music/` (Ogg) when present. Stored in the
  page's own IndexedDB database; `navigator.storage.persist()` asked for, as
  `DL:web/data.js` `askPersistent` does. Nothing is ever uploaded to a server.
- **Never transfer id's paks to relay players** (revised after C6, see
  "User decisions after C2"). Quake II's own download (`allow_download*`)
  sends loose files and files from third-party paks, but never a file that
  comes from an id pak: one whose SHA-256 is in the engine's list, or that
  has an id name in an id game directory. A joiner missing the host's game
  directory gets a plain message ("the host plays The Reckoning; add its
  data first").

**D15. Relay and test-mode rules in the page** (from `DL:web/config.js`):
`config.js` has `relay: ''` (no online play) by default; the address bar can
never choose a relay on a deployed page; `?test=1` hooks (`relay=`,
`relay_wt=`, `relay_cert=`, `args=`, `files=`, `persist=0`, `nolock=1`,
`audio=dummy`, ...) act only on a page served from this machine or with
`testMode: true`, which a public site must keep false. The deploy guide
covers running the relay with `-origins <the user's domain>` behind TLS and
its UDP port for native players.
---

## 3. Chunks

Implementer tier: **advanced** = needs design judgement across subsystems or
hard-to-debug runtime behaviour; **standard** = well-specified, mostly
mechanical. Every chunk ends with the reviewer running the listed acceptance
commands. Paths are relative to the repo root; `DL:` paths are in the
reference port (read-only).

Order: C1 (done) → C2 → C3 → C4 → C5 → C6 → C7 → C8 → C9 → C10 (wrap-up: Windows). C3 is native-only
and may run in parallel with C2 (they share no files once C2 has moved
`stuff/emscripten`; merge `CMakeLists.txt` with care). C7's data work may
start after C2 in parallel with C3–C5 if `web/page.js` edits are coordinated;
sequential is safer.

### C1. Emscripten build foundation (toolchain scripts, CMake target, side-module ABI)

- **Goal:** one command builds `quake2.{html,js,wasm}` (client + static GLES3,
  `MAIN_MODULE=2`) and `baseq2/game.wasm` (`SIDE_MODULE`), with every
  compile/link blocker fixed; a small test proves the game ABI in node and
  Chromium. The engine does not need to run yet.
- **Files:** `stuff/emscripten/setup.sh`, `stuff/emscripten/build.sh`,
  `stuff/emscripten/fetch-demo-data.sh`, `stuff/emscripten/game-abi.txt`,
  `stuff/emscripten/check-game-abi.sh`, `stuff/emscripten/test/gameload.c`
  (+ runner `gameload.test.js`), `CMakeLists.txt` (an `if(EMSCRIPTEN)` branch:
  options forced OFF/ON per D4/D5, SDL via `--use-port=sdl3` instead of
  `find_package`, `CMAKE_POSITION_INDEPENDENT_CODE ON`, the `quake2` target
  with renderer sources minus duplicates, the `game` target as `SHARED` +
  `-sSIDE_MODULE=1`, output `release/baseq2/game.wasm`; also an option to
  build server/game only without SDL/OpenGL natively, e.g.
  `-DYQ2_BUILD_CLIENT=OFF`, needed by C4/C5 on hosts without SDL dev
  packages), `src/backends/generic/misc.c` (`<unistd.h>` for `getcwd`),
  `src/common/pmove.c` / `src/client/cl_screen.c` (`GetPlayerSpeed`: make the
  `extern` match the `void` definition, i.e. declare it in a header; this is a
  native bug too), `src/backends/unix/shared/hunk.c` (malloc variant under
  `__EMSCRIPTEN__`), `src/client/refresh/files/common.c`,
  `src/client/refresh/gl3/gl3_main.c`, stb duplicate (D4),
  `src/client/vid/vid.c` (direct `GetRefAPI` under `__EMSCRIPTEN__`),
  `src/backends/unix/system.c` (`Sys_GetGameAPI`: `game.wasm` name under
  `__EMSCRIPTEN__`).
- **Link flags (starting point):** `-sMAIN_MODULE=2
  -sEXPORTED_FUNCTIONS=@stuff/emscripten/game-abi.txt` (plus `_main`),
  `-sSUPPORT_LONGJMP=wasm -fwasm-exceptions` (compile and link, all targets),
  `-sALLOW_MEMORY_GROWTH -sINITIAL_MEMORY=64MB -sSTACK_SIZE=8MB`,
  `-sMIN_WEBGL_VERSION=2 -sMAX_WEBGL_VERSION=2 -sGL_ENABLE_GET_PROC_ADDRESS`,
  `-sFORCE_FILESYSTEM -lidbfs.js`. Defines: `YQ2OSTYPE="Emscripten"`,
  `YQ2ARCH="wasm32"`, `YQ2_STATIC_RENDERER`, `YQ2_GL3_GLES3=1 YQ2_GL3_GLES=1`,
  `NOUNCRYPT` for the zip code.
- **Acceptance:**
  1. `stuff/emscripten/setup.sh` is idempotent (second run does no work) and
     uses only git/PyPI/storage.googleapis.com (no GitHub archive URLs).
  2. `stuff/emscripten/build.sh` (wrapping `emcmake cmake -S . -B build-web
     -DCMAKE_BUILD_TYPE=Release && cmake --build build-web`) exits 0 and
     produces `build-web/release/quake2.{html,js,wasm}` and
     `build-web/release/baseq2/game.wasm`; no `--allow-multiple-definition`
     anywhere; `llvm-nm game.wasm` shows `GetGameAPI` as the only defined
     export.
  3. `check-game-abi.sh` passes for baseq2 and fails when a symbol is removed
     from `game-abi.txt` (reviewer tries it).
  4. `gameload` test (built with the exact main-module flags, `dlopen`s
     `/baseq2/game.wasm`, calls `GetGameAPI` and `ge->Init` with stub imports,
     then triggers `gi.error` → `longjmp` back to the caller) passes in node
     and in headless Chromium via Playwright.
  5. A native build still works: `cmake -S . -B build-native
     -DYQ2_BUILD_CLIENT=OFF && cmake --build build-native` builds `q2ded` and
     `game.so` (no SDL on this host); `GetPlayerSpeed` declaration fixed.
  6. Report in the chunk notes: wasm sizes (raw and gzip) of `quake2.wasm` and
     `game.wasm`, and for comparison the size with `MAIN_MODULE=1`.
- **Tests:** the gameload test; build both trees.
- **Depends on:** nothing. **Risk:** medium (static renderer de-dup, port
  flags under CMake). **Tier:** advanced — touches build, renderer and
  dynamic-linking flags at once, and its choices bind every later chunk.
- **Implementation notes (C1, as built):**
  - Commands: `stuff/emscripten/setup.sh` (writes `$DEPS_DIR/env.sh`),
    `stuff/emscripten/build.sh` (extra arguments go to CMake),
    `node stuff/emscripten/test/gameload.test.js [build-web]`,
    `stuff/emscripten/check-game-abi.sh [game.wasm [game-abi.txt]]`
    (also a build step, target `check-game-abi`),
    `stuff/emscripten/fetch-demo-data.sh` (`DEMO_EXE=` reuses a download).
    `setup.sh` also honours `SDL3_DIR` (reuse an SDL checkout of the tag).
  - The static renderer in `vid.c` is selected by `YQ2_STATIC_RENDERER`
    (set only by the Emscripten build) rather than `__EMSCRIPTEN__`, because
    that is what makes `GetRefAPI` a linked-in symbol; `VID_HasRenderer`
    reports only `gles3` then. `vid_renderer` is ignored.
  - **D3 correction:** Emscripten's `dlopen` does *not* fail on a missing
    function import. It installs a lazy stub that resolves on the first
    call (`proxyHandler` in the generated JS), and an unresolved one then
    fails with an unhelpful JS `TypeError` ("resolved is not a function";
    seen in a release build: `dlopen` of a game whose `strtok` was not
    exported succeeded). So the clear error comes from `check-game-abi.sh` at build time. C2
    should add a pre-check in `Sys_GetGameAPI` under `__EMSCRIPTEN__`
    (an `EM_JS` comparing `WebAssembly.Module.imports` of the file with
    the main module's symbols) to name missing symbols for third-party mods.
  - `check-game-abi.sh` reads imports with node's
    `WebAssembly.Module.imports`; `llvm-nm` on a linked side module lists
    only its exports. `llvm-nm game.wasm` shows `GetGameAPI` plus the two
    linker-generated `__wasm_apply_data_relocs` and `__wasm_call_ctors`,
    which every side module exports for the loader. The script fails on any
    `env` function or `GOT.func` import not in the list and on any
    `GOT.mem` import (data such as `stderr` can't be exported through
    `EXPORTED_FUNCTIONS`); it warns about exports besides `GetGameAPI`.
  - `game-abi.txt` has 168 symbols (baseq2 imports 33). `sniprintf` and
    `__small_snprintf` don't exist in Emscripten's libc and are not listed.
    `_main` is appended into a generated `build-web/main-exports.txt`
    because `EXPORTED_FUNCTIONS` can only be given once.
  - The main-module flags are shared by `quake2` and `gameload` (CMake list
    `yquake2EmMainLinkOptions`) and additionally contain
    `-sEXPORTED_RUNTIME_METHODS=FS` (the test runner, and C2's loader, write
    files into MEMFS). SDL/WebGL flags are only on `quake2`.
  - The game stays `add_library(game MODULE)` with `SUFFIX .wasm` and
    `-sSIDE_MODULE=1`; Emscripten 6.0.13's toolchain file supports shared
    libraries with CMake 3.31. `CMAKE_C_COMPILE_OPTIONS_PIE` is set to
    `-fPIC` so executables compile with `-fPIC`, not `-fPIE`.
  - `-DYQ2_BUILD_CLIENT=OFF` also turns cURL, OpenAL and all renderers off,
    so a server-only configure needs neither SDL, OpenGL nor cURL.
  - Small fixes found on the way: `stb.c` needs `<limits.h>` once it no
    longer contains the stb_image implementation; the Emscripten hunk
    allocates `maxhunksize + sizeof(size_t)` because `Hunk_Alloc`'s bound
    allows 8 bytes past `maxhunksize` (hidden natively by page rounding).
  - Sizes (Release, `-O2`, raw / `gzip -9`): `quake2.wasm` 1 475 733 /
    524 860 bytes, `quake2.js` 278 348 / 65 085, `baseq2/game.wasm`
    450 245 / 127 042. With `-DYQ2_EM_MAIN_MODULE=1` (comparison only):
    `quake2.wasm` 2 464 019 / 956 700, `quake2.js` 610 782 / 135 833,
    i.e. `MAIN_MODULE=2` saves ~0.99 MB raw / ~0.43 MB gzipped on the wasm.
  - Fix pass after review:
    - `setup.sh` modifies only an emsdk it created itself (marker file
      `.git/yq2-setup-managed`; an empty `EMSDK_DIR` counts as new). An
      existing emsdk without 6.0.13 active is refused with instructions,
      never re-fetched, checked out or re-activated.
    - `-sMALLOC=dlmalloc` is pinned in the main-module flags: the hunk's
      `Hunk_End` needs `realloc` to shrink in place (dlmalloc and emmalloc
      do; mimalloc moved blocks in a reviewer's test).
    - **setjmp/longjmp inside game modules is unsupported for now.** A side
      module using them imports `__wasm_setjmp`, `__wasm_setjmp_test`,
      `__wasm_longjmp` and the `__c_longjmp` exception tag; the engine
      exports none of them and a tag can't go through `EXPORTED_FUNCTIONS`,
      so `dlopen` would fail. `check-game-abi.sh` rejects such modules with
      an explanation (verified with a small setjmp side module). baseq2
      doesn't use setjmp; `gi.error` longjmps in the engine, which works.
    - `game-abi.txt` may contain `#` comment lines (filtered by CMake and
      the check script) and documents the above.
  - Not done here (C2): `quake2.html` in Chromium currently stops at the
    "shouldn't be run as root" check, as expected. The root-check skip
    under `__EMSCRIPTEN__` belongs to C2.

- **Follow-ups from revision 2 (not C1 rework):** C2 moves `stuff/emscripten/*`
  to `scripts/` and `tests/web/` (D2) and adds the `Sys_GetGameAPI` import
  pre-check; C3 replaces nothing of C1's CMake but adds `ext/vnet`; C8 runs
  `check-game-abi.sh` on the addons (they pass today, section 5).

### C2. Runtime bring-up: main loop, platform layer, page skeleton, single player

- **Goal:** the demo plays in Chromium from a minimal page that already has
  the reference's structure; the main loop is the hidden-tab-ready
  `Sys_WebFrame()` (D5, D10).
- **Consult:** `DL:web/index.html`, `DL:web/page.js` (overlay, click to
  start, `primeAudio`, `fit`, IDBFS sync queue, test hooks and the
  `?test=1` locality rule), `DL:web/config.js`, `DL:scripts/build-wasm.sh`,
  `DL:scripts/serve-wasm.sh`, `DL:scripts/setup-emsdk.sh`,
  `DL:scripts/fetch-test-data.sh`, `DL:tests/tools/serve.js`,
  `DL:tests/tools/run-wasm.js`, `DL:tests/web/lib.js`,
  `DL:tests/web/smoke`-style scenarios (`demo-page.js`, `exits.js`,
  `persist.js`), `DL:doco/browser/02-emscripten-port.md`,
  `DL:doco/browser/building.md` §6–7, §11.
- **Files:** move C1's scripts/tests (D2) and update `.gitignore`;
  `scripts/build-wasm.sh` (copies `web/*` into `build-web/release/`),
  `scripts/serve-wasm.sh`, `scripts/fetch-test-data.sh` (demo exe → verified
  `testdata/`), `scripts/run-headless.sh` (q2ded, non-root via `setpriv`);
  `web/index.html`, `web/page.js`, `web/page.css` (plain for now; C7 does the
  design), `web/config.js` (`data`, `relay: ''`, `testMode: false`);
  `src/common/frame.c` (`Sys_WebFrame`, `emscripten_set_main_loop`, elapsed
  clamp), `src/backends/unix/main.c` (skip root/euid check, stdin, signal
  handler under `__EMSCRIPTEN__`), `src/backends/unix/system.c`
  (`Sys_Quit`/`Sys_Error`: stop the loop, flush IDBFS, tell the page;
  `Sys_ConsoleInput` NULL; `Sys_GetGameAPI` import pre-check naming missing
  symbols), `src/server/sv_main.c` (no master heartbeats under Emscripten),
  IDBFS mount for `$HOME/.yq2` (minimal; C7 completes persistence),
  `tests/web/smoke.js`, `tests/web/gameload.js` (moved).
- **Data in this chunk:** only the test path: `?test=1&files=...` fetches
  files into MEMFS (as `DL` `files=`), served from `testdata/` by
  `scripts/serve-wasm.sh`. The real data pipeline is C7.
- **Acceptance (demo data from `scripts/fetch-test-data.sh`):**
  1. `node tests/web/smoke.js` (headless Chromium) passes, asserting from the
     console: `baseq2/game.wasm` loaded; no `Aborted`, no page errors;
     `timedemo 1; demo q2demo1.dm2` prints the frames/seconds/fps summary
     (1400-byte demo messages play back); after `map demo1` the canvas is not
     uniform (> 10% non-black pixels).
  2. `map doesnotexist` prints the error and the loop keeps running.
  3. `quit` stops the loop and the page shows the end state; no exceptions.
  4. A game module with a missing import (throwaway: `game-abi.txt` without
     `strtok`, rebuild) makes `Sys_GetGameAPI` print the missing symbol's name
     instead of a JS `TypeError`.
  5. `Sys_WebFrame` is the only per-frame entry point (reviewer reads
     `frame.c`); a `?test=1&fast=1`-style knob may drive it from a
     `MessageChannel` instead of rAF (proves the hidden path's mechanism
     early; C5 builds on it).
  6. The moved scripts work from their new paths; `tests/web/gameload.js`
     passes; native `scripts/build-native.sh` (Makefile, server/game only on
     this host) and `scripts/run-headless.sh +map demo1` still work.
- **Depends on:** C1. **Risk:** high (first real run: WebGL2 gaps in the
  GLES3 renderer, stack, timing). **Tier:** advanced — open-ended runtime
  debugging across renderer, SDL, main loop and page.
- **Implementation notes (C2, as built):**
  - Moves (D2): `stuff/emscripten/setup.sh` → `scripts/setup-emsdk.sh`
    (same behaviour and variables), `build.sh` → `scripts/build-wasm.sh`
    (also copies `web/*` into `build-web/release/`; `clean` removes the
    build directory), `fetch-demo-data.sh` → `scripts/fetch-test-data.sh`,
    `game-abi.txt` and `check-game-abi.sh` → `scripts/`, `test/gameload.c`
    and `gameload.test.js` → `tests/web/gameload.{c,js}`. The C1 notes'
    commands now live at these paths. New: `scripts/setup.sh` (native
    packages, apt or pacman; `--server` for q2ded only), `scripts/build-native.sh`
    (wraps the Makefile; builds everything when SDL 3 or SDL 2 development
    files are found, with `WITH_SDL3=no` for SDL 2, else `server game`;
    `--server`), `scripts/run-headless.sh` (q2ded on `testdata/`,
    `setpriv` to nobody when root, temporary `HOME`, `--timeout`, default
    20 s, then status 124), `scripts/serve-wasm.sh` + `tests/tools/serve.js`
    (build-web/release with every file of `testdata/` mounted at its path).
  - Test data: `scripts/fetch-test-data.sh` keeps the unmodified archive
    (`testdata/q2-314-demo-x86.exe`, for C7) and extracts
    `testdata/baseq2/pak0.pak`, `testdata/baseq2/players/`,
    `testdata/license.txt` (size and MD5 checked; `--demo-exe FILE` or
    `DEMO_EXE=` reuses a download). `/testdata/` is git-ignored.
  - Build output: `quake2.{js,wasm}` only (no `quake2.html`; the page is
    `web/index.html`), `-sMODULARIZE=1 -sEXPORT_NAME=createQuake2
    -sINVOKE_RUN=0 -sEXIT_RUNTIME=1`, runtime methods
    `FS,ENV,IDBFS,callMain,UTF8ToString,stringToUTF8` (quake2 only; the
    gameload test keeps `FS`). This supersedes the file list of C1's
    acceptance 2. `YQ2_EM_GAME_ABI` (CMake cache path, default
    `scripts/game-abi.txt`) exists for `tests/web/missing-import.sh`.
  - Main loop (`src/common/frame.c`): under `__EMSCRIPTEN__`,
    `Qcommon_Mainloop` registers `Sys_WebFrame()` with
    `emscripten_set_main_loop(..., 0, 1)` (requestAnimationFrame);
    `Sys_WebFrame` computes the elapsed time, clamps it to 0..250 ms
    (`WEB_MAX_FRAME_USEC`), sets `curtime` and calls `Qcommon_Frame`. It is
    the only per-frame entry point (exported, `Module._Sys_WebFrame`).
    **rAF always (fix pass):** SDL3's Emscripten backend turns the
    renderer's `SDL_GL_SetSwapInterval(r_vsync)` (at each renderer start,
    applied at its next event pump) into `emscripten_set_main_loop_timing`:
    `r_vsync 0` meant `setTimeout(0)`, which a browser keeps running,
    throttled, in a hidden tab, against D10 (a hidden single-player game
    pauses). `Sys_WebFrame` therefore puts the timing back to
    `EM_TIMING_RAF, 1` after each frame when it differs: the browser paces
    the game and `r_vsync` has no effect in the browser. Test pacing
    `?test=1&fast=1` (`Module.q2Fast`): the page drives the frames itself:
    `Qcommon_Mainloop` hands `Module._Sys_WebFrame` to the page's
    `Module.q2DriveFrames` (`web/page.js`), which calls it from its own
    `MessageChannel` messages (counted in `Module.q2Pacing.frames`), and
    leaves with `emscripten_exit_with_live_runtime()` instead of setting up
    Emscripten's main loop (whose timing SDL would rewrite: the first
    version replaced `MainLoop.setImmediate`, and SDL's swap interval put
    it back on rAF, unnoticed by a test that only checked a flag).
  - **Native change in `Qcommon_Frame`:** with vsync reported active the
    target frame rate came from `GLimp_GetRefreshRate()` alone, and a
    refresh rate of 0 (always so in the browser; also natively under Xvfb:
    "Real display mode: 640x480@0") gave a target of 0 fps: no frame ever ran
    (the browser game froze on its first picture). Now a refresh rate of 0
    counts as unknown and `vid_maxfps` applies, as without vsync. Nothing
    changes when a refresh rate is reported.
  - `unix/main.c`: no signal handler, root/euid check or stdin setup under
    Emscripten. `unix/system.c`: `Sys_ConsoleInput` returns NULL;
    `Sys_Quit`/`Sys_Error` (no stdin calls) end with `Sys_WebExit`: the
    message goes to `Module.q2ExitMessage`, then
    `emscripten_cancel_main_loop()` and `emscripten_force_exit(code)` (the
    main loop keeps the runtime alive, so a plain `exit()` would not reach
    `Module.onExit`). The page's `onExit` writes `$HOME/.yq2` to IndexedDB
    (sync queue) and shows its end or error state. `sv_main.c`: no master
    heartbeats or shutdown messages under Emscripten.
  - `Sys_GetGameAPI` import pre-check (C1 follow-up): an `EM_JS` compiles
    the file once more (`new WebAssembly.Module`, synchronous, fine for
    game-module sizes) and checks every import against the main module's
    `wasmImports` (functions, `GOT.func`, tags) and `GOT` (`GOT.mem`); the
    missing names are printed ("Loading library: /q2/baseq2/game.wasm needs
    1 symbol this engine doesn't export (see scripts/game-abi.txt): strtok")
    and the load fails as a missing game does (`ERR_DROP` "failed to load
    game DLL", the loop goes on). It reads Emscripten internals
    (`wasmImports`, `GOT`), i.e. the dynamic linker's own table, so it
    checks what `dlopen` will resolve, JavaScript library functions
    included (kept over comparing with the embedded `game-abi.txt`, which
    lists what the engine is meant to export, not what it does); without
    those internals it skips the check and says so with `Com_Printf`
    ("can't check the imports of ..."), so a renamed internal shows in the
    output. The extra compile takes about 1 ms for baseq2. A loaded
    module is announced as "Loaded game module: <path>" (Emscripten only;
    natively the line stays `Com_MDPrintf`).
  - Page (`web/`, adapted from `DL:web/` with attribution): `config.js`
    (`Q2_CONFIG = { data, relay: '', testMode: false }`), `index.html`,
    `page.css` (plain), `page.js`: loads `quake2.js`, mounts IDBFS on
    `/home/web_user/.yq2` and loads it before `main`, fetches
    `baseq2/game.wasm` and the data into `/q2` (`-datadir /q2`), click to
    start (`primeAudio` hands an `AudioContext` made in the click to SDL3 as
    `Module.SDL3.audioContext`), `fit`, the sync queue (closes of files
    written below `~/.yq2`, a 1 s check, `visibilitychange`, `pagehide`,
    exit), the `?test=1` locality rule, hooks `args=`, `files=URL[=PATH]`,
    `persist=0`, `nolock=1`, `audio=dummy`, `fast=1`, and `window.q2State`,
    `q2Out`, `q2Err`, `q2Exit`, `q2Test`. Game arguments: `-datadir /q2 +set
    vid_fullscreen 0 +set r_mode 4` (640x480).
  - **Data deviation:** `config.js`'s `data` is, for now, a list of plain
    files (`{ url, path }`, default `baseq2/pak0.pak` next to the page, which
    `scripts/serve-wasm.sh` serves from `testdata/`), fetched on each visit
    without checks, so the served page is playable; `files=` replaces it in
    tests. C7 replaces this with the archive download, checks and cache
    (D14).
  - SDL3 and the canvas: SDL3 sets the canvas to 1x1 when it makes a window
    and takes any CSS size it then finds as the window size ("external
    size"); the page's CSS scaling made a 924x693 window under a 640x480
    video mode (the picture in a corner). `page.js` drops its CSS size when
    the canvas is set to 1x1 (property hook on the canvas) and puts it back
    once SDL has sized it, so `vid_restart` works too.
  - The demo command is `demomap q2demo1.dm2` (this engine has no `demo`
    command): the smoke test runs `+set timedemo 1 +demomap q2demo1.dm2`.
    The demo, recorded on `demo2`, plays 633 frames.
  - CMake: the native CMake configure needs CMake >= 3.31
    (`cmake_minimum_required`); the system's 3.28 refuses, so use
    `build-deps/cmake-venv/bin/cmake` (from `scripts/setup-emsdk.sh`).
  - In this container `scripts/setup.sh` was run (apt: `libsdl2-dev`, as
    Ubuntu 24.04 has no `libsdl3-dev`, `libgl1-mesa-dev`, `libopenal-dev`,
    `libcurl4-openssl-dev`): `scripts/build-native.sh` then builds the
    client too (`WITH_SDL3=no`), and under `xvfb-run` the native client
    played the timedemo (633 frames, 4.6 s).
  - Seen, harmless, left for later: WebGL warnings at renderer start
    ("texParameter: no texture bound to target", 4x) and per frame
    ("invalidateFramebuffer: invalid attachment"), "GPU stall due to
    ReadPixels" in headless Chromium. The timedemo runs at ~45-50 fps in
    headless Chromium with either pacing (bound by drawing in software GL),
    ~14 s in total.
  - Sizes (Release, raw / `gzip -9`): `quake2.wasm` 1 469 242 / 521 983,
    `quake2.js` 281 194 / 65 933, `baseq2/game.wasm` 450 245 (unchanged).
  - Acceptance as run here (demo data from `scripts/fetch-test-data.sh`):
    1–3 and 5: `node tests/web/smoke.js` (timedemo summary,
    `Loaded game module: /q2/baseq2/game.wasm`, fast pacing counted (fix
    pass: during the timedemo >= 633 frames run by the page, as many
    `MessagePort` posts, no `requestAnimationFrame`), normal pacing in a
    second game (rAF >= 20/s, no `setTimeout(0)`, with `r_vsync 0`, then
    `r_vsync 1; vid_restart` and `r_vsync 0; vid_restart`, picture drawn
    afterwards; 29 checks in all; against the build of the first version
    the 4 pacing checks fail: rAF in fast mode, `setTimeout(0)` with
    `r_vsync 0`),
    canvas after `map demo1` ~37% lit, `map doesnotexist` → "Can't find
    maps/doesnotexist.bsp" and a later `echo` still runs, `quit` → end
    state, status 0, no output afterwards, no exceptions, no page or
    console errors; a fatal error without data ends in the error state with
    the game's message); `SMOKE_SABOTAGE=blank` and `=noquit` make the
    picture and end-state checks fail. 4: `tests/web/missing-import.sh`
    (builds `build-web-noabi/` without `strtok` in the export list).
    6: `node tests/web/gameload.js`, `scripts/check-game-abi.sh`,
    `scripts/build-native.sh --server` (and the full client after
    `scripts/setup.sh`), `scripts/run-headless.sh +map demo1` (status 124
    after the timeout, map loaded), the CMake native server build.

### C3. vnet in both build systems, and the fragmentation shim

- **Goal:** `ext/vnet` (v0.5.0) is a submodule built by the Makefile (primary
  native) and by CMake (browser); `net_frag.c` is complete and proven by
  native tests, including over vnet loopback with impairment.
- **Consult:** vnet `doco/integration.md` ("Vendoring without CMake"),
  `DL:src/Makefile` (vnet lines near 1409 and 1586), `DL:.gitmodules`,
  `DL:scripts/build-native.sh` (`NOVNET=1`), `DL:scripts/build-relay.sh`,
  `DL:doco/browser/01-vnet-transport.md` §1.
- **Files:** `.gitmodules`, `ext/vnet` (submodule at `v0.5.0`), `Makefile`
  (`WITH_VNET ?= yes`, vnet objects with their own flags, the new files in
  the client and server object lists, a clear error if the submodule is
  missing), `CMakeLists.txt` (`add_subdirectory(ext/vnet)`, PIC, link into
  `quake2`/`q2ded`), `scripts/build-relay.sh`,
  `src/backends/generic/net_frag.c`, `src/backends/generic/header/net_frag.h`,
  `tests/net/test_net_frag.c`, `tests/net/test_frag_vnet_loopback.c`,
  `scripts/test-native-unit.sh` (builds and runs them with the system
  compiler; also registered with ctest).
- **Shim API (suggested):** `NETF_Encode` → 1 or 2 wire datagrams;
  `NETF_Decode(table, from, wire, len, out, outcap, now_ms)` → packet length,
  0 (incomplete/duplicate) or a negative drop reason; counters.
- **Acceptance:**
  1. `git clone --recurse-submodules` then `scripts/build-native.sh` builds
     with vnet (log shows vnet objects with `-std=c11
     -D_POSIX_C_SOURCE=200809L`); `WITH_VNET=no` builds without; a missing
     submodule with `WITH_VNET=yes` stops with the hint.
  2. `scripts/test-native-unit.sh` passes: sizes 0, 1, 1099 (whole), 1100,
     1400 (2 fragments), > 2192 rejected; out-of-order, duplicate fragments
     and packets; same id from two sources; expiry; eviction; malformed,
     unknown-version and truncated headers dropped without out-of-bounds
     reads; id wrap; too-small output buffer rejected. Also under
     `-fsanitize=address,undefined`.
  3. Loopback test: 10 000 random-size packets (1..1400) between two vnet
     loopback contexts with `lat=30,jit=20,loss=5,dup=2,reorder=5,seed=N`;
     every delivered packet byte-identical to one sent; delivery ratio within
     the expected bound for two-fragment loss.
  4. `scripts/build-wasm.sh` still builds with vnet linked (no behaviour
     change yet); `scripts/build-relay.sh` builds the relay outside the
     source tree.
- **Depends on:** C1 (C2 for the scripts' new home). **Risk:** low.
  **Tier:** standard — a self-contained, fully specified module plus build
  lines.
- **Implementation notes (C3, as built):**
  - Commands: `scripts/test-native-unit.sh [--plain|--asan]` (both by
    default; `SEEDS="1 2 3"` sets the loopback seeds; builds into
    `build/unit/`), `scripts/build-relay.sh`, `make WITH_VNET=no ...`,
    ctest from a native CMake configure (`ctest --test-dir <build>`:
    `net_frag`, `frag_vnet_loopback_1..4`; option `YQ2_BUILD_TESTS`).
  - Makefile: `WITH_VNET:=yes` (in the options block, so `config.mk` and the
    command line override it). All of `ext/vnet/src/*.c` go to
    `build/<type>/vnet/*.o` with vnet's flags (`-std=c11`, `-D_POSIX_C_SOURCE=200809L`,
    `-D_DARWIN_C_SOURCE` on macOS, `-D_WIN32_WINNT=0x0601 -DWIN32_LEAN_AND_MEAN`
    on Windows, `-Wall -Wextra`, `-O2`, the sanitizer flags under `ASAN`/`UBSAN`),
    once, and are linked into both `quake2` and `q2ded`; the build log prints
    `CC ext/vnet/src/x.c (vnet: -std=c11 -D_POSIX_C_SOURCE=200809L)`. The
    engine's own CFLAGS get `-DUSE_VNET -Iext/vnet/include` (nothing uses
    them before C4). A missing `ext/vnet` stops every goal except
    `clean`/`cleanall`/`config` with the `git submodule update --init` hint.
    `net_frag.o` is in both object lists regardless of `WITH_VNET` (it is
    pure). Windows and macOS were reviewed, not built.
  - CMake: `YQ2_WITH_VNET` (ON), `add_subdirectory(ext/vnet)` after the
    Emscripten block (so its objects get the same `-fPIC`/wasm-exception
    flags), `vnet` linked into `quake2`/`yquake2`/`q2ded` only (not into the
    game or renderers), `net_frag.c` in `Backends-Generic-Source`. In the
    browser build nothing references vnet yet, so the static archive adds
    nothing to `quake2.wasm` until C4/C5; the tests (smoke, gameload,
    missing-import, check-game-abi) pass unchanged.
  - **Shim API as built (differs from the suggestion):** `NETF_Decode`
    returns a length >= 0 (0 is a valid empty packet), `NETF_PENDING` (-1,
    first fragment stored) or `NETF_DUPLICATE` (-2, fragment ignored), or a
    drop reason (`NETF_DROP_*`, test with `NETF_IsDrop`), because 0 cannot
    mean both "incomplete" and "empty packet". `NETF_Encode(sender, stats,
    pkt, len, out[2])` returns 1 or 2. The source of a datagram is a
    `netf_source_t` (the layout of `vnet_addr`; compared field by field). State is `netf_sender_t` (id counter) and
    `netf_table_t` (slots and counters) per socket.
  - Edge-case rules: slice 0 must be exactly 1096 bytes and slice 1 1..1096
    (a sender cannot produce anything else, so anything else is
    `NETF_DROP_BADFRAG`); an empty datagram, or a fragment without slice
    bytes, is `TRUNCATED`; ids count only fragmented packets; a rejected
    (too long) packet uses no id. A *delivered* fragmented packet stays in
    its slot, marked done, until it is 1000 ms old, so network-duplicated
    fragments are ignored (a duplicated whole packet is delivered twice, as
    before; netchan drops it). A packet that does not fit the caller's buffer
    is dropped (`NOSPACE`) when it completes and not delivered again by
    repeats. Table: 32 slots (about 70 KB per socket); the oldest done entry,
    else the oldest waiting one, is evicted when it is full; the first
    version had 8 slots and evicted waiting entries at the test's send rate
    once duplicates were counted. A clock that steps back re-stamps the
    waiting entries with the new time (so they still expire). Sources are
    compared field by field (family, port, 4 or 16 address bytes), never
    with `memcmp`, because `vnet_addr` has padding. `NETF_Decode`'s clock
    is already `uint64_t`.
  - The loopback test sends one packet per 8 virtual ms (about a client's
    rate; at 1 ms the table evicts, which is also what a real server
    flooded with fragments would do) with the plan's impairment on the
    sender and checks: no packet delivered that was not sent (byte
    comparison by hash and `memcmp`), no malformed drops, no evictions, and
    delivered count within 3 % of 0.95 x 1.02 per whole packet plus
    0.95 x 0.95 per two-fragment packet (measured: within 0.9 % over seeds
    1-8).

### C4. vnet net driver and rooms in the engine (native first)

- **Shim use (from the C3 review):** seed each socket's `NETF_SenderInit`
  id randomly (per vnet context), and give `NETF_Decode` `vnet_time()` (64
  bit), not `Sys_Milliseconds()` (an `int` that wraps). Otherwise a restarted
  sender that gets the same address within 1 s can have a stale slice 1
  joined to a new slice 0, and netchan has no checksum to notice.
- **Goal:** the shared driver works natively: a native `q2ded` or native
  client hosts or joins rooms over relay-UDP with Quake's full protocol,
  fragmented packets included; plain UDP is unchanged without a relay.
- **Consult:** `DL:src/i_vnet.c`, `DL:src/i_vnet.h` (status API for lobby and
  page), `DL:doco/browser/01-vnet-transport.md` (scope, errors, Outcome's "For
  later briefs"), `DL:doco/browser/code-facts.md` §13,
  `DL:tests/net/lib.sh` (relay start, room-code read, cleanup, output caps),
  `DL:tests/net/test-relay.sh`, `DL:tests/net/test-relay-errors.sh`.
- **Files:** `src/backends/generic/net_vnet.c` + header (status API:
  state, room code, own address, member cap, last error, counters),
  `src/common/header/common.h` (`NA_VNET`), `src/backends/unix/network.c`,
  `src/backends/windows/network.c` (mirror; reviewed by reading),
  per-frame poll, `src/client/menu/menu.c` (native: with `net_relay_udp` set,
  Join Server offers a "room code" field and Start Network Server shows the
  code; unchanged otherwise), `tests/net/q2probe.c` (a tiny Quake protocol
  client on the driver), `tests/net/lib.sh`, `tests/net/test-relay.sh`,
  `tests/net/test-relay-errors.sh`.
- **Acceptance:**
  1. Without `net_relay_udp` the old path is untouched: `q2ded +map demo1`
     listens on UDP 27910 as before and no vnet context is created.
  2. `tests/net/test-relay.sh`: relay on `127.0.0.1:0`; `q2ded +set
     net_relay_udp 127.0.0.1:<port> +set maxclients 4 +set deathmatch 1 +set
     rcon_password x +map demo1` (non-root); the `Room code:` line is read;
     `q2probe room:<code>` gets `challenge`, then `client_connect`, then the
     full `rcon x cvarlist` output (several ~1384-byte OOB packets, each
     fragmented, reassembled exactly), and the server proves it reassembled
     a > 1100-byte OOB packet from the probe.
  3. The same with `VNET_IMPAIR` (seed per process): challenge and connect
     still succeed; no corrupted output.
  4. `test-relay-errors.sh`: no relay configured, bad code, no such room,
     room full, relay unreachable, relay killed mid-game (host announces and
     re-creates a room) — each ends with its message within a time limit, no
     endless retry.
  5. Mixed mode: with a relay set, a plain UDP `getchallenge` to
     `127.0.0.1:27910` is still answered.
  6. If `libsdl2-dev` is installable here (it was in an apt dry run), a
     native client built with `WITH_SDL3=no` under `xvfb-run` joins the
     `q2ded` room with `connect room:<code>` and reaches the game (console
     log); otherwise state that it was not run.
- **Depends on:** C3. **Risk:** high. **Tier:** advanced — the core of the
  networking design with many interacting states.
- **Implementation notes (C4, as built):**
  - Commands: `tests/net/test-relay.sh [--only RE] [--impair SPEC] [--keep]`
    (cases `no-relay`, `room`, `impaired`, `lost-connect`, `vanished`,
    `client`; about 40 s),
    `tests/net/test-relay-errors.sh [--only RE] [--keep]` (cases `no-relay`,
    `bad-code`, `no-room`, `room-full`, `unreachable`, `relay-killed`; about
    45 s). Both need `release/q2ded` and `testdata/`, build the relay
    (`scripts/build-relay.sh`) and `build/net/q2probe` when missing or
    stale, start every relay on `127.0.0.1:0`, run `q2ded` as nobody, need
    UDP 27910 free, and stop everything they started. `client` needs
    `release/quake2` and `xvfb-run` (skipped, said so, otherwise). The
    console command `net_status` prints the relay, both rooms, the last
    failure, the next retry and the counters (the tests read it by rcon).
  - Files: `src/backends/generic/net_vnet.c` and `header/net_vnet.h` (the
    driver, the status API `NETV_GetStatus`/`netv_status_t` for C5/C6;
    `WITH_VNET=no` compiles it to stubs and a room address prints "this
    build has no vnet support"), the hooks in `common.h` (`NA_VNET` last in
    the enum; `NET_Frame`, `NET_IsRoomAddress`, `NET_RoomFailed`,
    `NET_LeaveRoomSoon`, `NET_AddressGone`), `unix/network.c` and
    `windows/network.c` (the same hooks; Windows reviewed, not built),
    `frame.c` (`NET_Frame()` after `Cbuf_Execute()` in both
    `Qcommon_Frame` variants), `menu.c`, `tests/net/q2probe.c`,
    `tests/net/lib.sh` (adapted from `DL:tests/net/lib.sh`), the two test
    scripts; `net_vnet.c` added to the Makefile's client and server objects
    and to CMake's `Backends-Generic-Source`.
  - Addresses: an `NA_VNET` `netadr_t` keeps the member's 10.0.0.N in
    `ip[0..3]`, the port in `port`, the room code in `ipx[0..5]` and the
    context's generation in `scope_id` (0: parsed from a string, "the
    current room"). Strings: `room:CODE` (the host, 10.0.0.1, port 27910),
    `room:CODE:PORT`, and `room:CODE/A.B.C.D:PORT` (what `NET_AdrToString`
    prints, so `status` and `connect` round-trip). The prefix and the code
    are case-insensitive; the code alphabet is vnet's (no I, O, 0, 1).
    Comparison is field-wise, generation included, so an address of a
    room left since never matches a new one.
  - Contexts: one per netsrc (`NS_SERVER` hosts, `NS_CLIENT` joins),
    backend `VNET_BACKEND_RELAY_AUTO`; natively the relay host is looked up
    once per context (`vnet_resolve_host`) and given as a number. Each
    context gets a random NETF sender id (time, `vnet_time`, address and
    generation mixed; `randk()` is the same sequence every run) and
    `NETF_Decode` gets `vnet_time()`. Datagrams from 10.0.0.254/255 are
    ignored. Sends that return `VNET_EAGAIN`/`EIO`/`ENOTCONN` count as
    drops; other errors are counted and shown with `developer 1`.
  - Hosting is decided every frame: wanted while `NET_Config(true)` is in
    force, a relay is configured, a server runs, and `maxclients` exceeds
    1 (a listen server) or 0 (`q2ded`); so single player never makes a
    room, a map change keeps it, `NET_Config(false)` leaves it ("Left room
    X."). The host socket's port is the `port` cvar. On READY: "Room code:
    X", "Players join with "connect room:X" (relay R; you are 10.0.0.1, the
    room takes N members)", the warning when `maxclients` is more than the
    room takes, and `net_room` (CVAR_NOSET, set with `Cvar_ForceSet`). These
    lines are flushed to stdout (`q2ded`'s stdout is fully buffered in a
    pipe; the tests also use `stdbuf -oL`).
  - A change of `net_relay*` leaves the rooms made with the old settings
    (each context remembers the settings it was made with; a join started
    in the same frame as the change, as `q2probe` and `+set ... +connect` do,
    is kept).
  - **Deviation: packets sent while joining are held, not dropped.** Up to
    8 (`NETV_PENDING`) are queued while the joiner's context is CONNECTING
    and sent on READY; dropping them, as the plan said, cost a 3 s
    `getchallenge` resend on every join.
  - **Deviation: a joiner gives up on any failure; only the host retries.**
    A failed join or a lost room prints "Can't join room X on relay R:
    reason." or "Lost room X: reason."; `CL_CheckForResend` ends a
    connect, and `CL_ReadPackets` disconnects a connected client
    (`NET_RoomFailed`, which also clears the failure, so the next `connect`
    starts afresh at once). A failure nobody took up that way (packets to
    the room outside a connect, such as `rcon`) makes a send try a new
    context at most every 5 s; a `connect` clears it. Retrying a join every 5 s would keep a player
    on "Connecting" forever for a mistyped code. The host retries after 5 s,
    doubling to 60 s ("... A new room in N s."); `VNET_EPROTO`, `EINVAL`
    and `ENOTSUP` stop it ("Rooms are off until the relay setting
    changes.").
  - **Hooks the plan did not list:** `cl_network.c` (above, and
    `CL_Disconnect` calls `NET_LeaveRoomSoon`: the room is left 5 s later
    unless the client sends to it again, so `reconnect` keeps it), and
    `sv_main.c` (`SV_CheckTimeouts` drops a player whose room closed:
    "NAME left: the room closed", instead of a 2-minute timeout).
  - **Deviation: mixed mode sleeps at most 2 ms.** `NET_Sleep` uses
    `vnet_wait` when the server has no UDP socket; with both a UDP socket
    and a host room, `select()` cannot see the room's datagrams, so its
    timeout is capped at 2 ms while a host context exists. Without a relay
    nothing changes.
  - `net_relay_udp` is `CVAR_ARCHIVE` (a native player sets it once);
    `net_relay`, `net_relay_wt` and `net_relay_certhash` are not (the page
    sets them, D15). All four are empty by default.
  - Menus (native, only with `net_relay_udp` set): Join Server has a
    "room code" field on top (Enter runs `connect "room:CODE"`; a typed
    `room:` prefix is accepted); Start Network Server shows "room code:
    CODE" when a room exists, else "room code: on the console after
    begin". Checked by hand under Xvfb with `xdotool` (typing a code joins
    the room; begin creates one), not by a committed test.
  - The server logs a received rcon command whole ("Rcon from ...:" and
    the text), which is how the tests prove a 1304-byte packet from the
    probe was reassembled; `cvarlist` is padded with 40 cvars from a config
    in the server's home (the command line takes 50 words) so that its
    reply is 4 fragmented packets. q2probe resends every request (also an
    rcon) every second until an answer comes, so the `impaired` case runs
    the probe once, also with `loss=10,dup=5,reorder=10`.
  - **Review fixes (after 31bb72c):**
    - `status` (sv_cmd.c) padded its columns with `16 - strlen()` and
      `22 - strlen()` in a `size_t`: a room address
      (`room:CODE/10.0.0.N:PORT`, longer than 22) wrapped it and the server
      hung for good (a long IPv6 address does the same upstream). Now
      `%-15s ` and `%-21s ` (same output for short values, a space after a
      long one). Test: `room` lists a connected room player by `rcon
      status`.
    - A joiner's socket gets a random port (49152..65535, again on
      `VNET_EADDRINUSE`): the relay gives a new member the lowest free
      10.0.0.N and vnet's first port was always 49152, so after a player
      vanished without a disconnect (a crash; in C5 a closed tab) the next
      joiner had the same address and port and the server rejected it as
      "reconnect rejected: too soon" until the old one timed out. Test:
      `vanished` (relay `-session-timeout 3s`; B gets A's 10.0.0.N).
    - `SVC_DirectConnect` (sv_conless.c, all transports): a repeated
      connect from a slot still `cs_connected`, with the same full address,
      qport and challenge, is answered with `client_connect` again instead
      of being dropped as "too soon" (the challenge proves the address).
      Quake II's client resends its connect until it hears back, so a lost
      `client_connect` cost it up to 2 minutes before. Test:
      `lost-connect` (q2probe `--drop-connect 1` ignores the first answer
      and sends connect again from the same address and qport; the real
      client keeps its room context and address while it resends).
    - The relay's room code is checked (`NETV_ParseCode`) before it reaches
      the console, `net_room`, addresses and userinfo; a bad one fails the
      context with `VNET_EPROTO`. A negative `vnet_recvfrom` result other
      than `VNET_EMSGSIZE` ends the frame's drain (no endless loop on
      `EBADF`).
    - One joined room at a time: while the client's connection uses its
      room (`NET_RoomFailed` is asked about it every frame), a packet to
      another room (an address-book ping, `rcon` with `rcon_address`) is
      refused with "Not sent to room Y: this client is in room X, one room
      at a time (disconnect first)." instead of tearing the connection
      down. `connect` calls `NET_LeaveRoomSoon`, which also clears a
      failure nobody reported (an rcon that could not join), so the next
      `connect` to that code tries again and says why if it fails. Checked
      by hand with the SDL2 client under Xvfb (`pingservers` in the game,
      then `rcon` and `connect` to a code that is no room).
    - Dedicated `Qcommon_Frame` (frame.c) keeps the sub-millisecond rest
      of `servertimedelta` for the next server frame: the server counts
      whole milliseconds, and dropping the rest made its clock about 3 %
      slow (more frames in mixed mode; measured with `timelimit 0.25`: 15
      game seconds took 15.2 s before, 14.7-15.0 s now).
    - The tests give q2ded a FIFO opened read-write as stdin (`lib.sh`):
      upstream `NET_Sleep` `select()`s on stdin, and `/dev/null` is always
      readable.
    - `addip`/`SV_FilterPacket` (game, `g_svcmds.c`) parses a room
      player's userinfo "ip" (`room:CODE/...`) as 0.0.0.0, so IP filters
      cannot single out a room player (comment there).
    - `lib.sh` takes `PROBE_BIN` (a probe built elsewhere) besides
      `Q2DED_BIN`; the new `room` status check, `lost-connect` and
      `vanished` were run against 31bb72c's q2ded and q2probe and failed
      there (server hung on `status`; "too soon" timeouts).
  - Acceptance as run: 1 `test-relay.sh --only no-relay` (UDP 27910, rcon
    over UDP, `net_status` shows no relay and both rooms off); 2 and 5
    `--only room`; 3 `--only impaired`; 4 `test-relay-errors.sh`; 6 `--only
    client` (SDL2 build, `WITH_SDL3=no`, under `xvfb-run`); the review
    fixes `--only 'room|lost-connect|vanished'`. All passed, as
    did `scripts/test-native-unit.sh`, `make WITH_VNET=no`, CMake native
    with ctest, `scripts/build-wasm.sh`, `tests/web/smoke.js`,
    `tests/web/gameload.js`, `scripts/check-game-abi.sh`,
    `tests/web/missing-import.sh` and `scripts/run-headless.sh +map demo1`.

### C5. Browser netplay and hosting from a browser tab (hidden and slow tabs included)

- **Goal:** a browser tab hosts a room as a listen server and keeps it
  playable while hidden; browsers and native players join in every
  combination. This is the main goal of the project.
- **Consult:** `DL:doco/browser/04-browser-netplay.md` (scope, failures end
  visibly, test knobs), `DL:doco/browser/04b-hidden-slow-tabs.md` (design and
  Outcome, incl. the "no real hidden tab" concern),
  `DL:doco/browser/code-facts.md` §6 and §13, `DL:src/sdl/i_web.c` (wake via
  `MessageChannel`, hidden pass, stats `Module.dlHidden`),
  `DL:web/page.js` (relay from config, `relay=`/`relay_wt=`/`relay_cert=`
  test hooks), `DL:tests/web/netplay.js` (scenarios `hidden-host`,
  `hidden-joiner`, `hidden-thin`, `frozen-*`, `impaired`).
- **Files:** `src/backends/generic/net_vnet.c` (Emscripten: RELAY_AUTO from
  `net_relay`/`net_relay_wt`/`net_relay_certhash`, `wake`, timer poll, status
  callbacks to the page), `src/backends/unix/network.c` (no OS sockets under
  Emscripten), `src/common/frame.c` / a new `src/backends/emscripten/web.c`
  (hidden pass: no drawing, elapsed clamp, stats), `web/page.js` (relay rules
  of D15, status line, hidden stats for tests), `tests/web/netplay.js`,
  `tests/net/lib.sh` (shared relay helpers).
- **Acceptance (local relay; console commands via test hooks):**
  1. Browser host + browser joiner (`+set maxclients 4 +set deathmatch 1
     +map demo1`, joiner `connect room:<code>`): both in the game, each sees
     the other in `score`/`players` output; 30 s without disconnect.
  2. Browser host + native joiners: `q2probe` (connect and rcon with
     fragmented replies) and, if built in C4, the native client.
  3. Native `q2ded` host + browser joiner reaches the game and stays 30 s.
  4. Hidden host (imitated as `DL` does: `document.hidden`, `visibilitychange`,
     no rAF, timers held to 1 s): for 30 s the host's server frame rate stays
     at >= 90% of nominal and the joiner keeps receiving snapshots; 0 frames
     drawn while hidden; with the wake disabled (throwaway) the rate drops
     clearly (proves the test). Same for a hidden joiner. A hidden
     single-player tab still pauses.
  5. A real hidden tab once: headed Chromium under `xvfb-run`, host window
     minimized via CDP (`Browser.setWindowBounds` `minimized`), 60 s, same
     checks as 4 (report the result even if only partly conclusive).
  6. Frozen tabs: joiner frozen 3 s recovers; frozen past the timeout is
     dropped by the host and its page says so; frozen host → joiners see a
     plain "host stopped answering".
  7. Impaired native leg (`VNET_IMPAIR` on `q2ded`, `lat=60,jit=20,loss=2`):
     browser joiner still plays 30 s. Optional: WebTransport with a
     `-dev-cert` relay (`st.transport` = `relay-wt` logged).
- **Depends on:** C2, C4. **Risk:** high. **Tier:** advanced —
  asynchronous browser transports, throttling and three-process tests.
- **Implementation notes (C5, as built):**
  - Commands: `node tests/web/netplay.js [--list] [SCENARIO...]` (every
    scenario but `real-hidden`, about 12 min with the default
    `NETPLAY_PLAY=30`): `pair`, `pair-wt`, `native-joiners`, `native-host`,
    `impaired`, `hidden-host`, `hidden-joiner`, `hidden-both`, `csp-self`,
    `csp-none`, `hidden-local`, `frozen-short`, `frozen-long`,
    `frozen-host`;
    `xvfb-run -a node tests/web/netplay.js real-hidden`
    (`NETPLAY_REAL_SECS`, default 60). Failure proofs:
    `NETPLAY_SABOTAGE=nowake|noticker|nogate` (the header of the test says
    which checks each must fail); `NETPLAY_SABOTAGE=tickeronly` is a
    measurement (no wake; nothing should fail). The test builds the relay and `q2probe`
    when missing (via `tests/net/lib.sh`), starts the relay on
    `127.0.0.1:0` with `-dev-cert`, runs `q2ded` and the native client as
    nobody, and stops everything it started. It needs `build-web/release`,
    `release/q2ded`, `testdata/`; the native client (`release/quake2`,
    `xvfb-run`) is skipped, said so, when missing.
  - Files: new `src/backends/emscripten/web.c` (the hidden-tab driver, the
    draw gate, stats and the network status for the page; adapted from
    `DL:src/sdl/i_web.c`); `frame.c` (`Sys_WebBeginFrame`/`EndFrame` around
    `Qcommon_Frame`, `Sys_WebInit`); `net_vnet.c`/`.h` (`wake`, the page's
    relay, `NETV_Active`, the transport line); `network.c` (no OS sockets,
    no addresses besides rooms and loopback under Emscripten);
    `cl_screen.c` (no drawing in a hidden pass); `cl_network.c`,
    `cl_parse.c` (why a network game ended, for the page);
    `sv_main.c` (`SV_WebFrameNum`); `sv_init.c` (no id master lookup in
    the browser: it printed "Can't reach 192.246.40.37" at every map);
    `web/page.js`, `index.html`,
    `page.css`, `config.js` (relay rules, status line `#net`, test knobs);
    new `web/ticker.js` (the ticker worker);
    `tests/web/netplay.js` (adapted from `DL:tests/web/netplay.js`).
  - **The hidden-tab driver (deviation from D10: a worker ticker).**
    Measured in a really hidden tab (headed Chromium 1243 under Xvfb, the
    tab behind another tab): no animation frames, timers once a second,
    and after five minutes once a minute (intensive throttling); a
    dedicated worker's `setInterval(50)` stayed at 20 a second for 7
    minutes. The wake (a `MessageChannel` post from `vnet_config.wake`,
    coalesced) alone keeps a host going while any joiner is visible, but a
    room whose players are all hidden (or one with no datagrams for a
    while) only has the timers: 1 server frame a second (`noticker`
    proof: 1.0 frames/s). So a pass is run by any of: the wake, a
    worker ticking every 50 ms (only while hidden), a 250 ms timer chain
    (last resort). The worker is `web/ticker.js` (`Module.q2TickerUrl`;
    a site with `worker-src 'self'` allows it), else the same code from a
    `blob:` URL; a source that fails (refused by a content security
    policy, missing) is never tried again in that page, so a strict policy
    costs two refused tries (two console errors, two reports if the site
    collects them) per page, not one per pass (the first version retried
    on every pass: ~50 a second). Under `worker-src 'none'` the wake and
    the timer remain: a hidden host with a visible joiner still runs 10
    frames/s (`csp-none`); a room whose players are all hidden then runs
    ~2 frames/s, as `noticker` shows. What the wake adds over the ticker
    (`tickeronly`, hidden-host, 15 s): 29 passes/s instead of 93, the
    joiner's ping as `status` gives it 49 ms instead of 22 (the ping is
    noisy: 35 to 80 ms with both pages shown).
    A pass runs only while `document.hidden` and `NETV_Active()` (a room
    connecting or ready, or a host between two attempts); it is a full
    `Sys_WebFrame` with `SCR_UpdateScreen` returning at once
    (`Sys_WebDraw`). The elapsed clamp is C2's (a frame never accounts
    for more than `WEB_MAX_FRAME_USEC`); a Quake II server runs at most one
    100 ms frame per call anyway, so nothing bursts after a gap.
    `Module.q2Hidden` keeps the counters (wakes, passes by wake, ticker,
    timer, longest gap, draws left out, ticker tries and failures). Sound
    is off in hidden passes (`S_Activate(false)`: no listener update
    without a drawn view, the mixer buffer cleared) and on again when the
    page is shown, unless it was off before (`s_muteonfocusloss`).
    The page stops the driver when the game exits or crashes.
  - **The listen server's clock (a fix in shared code, native too).**
    `Qcommon_Frame` handed `SV_Frame` the whole `servertimedelta` and
    zeroed it; `SV_Frame` counts whole milliseconds, so every packet frame
    lost up to 1 ms: a listen server ran about 4% slow (9.6 frames/s at
    60 frames a second, below the 90% check under load). It now keeps the
    remainder, as the dedicated frame below it already did. The client's
    clock (`cl.time`, `CL_Frame`'s `timedelta`) lost its remainder the
    same way (a listen host's client ran ~4% behind its server); it keeps
    it too. A native `timedemo 1` of `q2demo1.dm2` still runs 633 frames.
  - **The page's relay (D15), and a hole closed.** `config.js` `relay`
    (ws:// or wss://, at most 255 characters) is the relay; `relay=`,
    `relay_wt=` and `relay_cert=` (64 hex digits) count only on a test
    page (`?test=1`) served from a loopback host name, and only when
    `config.js` names no relay; `impair=` (VNET_IMPAIR) only on a
    test page. The page passes them in the environment
    (`Q2_NET_RELAY`, `Q2_NET_RELAY_WT`, `Q2_NET_RELAY_CERTHASH`), which
    `NETV_Init` copies once. The game reads only those copies: `CVAR_NOSET`
    alone did not protect the cvars, as `set net_relay URL u`
    (`Cvar_FullSet`) gets past it; `net_relay*` are now read-only
    displays in the browser. Native relay settings are unchanged.
  - Browser `connect` to an IP or a host name says why it can't work (rooms
    only); `NET_OpenIP` opens no sockets (Emscripten would turn them into
    WebSockets to made-up addresses). Loopback single player is untouched.
  - The status line under the picture (`#net`, `role=status`) says
    "Creating a room on the relay...", "Hosting room X (transport):
    players join with ...", "Joining room X...", "In room X (transport).",
    "The host stopped answering N s ago." (more than 3 s of silence), and
    after a remote game "The network game ended: <why>" (the server's
    disconnect, a timeout, or the room's error; `Sys_WebNetNote` and
    `Sys_WebNetTimedOut` from `cl_parse.c`/`cl_network.c`). When the page
    itself was frozen (a pass 3 s or more after the last) and nothing new
    came after the thaw, the line says "This page was frozen for N s: the
    host may have dropped this player." and the end "this page was frozen
    for N s; the host has probably dropped this player" instead of
    blaming the host. `window.q2Net` holds the last status for
    tests and C6.
  - Minimal hooks for C6 (not a UI): `q2Test.command(text)` /
    `Module.q2Commands` (console commands run at the start of a frame),
    `Module.q2NetStatus`/`q2NetRoom` callbacks, `q2Test.stats`/`hidden`.
    Hosting and joining are still console commands.
  - **Acceptance 5 (deviation): "minimized" is not reachable here.**
    Playwright keeps its pages visible whatever the window does, so
    `real-hidden` drives a headed Chromium over the DevTools protocol
    itself; `Browser.setWindowBounds` `minimized` leaves `document.hidden`
    false under Xvfb (no window manager to iconify), which is logged; the
    host tab is hidden by opening another tab in front of it, which hides
    it for real (timers throttled as above). WebGL there needs
    `--use-angle=swiftshader --enable-unsafe-swiftshader`.
  - What headless shows and what it doesn't: the imitated hidden tab
    (as `DL`) checks the engine's side (passes, no drawing, the server's
    rate under a 1 s timer floor, with failure proofs); only
    `real-hidden` shows the browser's throttling. Firefox and Safari were
    not tried.
  - **For C6:** a page hidden before its first frame (opened in a
    background tab) does not start the game until shown: there are no
    passes without a network game, and none is running yet. A "Host"
    click followed at once by a switch to another tab must still create
    the room (start the room before the game's first frame, or run passes
    while a host or join request is pending); C6 must handle or test it.
  - The test waits for the host's own player to be in the game before
    anyone joins (`hostRoom`). A player connecting while the host's
    client is still loading can overflow the server's reliable buffer for
    the host (1384 bytes: the long first configstrings chunk plus the
    newcomer's configstring): the server drops the host's client, which
    reconnects by itself and misses what was said meanwhile. That made
    `native-joiners` fail about one run in three (the host never logged
    "native entered the game"); Quake II behaves the same natively, so the
    engine was left unchanged here (fixed later, in C6's notes: the
    reliable backlog).
  - Results (`NETPLAY_PLAY=30`):
    - `node tests/web/netplay.js`: 129 checks, 0 failed. `pair` and
      `pair-wt` (relay-ws / relay-wt): host server 10.0 frames/s, joiner
      10.0 snapshots/s, each in the other's `players`. `native-joiners`:
      q2probe's 1304-byte rcon packet reassembled, `cvarlist` back in 5
      fragmented packets, the native client in the game and in `players`.
      `native-host` and `impaired` (WebTransport, `lat=60,jit=20,loss=2` on
      q2ded): 10.0 snapshots/s. `hidden-host`: 10.0 frames/s, 2523 passes
      (1780 wake, 708 ticker, 35 timer), 0 drawn, longest gap 33 ms;
      `hidden-joiner` 10.0 snapshots/s, map change while hidden;
      `hidden-both` 10.0/10.0; `hidden-local` 0 frames, 0 hidden passes in
      12 s. `frozen-short` back in step 0.3 s after the thaw;
      `frozen-long` dropped by the host after 16 s, the page then says
      the host stopped answering and that the game ended; `frozen-host`
      "stopped answering" 3.6 s after the freeze, "ended" 15.2 s after.
    - Failure proofs: `nowake` hidden-host 1.0 frames/s and 1.0 passes/s
      (4 checks fail); `noticker` hidden-both 2.1 frames/s (4 fail);
      `nogate` hidden-local runs 120 server frames hidden (2 fail).
    - `real-hidden`, 60 s and 400 s: the tab's own 50 ms timer ran 1.0/s,
      then 0.2/s over 400 s (once a minute after five minutes); the hidden
      host's server 10.0 frames/s overall and in the last minute, the
      joiner 10.0 snapshots/s, 0 drawn, longest gap 47 ms (400 s: 29840
      passes, 21768 wake, 8007 ticker, 65 timer).
    - After the review fixes, `node tests/web/netplay.js` twice: 158
      checks, 0 failed, both runs (rates as above; `csp-self` ticker from
      `web/ticker.js`, 1 try, 0 violations; `csp-none` 2 tries, 2
      violations in 33 s hidden, host 10.0 frames/s; `frozen-long` "This
      page was frozen for 16 s: ..."). `native-joiners` 10 of 10 alone
      (failed 1 in 1 to 3 before `hostRoom`). Failure proofs as before
      (`nogate` now with a single-player page: 252 hidden passes, 120
      server frames in 12 s). `real-hidden` 60 s: 10.0 frames/s, ticker
      from the file, 0 drawn. `tests/net/test-relay.sh`'s `client` case
      leaves no `/tmp/xvfb-run.*` behind (TMPDIR in its own directory).
    - Also passed: `tests/net/test-relay.sh`, `test-relay-errors.sh`,
      `scripts/test-native-unit.sh`, `make -j4 WITH_SDL3=no`,
      `WITH_VNET=no`, CMake native (`-DYQ2_BUILD_CLIENT=OFF`) with ctest,
      `scripts/build-wasm.sh`, `tests/web/smoke.js`, `gameload.js`,
      `scripts/check-game-abi.sh`, `tests/web/missing-import.sh`; and
      `set net_relay ws://... u` in the browser left `net_status` at "none
      configured".

### C6. Host and join from the page and the game (lobby)

- **Goal:** anyone can host or join without typing commands: page buttons,
  invite links, the game's menus and the console; a room panel; every failure
  explained in plain words.
- **Consult:** `DL:doco/browser/05-host-and-join.md` (scope A–E, tests table,
  Outcome incl. play-test notes), `DL:web/lobby.js` (code parsing, invite
  link, room panel, `Module.dlCommands`, plain messages),
  `DL:web/index.html` (`#online`, `#room`), `DL:doco/browser/playing-online.md`,
  `DL:tests/web/lobby.js`.
- **Files:** `web/lobby.js`, `web/index.html`, `web/page.js`;
  `src/backends/emscripten/web.c` (room status: code, players and names,
  max; commands from the page between frames, `Module.q2Commands`);
  `src/client/menu/menu.c` (browser: Join Server = room code field; Start
  Network Server hosts a room and shows the code; no LAN search);
  `src/client/cl_network.c`/`net_vnet.c` (bare code accepted in the browser;
  plain failure texts); `doc/browser-port/playing-online.md`.
- **Scope:** `?host` and `?join=CODE` (validated against vnet's room-code
  alphabet; a link never chooses the relay); start-screen "Host an online
  game" (choices: game directory among those with data, deathmatch/coop,
  map from the data, max players ≤ room cap) and "Join with a code" (pasted
  invite link works); room panel (code, copy invite link, players n/max with
  names, Leave game → back to the start screen, a second game in the same
  page works); Q2 menus and `connect` as above; failures: no relay, bad code,
  no such room, room full, relay unreachable/lost, host left, kicked, server
  full, protocol/version mismatch, missing game data for the host's game
  directory (no pak transfer, D14).
- **Acceptance:** Playwright scenarios as in `DL`'s 05 table, adapted:
  `page-host-link` (second page uses the link read from the panel),
  `buttons` (keyboard only), `host-options` (deathmatch, map, max players
  reach the server's cvars), `menu-host` (Start Network Server driven by
  keys; a native `q2probe` joins), `menu-join` (room code typed in the Join
  Server menu), `console-connect`, `panel` (count and names follow a join
  and a leave; Leave game; second game), `failures` (each case's message on
  the page and in the game), `no-relay` (no buttons; `?host`/`?join` start
  nothing; a relay URL in the link is ignored).
- **Depends on:** C5. **Risk:** medium-high. **Tier:** advanced — many
  page/engine interactions and failure paths across processes.

- **Implementation notes (C6, as built; review fixes included):**
  - Commands: `node tests/web/lobby.js [scenario ...]` (`--list`; all
    fifteen by default: the nine of the acceptance, `hidden-host-click`,
    `hidden-join-click`, `rejoin`, `no-map`, `hidden-stop` and
    `relay-rule-host`). Pages get the relay from a `config.js` the test
    server serves in place of the build's, as a deployed page does; their
    knobs are only `test=1&persist=0&audio=dummy&nolock=1` (and `files=`
    in `host-options`). `tests/net/test-relay.sh` has two new cases,
    `downloads` and `rejoin`. `tests/net/q2probe.c` learnt `--fake-host
    TEXT` (a room whose "server" refuses every connect with TEXT),
    `--download FILE`, `--qport N` and `--rejoin`. `tests/web/netplay.js`
    exports its helpers (`require.main` guard). `scripts/build-wasm.sh`
    copies `web/lobby.js` with the rest of `web/`. `q2Stats` has
    `keyDest` and `menuDepth`, which the tests wait on instead of fixed
    sleeps; `q2Test.netPending` reads and sets `Module.q2NetPending`.
  - The page: `web/lobby.js` (`Q2Lobby`, loaded before `page.js`) owns
    the start screen's online part (`#online`: name, `#hostbox` game /
    mode / map / players, `#joinbox` code field), the room panel
    (`#room`), and the plain line (`#netsay`). The game data is read once
    it is in place (`dataReady`): a game directory is offered when it has a
    `.pak` or `.pk3` (as `web.c`'s `web_has_paks` counts them); an
    official addon (ctf, xatrix, rogue) only with its game module
    (`DIR/game.wasm`, none before C8). Maps come from the paks'
    directories and the `.pk3`s' zip directories. C7's uploads must go to
    the same data directory, or both must learn where they are. The first
    game starts with command-line `+set`s (`Q2Lobby.args()`); a later one
    (after Leave game, a failure) with `Module.q2Commands`
    (`killserver`/`disconnect`, the `set`s, `map` or `connect`). Player
    names are `[A-Za-z0-9_.]{1,15}`: `Cbuf_AddLateCommands` splits the
    command line at every `+` and `-`. A start screen left open closes
    when the game enters a room by its console or menu.
  - Codes and links: `?join=CODE`, the code field, the game's `connect`
    and the Join Network Server menu's field accept exactly six symbols
    of vnet's alphabet (case ignored; `NET_BareRoomCode`, also in builds
    without vnet; the menu also takes `CODE/10.0.0.1:PORT` and passes
    nothing else to the command buffer); the field takes a pasted invite
    link too (its `?join=`). A link never names the relay: the relay
    stays D15's (`config.js`, or `relay=` on a loopback `?test=1` page
    whose `config.js` names none; `relay-rule-host` checks a host name
    mapped to 127.0.0.1 with Chromium's `--host-resolver-rules`: no test
    hooks, no relay, no WebSocket). `?host`/`?join` on a page with no
    relay, or a bad code, start nothing and offer the plain page
    (`#plainlink`).
  - **Coordinator requirement 1 (Host, then another tab at once).** The
    page sets `Module.q2NetPending` (a time) when a network game is asked
    for; `web.c` runs hidden passes while it is under 30 s old, as for an
    active room (`NETV_Active()` then takes over and clears it), and while
    the client connects to or plays with another machine (so a hidden
    join to a room that fails still sees the failure). A page already
    hidden when the game installs its driver starts the timer and posts a
    wake at once. `hidden-host-click` and `hidden-join-click` hide the
    page from the click on (before the first frame): the room is made,
    the player gets in with hidden passes only (no animation frame), and
    a joiner plays with the hidden host. `hidden-stop`: the passes stop
    when a hidden join to a room that does not exist fails, and when a
    request is 30 s old.
  - **Coordinator requirement 2 (a joiner while the host's own client is
    loading).** Fixed in the engine (the reliable backlog, under "Engine
    changes" below); the page's mitigation stays, as the better flow: in the browser
    the room code is said (the console's "Room code: X" and "Your room
    code is ..." lines, its centre print, `Module.q2NetRoom`, the panel,
    the invite link, the Start Network Server menu's "room code") only
    once the host's own player is in the game; `net_vnet.c` no longer
    prints it when the room is made (natively it still does). The status
    has `announced` (the room said); the panel stays through a map change
    while the room is ready. Before, the line says "its code shows once
    your game has loaded". `page-host-link` watches the page with a
    MutationObserver from the click on: nothing shows the code before.
    A test that takes the code from the status early (`loading-join`)
    shows the engine fix: the host's own player is no longer dropped.
  - Plain words: `web.c` gives each ending a fixed reason word
    (`endedReason`: kicked, host-ended, dropped, version, full, refused,
    no-data, no-map, map-differs, timeout, frozen, no-room, room-full,
    relay-limit, relay-unreachable, relay-lost, relay-other, disconnected,
    given-up; a failed room has its own `reason`) and what it is about
    (`endedWhat`: a game's name, a map, shown and never matched).
    `lobby.js` `plain()` maps the word to one sentence
    (doc/browser-port/playing-online.md lists them). Nothing the host or a
    player writes chooses the words: a disconnect's reason counts only as
    the server's own whole line (the kick's, `SV_Shutdown`'s), printed at
    `PRINT_HIGH` in the same message as the `svc_disconnect` (chat is
    `PRINT_CHAT`); a refusal only as `SVC_DirectConnect`'s fixed answers.
    The start screen comes back with the sentence; the game's own line
    stays on its console. The players list in the status is capped (32
    names of 16 characters, `playerCount` counts all), and a status that
    would not fit its 8 KB is never sent cut (`{"overflow":true}`).
  - **Engine change, every server (native and browser): a reliable
    backlog per client.** Stock Quake II drops a client ("X overflowed")
    as soon as reliable data for it does not fit its `netchan.message`
    (1384 bytes, emptied only when the client has acknowledged the
    previous reliable packet). A client still loading met it: the
    configstrings and baselines it asks for come in chunks that fill
    that buffer nearly to the top (with the default
    `sv_optimize_mp_loadtime` 7, up to ~1370 bytes), and every player
    joining or changing its userinfo meanwhile sends a configstring to
    all clients, loading ones included (`SV_Multicast` with
    `MULTICAST_ALL_R`). On a listen server that dropped the host's own
    player, which reconnected by itself (C5's `native-joiners` flake).
    The fix (src/server/sv_send.c, as R1Q2 and Q2PRO do it, smaller):
    - All reliable data for a client goes through
      `SV_ClientReliableWrite(cl, sizebuf)`, one or more whole messages
      at a time: `SV_Multicast` and `PF_Unicast` (`gi.unicast`) with
      reliable set, `SV_ClientPrintf`, `SV_BroadcastPrintf`, the
      `RD_CLIENT` redirect, and `sv_user.c`'s replies (serverdata,
      configstrings, baselines, downloads), which are now put together
      in a reply buffer of `netchan.message`'s size and sent whole.
    - If nothing is queued and it fits, it goes into `netchan.message`
      as before; otherwise it is appended to the client's backlog
      (records of a 2-byte length and the data, `Z_Realloc`ed on demand
      from 4 KB up to `SV_BACKLOG_MAX`, 64 KB; no memory for a client
      that never needs it). Once anything is queued, every later
      reliable message for that client goes behind it: the client sees
      everything in order.
    - `SV_SendClientMessages` and `SV_SendPrepClientMessages` move whole
      records from the backlog into `netchan.message` before each
      transmit, as far as they fit; an empty backlog is freed. A client
      in the game gets at most about half a packet (`MAX_MSGLEN / 2`) of
      it at a time, or one bigger message alone, so that its frame still
      fits beside it ("dumped unreliable" otherwise); a loading client
      gets a full packet's worth.
    - With `developer 1` the server says when a client's backlog starts
      ("Reliable backlog for NAME: N bytes wait to be sent, M more
      queued"); the tests look for it.
    - Only a backlog past 64 KB (or one message bigger than a packet,
      which stock Quake II also could not send) drops the client, by the
      old path (`netchan.message.overflowed`). Memory: at worst 64 KB per
      client at once (`maxclients` × 64 KB, 16 MB for 256), and only
      while a client is behind; nothing for one that never is.
    - Leaving: `SV_DropClient` puts the `svc_disconnect` behind what is
      queued (a kick's "You were kicked from the game" included); the
      zombie is still sent what fits until its slot is freed (zombie
      time over, timeouts), when the backlog is freed. A client already
      overflowed is cleared first, so the disconnect gets in and no
      nameless " overflowed" follows; if the backlog is full, only the
      disconnect goes. Nothing more is queued for a client that has
      left. The backlog is also freed when a slot is reused or taken
      over in `SVC_DirectConnect` (the relay zombie reuse included), on
      a map change (`SV_Map`: what was queued belongs to the old level;
      "changing" and "reconnect" follow), and at `SV_Shutdown`.
    - Nothing changes on the wire (protocol 34): any client, stock
      ones included, gets the same messages, in more packets.
    - The loading replies (`sv_user.c`) are put together in a buffer of
      a packet's size (`SV_REPLY_SIZE`). A configstrings or baselines
      chunk counts what already waits in `netchan.message` as filled, as
      stock does, when nothing is queued and it is at most a quarter
      packet (the chunk then goes in the same packet); more waiting is
      not counted, and the whole chunk follows in the next reliable
      packet (one round trip later) instead of coming out too small.
      Stock skipped a configstring outright when the waiting bytes left
      no room for it: about 1300 bytes with the default
      `sv_optimize_mp_loadtime` 7 (`OPTIMIZE_MSGUTIL`: a chunk may fill
      the packet to `MAX_MSGLEN - 64`), 700 (`MAX_MSGLEN / 2`) without
      it; and a download chunk (1028 bytes) overflowed with more than
      about 356 waiting.
    - Chunks were not made smaller (the other fix considered: leave
      headroom in `SV_Configstrings_f`): that only narrows the window
      (several joins, long names), the backlog closes it.
    - Tests: `tests/net/test-relay.sh loading` (plain UDP, the server's
      own behaviour, `developer 1`; q2probe got `--load` and `--stall`,
      a client that loads the level over a minimal netchan and can hold
      its answers as a slow link does, and `--name`/`--skin`/
      `--renames`): A gets the first reply and stalls; B joins, and A
      sees a reliable packet arrive (B's configstring) without reading
      it; A asks for the configstrings without acknowledging that
      packet, and the server logs the request (the long chunk now waits
      behind it); C, D and E join with long names and skins; the server
      must log A's backlog and A must enter the game. Each step waits
      for its signal, no fixed sleeps. `tests/web/lobby.js
      loading-join`: a page hosts with the test hook `q2Test.holdLoad`
      on (test pages only: the game's requests for configstrings wait,
      `Sys_WebHoldRequest` in web.c, called from
      `CL_ForwardToServer_f`); the moment its status says the room is
      ready (its own player still loading, nothing announced), four
      q2probe joiners connect with the code from the status, one
      changing its skin 300 times; once all four are connected (the
      host's first request still held) the hold ends. With
      `developer 1` the host must log its own backlog, and its player
      must connect and enter once and stay in.
  - **Engine changes, relay rooms only (native and browser).**
    - **Nothing from a pak goes to a relay player:** `SV_BeginDownload_f`
      refuses any file that came from a pak (`file_from_pak`, set by
      `FS_FOpenFile`) when the client's address is a relay room's
      (`NA_VNET`), and always in the browser. A native retail host so no
      longer sends a demo page its models, sounds or maps. Loose files
      are sent as before, and plain UDP clients get what they always got
      (`test-relay.sh downloads`: pak file refused to a relay player, a
      loose file sent, the pak file still sent over plain UDP).
    - **A relay player connecting again takes its old place:** in
      `SVC_DirectConnect`, a connect from a relay room address whose
      address and qport match a zombie slot (a player who left less than
      `zombietime`, 2 s, ago) reuses that slot ("...:reconnect (its old
      place)"); one matching a slot still in use takes it over (the
      game's `ClientDisconnect` first) instead of "reconnect rejected: too
      soon". Before, a page that left and joined the same room within 2 s
      never got in: `SV_ReadPackets` gave its packets to the zombie, and
      the zombie's packets derailed the client's new netchan. Plain UDP is
      unchanged. `test-relay.sh rejoin` (probe: connect, disconnect,
      connect again at once from the same address and qport) and
      `lobby.js rejoin` (console and page 0.3 s after Leave, in a full game
      for 2) check it.
  - Deviations:
    - **A fix in the game code (native too):** `SelectSpawnPoint`'s co-op
      fallback restarted `G_Find` from NULL on each pass, so it never
      ended when the first `info_player_coop` was more than 550 units from
      the start (the demo's `demo2`): the server hung when a second player
      joined a co-op game. `coopspot` now lives outside the loop; player 1
      gets the first coop spot in range (as before), 2 the second, 3 the
      third. Checked once by hand: q2ded co-op on demo1, demo2 and demo3
      with three native clients: all three in, no telefrag. **The addon
      clones (ctf, xatrix, rogue) have the same endless loop: C8 must fix
      it there too.**
    - In the browser a connect refused by the host ends the attempt and
      leaves the room ("Server is full." only at its second answer, 3 s
      later: a player who just left keeps a place for 2 s); natively the
      client goes on resending, as before.
    - A joiner whose data lacks the host's map (the map is in the host's
      pak, or the host sends no maps) is stopped before `CM_LoadMap` with
      the map's name (`Sys_WebMapMissing`, `no-map`); a map of another
      version says `map-differs`. A game directory the joiner has no data
      for (ctf, xatrix, rogue) ends the connect at `svc_serverdata`.
    - Max players on the page: 2 to 8 in deathmatch (the relay's default
      room size; the server warns when maxclients is above the room's
      `-max-members`), 2 to 4 in co-op.
    - The host's tab closing: the joiner's line says "The host stopped
      answering N s ago" after 3 s; the game itself ends after
      `cl_timeout` (120 s), unchanged.
  - Failure proofs (throwaway edits, restored after; the sources rebuilt):
    - the server without the reliable backlog (60a28e1's `src/server`,
      the test hook kept): `test-relay.sh loading` fails 4 checks (A gets
      `svc_disconnect`, the server logs "LoaderA overflowed", no backlog);
      `lobby.js loading-join` fails 2 or 3 checks in 3 of 3 runs (no
      backlog, the host's player connected twice: dropped while loading;
      once a joiner overflowed too). Before the hook the browser test
      could miss the window (the host loaded before the joiners were in:
      2 of 4 runs in review);
    - the panel shown when the room is ready, not once it is announced:
      `page-host-link` fails "nothing on the page gave the code out before
      the host's own player was in the game";
    - `web.c` announcing on a ready room without `host_in`:
      `page-host-link` fails "the game announces the code after ...";
    - `parseCode` without the alphabet check: `buttons` fails 3 checks;
    - no `Module.q2NetPending`: `hidden-host-click` and
      `hidden-join-click` fail 10 checks (0 hidden passes, no room);
    - `SV_BeginDownload_f` without the pak refusal: `failures` fails "a
      file from a pak is never sent", `test-relay.sh downloads` 3 checks;
    - `SVC_DirectConnect` without the zombie reuse: `test-relay.sh
      rejoin` fails "the server gave the player its old place" (the
      second download answered only after 2 s);
    - the Join Network Server menu without its room field: `menu-join`
      fails "the host's panel lists Jack";
    - before the reviews' fixes, `hidden-stop` showed a hidden join to a
      missing room stuck in "connecting" (passes stopped with the room).
  - Results:
    - With the reliable backlog (after its review): `node
      tests/web/lobby.js`, three runs: 177 checks, 0 failed, each;
      `loading-join` alone 6 more runs, all pass (the hook held the
      host's first request until the four joiners were in; the host
      logged its backlog; Alice connected and entered once). Two of an
      earlier three runs failed `hidden-host-click`'s "hidden passes
      only": the test read the pass and frame counts in two calls, and a
      hidden pass could come between; it reads them at once now (5 runs
      of both hidden-click scenarios pass). `node tests/web/netplay.js`:
      158, 0 failed; `tests/net/test-relay.sh` (73 checks, with
      `loading`) and `test-relay-errors.sh` (22): pass;
      `scripts/test-native-unit.sh`, `smoke.js` (29), `gameload.js`,
      `missing-import.sh` (5), `scripts/check-game-abi.sh` (33 imports),
      `make -j4 WITH_SDL3=no` with and without `WITH_VNET` (no
      warnings), CMake 3.31 native with ctest (5 of 5),
      `scripts/build-wasm.sh`: all pass.
    - `node tests/web/lobby.js`, three runs after the review fixes: 165
      checks, 0 failed, each (about 4 min). `rejoin`: back in the game
      0.9 to 1.4 s after a connect 0.3 s after Leave, never "full";
      `failures`: "the game is full" after one more try (2.1 s), Ben gets
      in at once after the kick; `hidden-stop`: 0 passes in 4 s after
      the failed hidden join and after an expired request;
      `page-host-link`: no change of the page gave the code early (~400
      changes observed); a map change (`gamemap`) left the host's panel
      up. Before the review fixes: 131 checks in three runs.
    - `node tests/web/netplay.js`: 158 checks, 0 failed.
      `tests/net/test-relay.sh` (with `downloads` and `rejoin`),
      `test-relay-errors.sh`, `scripts/test-native-unit.sh`,
      `tests/web/smoke.js` (29), `gameload.js`, `missing-import.sh` (5),
      `scripts/check-game-abi.sh` (33 imports), `make -j4 WITH_SDL3=no`
      and `WITH_VNET=no` (no warnings), CMake native
      (`-DYQ2_BUILD_CLIENT=OFF`, CMake 3.31 from `build-deps/cmake-venv`)
      with ctest (5 of 5), `scripts/build-wasm.sh`: all pass.

### C7. Game data, upload, persistence, and the Quake II–themed page design

- **Goal:** the page downloads the demo by default, accepts the player's
  retail data, remembers everything across visits, and looks distinctive
  (D13, D14).
- **Consult:** `DL:web/data.js` (download with progress, size/SHA-256 checks,
  IndexedDB cache, `askPersistent`, error kinds), `DL:web/iwads.js` and
  `DL:tests/web/iwad-table.js`, `DL:web/pwads.js` (zip reading, file store,
  list UI), `DL:web/page.js` (sync queue, Escape under pointer lock,
  `browserKey`, `toggleFullscreen`, `primeAudio`),
  `DL:doco/browser/03-data-download.md`, `DL:doco/browser/data-hosting.md`,
  `DL:tests/web/data.js`, `DL:tests/web/data-server.js`,
  `DL:tests/web/persist.js`, `DL:tests/web/fullscreen.js`.
- **Files:** `web/data.js`, `web/gamedata.js`, `web/page.js`,
  `web/index.html`, `web/page.css` (the new design), `web/config.js`
  (`data` = demo archive by default, with size and SHA-256);
  `src/backends/emscripten/web.c` (`Sys_SyncPersistent()` after
  config/save writes); tests.
- **Scope:** D14 in full (demo archive extraction, retail upload by folder,
  files or zip, identification table, IndexedDB cache with "forget my data",
  clear errors: no `pak0.pak`, wrong file, quota); IDBFS persistence of
  config and saves; pointer lock, Escape, browser-key suppression, audio
  unlock, fullscreen; the D13 visual design over landing, upload, lobby and
  room panel (structure from `DL`, look new).
- **Acceptance:**
  1. `tests/web/data.js`: default download with progress, SHA-256 checked,
     extracted files byte-identical to `scripts/fetch-test-data.sh`'s;
     reload makes no request (cache); truncated/wrong file refused with
     plain text; quota failure shown; "forget" clears the cache.
  2. Upload: a folder with retail-shaped files (generated stand-ins with the
     right names; real retail hashes only checked by the table test) is
     identified and stored; a demo `pak0.pak` picked by file input works;
     after reload no re-upload. `tests/web/gamedata-table.js` checks
     `gamedata.js` against `scripts/fetch-test-data.sh` and
     `doc/020_installation.md`.
  3. `tests/web/persist.js`: archived cvar and a save game survive a reload.
  4. Keys: Tab/F1/Backspace/`'` do not leave the canvas or trigger browser
     actions; Escape under pointer lock reaches the menu.
  5. Design: screenshots of the landing, upload and lobby states at desktop
     and phone widths attached to the chunk notes; no id artwork or logos in
     the repo; keyboard-only navigation works; `prefers-reduced-motion`
     honoured.
- **Depends on:** C2 (C6 for the lobby styling). **Risk:** medium.
  **Tier:** standard — mostly page work against a clear reference; the
  design part should use the frontend-design guidance.

- **Implementation notes (C7, as built; review fixes included):**
  - **Engine (id paks only).** `src/common/sha256.c` and `md5.c` (new,
    public domain, SPDX CC0-1.0, written from FIPS 180-4 and RFC 1321);
    `FS_LastFileFromIdPak` in `filesystem.c` with the tables `fs_id_hashes`
    (demo pak0, 3.20 pak1, pak2, ctf pak0, with sizes), `fs_id_md5` (the MD5
    sums of doc/020_installation.md and the demo's: retail pak0, xatrix,
    rogue and the rest) and `fs_id_names` (baseq2 pak0-2, ctf/pak0,
    xatrix/pak0, rogue/pak0), marked EXTEND for C8. A pack is hashed lazily at
    the first relay download request and the verdict is cached per pack: the
    SHA-256 only for a pack of a size in `fs_id_hashes`, the MD5 for a pack of
    1 MB or more (the retail sizes are not documented). A pack that cannot be
    read is treated as id's (not cached as "not id"). `SV_BeginDownload_f`
    uses it; it also refuses `video/` and `music/` to relay players, and in
    the browser (where every loose file in the data directory was put there
    by the page from the player's id data) every loose file.
    `FS_FOpenFile` resets `file_from_pak` and `file_pack` before anything can
    return. `Sys_SyncPersistent()` is called after the config write, the
    savegame copy and the autosave.
  - **Known cost.** The hash is read in the frame that asks, once per pak:
    about a second for a retail pak0 in a page. Handing the page's stored
    SHA-256 to the engine would avoid it but needs a second channel and a
    trust rule for it; not done. Recorded so C8 can decide.
  - **Page.** `web/gamedata.js` (table), `web/data.js` (`Q2Data`: SHA-256,
    MD5, CRC-32, zip reading incl. self-extracting archives and a size cap
    on every inflated entry (cut off past its directory size) and on the sum
    of an upload (2 GB), IndexedDB store with memory fallback, demo, upload,
    3.20), `web/dataui.js` (panel), new `needdata` page state,
    `web/index.html` and `web/page.css` rewritten. config.js entries
    (`data.demo`, `point320`) without both size and SHA-256 are refused in
    words (fail closed; the demo is not even downloaded). Look: iron
    plates, rust, amber, hazard-stripe masthead, scanlines on chrome only,
    drawn in CSS/SVG, phone breakpoint at 640 px, reduced-motion block,
    amber focus outlines. `scripts/fetch-demo-for-deploy.sh` puts the demo
    archive and license.txt in a build.
  - **Where an upload's paks go.** A pak under a game directory
    (baseq2, ctf, xatrix, rogue) stays there. When the pick has a game
    directory, a pak in another folder is a mod's and keeps its folder
    (`action/pak0.pak`). A pak with no folder (or in a folder of any name when
    the pick has no game directory) is "bare": identified by its SHA-256, or
    its MD5 (xatrix, rogue, retail pak0), or its content (CTF map, a
    Reckoning or Ground Zero map, `pics/colormap.pcx` for the base game). A
    bare `pak0.pak` that is none of those is not kept; one that holds the
    base game's content never replaces a pak0.pak the player stored earlier
    (it may replace the demo's), and the demo's installer never replaces the
    player's. A bare pak1/pak2 goes to baseq2 as before. Names follow
    `[a-z0-9_.+ -]` for paks as for other files; game-directory lookups use
    own properties only.
  - **Deviations.** Retail baseq2 pak0, xatrix and rogue have no documented
    SHA-256: they are known by MD5 and by name. The content markers for
    xatrix (`xswamp.bsp`, `xintell.bsp`) and rogue (`rmine1.bsp`,
    `rhangar1.bsp`) are from memory of those games' map lists, not from a
    file here; the MD5 is the primary test. `tests/web/lib.js` mounts a
    plain-files config (in a temp directory it removes) so older tests stay
    fast. A canvas border shrinks SDL's drawable (found: 5x5), so the frame is
    a box-shadow. With pak0 missing the other files are still kept. Retail
    `video/` files are stored too (memory heavy). The synthesized Escape
    (lost pointer lock) goes to the canvas. `window.q2SyncRequests` counts
    engine sync requests; `window.q2Data.seq` counts finished panel
    operations (tests wait on it); a drop while one runs says so in words.
    The page's key handling leaves typing in a page field alone while the game
    runs. The no-data texts say id's paks are not sent.
  - **Failure proofs (broken, saw red, restored).** Engine SHA table value
    corrupted: 3 `downloads` checks fail; id-name entry renamed: 5 fail;
    the demo's MD5 entry corrupted: the reason check fails; the relay test for
    video/music removed from `SV_BeginDownload_f`: 4 fail. `data.js` mods
    rules put back to the old (every bare pak to baseq2): 7 of 14 mods
    checks fail; SHA-256 comparison disabled: bad-demo and point320 wrong-hash
    fail; the fail-closed config check removed: 4 data and 2 point320
    checks fail. `PERSIST_SABOTAGE=nosync`: 4 fail. `KEYS_SABOTAGE=nokeys`: 6
    fail; `noescape`: 2 fail.
  - **Results.** See the C7 run list in the final report; every suite passes.
    The 3.20 suite takes about 30 s (the 19 MB stand-ins are built in the
    page, not sent as JSON). Screenshots (not in the repo), deviceScaleFactor
    2, desktop 1280x900 and phone 390x844: landing, upload-open,
    upload-empty, upload-wrong, upload-kept, lobby and room. Fonts fall back
    to the system sans in the build container.

### C8. Addon game modules: ctf, The Reckoning (xatrix), Ground Zero (rogue)

- **Goal:** the three official addons are built as `game.wasm` (browser) and
  `game.so` (native), selectable and hostable when their data is present.
- **Consult:** the addons' own `Makefile`s and READMEs;
  `DL:web/pwads.js` and `DL:doco/browser/07-pwads.md` (per-game file lists,
  limits; not their host-to-joiner transfer, D14).
- **Files:** `scripts/fetch-addons.sh` (pinned commits, git only),
  `CMakeLists.txt` (one side-module target per addon from
  `$DEPS_DIR/addons/<name>/src`, output `release/<name>/game.wasm`, ABI
  check), `scripts/build-wasm.sh`, `scripts/build-native.sh --addons`,
  `web/gamedata.js` (which data each game needs), `web/page.js`/`lobby.js`
  (game choice), `tests/web/gameload.js` (all four modules).
- **Acceptance:**
  1. `scripts/fetch-addons.sh` is idempotent and checks out exactly the
     pinned commits.
  2. `scripts/build-wasm.sh` produces `release/{baseq2,ctf,xatrix,rogue}/game.wasm`;
     `check-game-abi.sh` passes on each; `tests/web/gameload.js` loads each
     in node and Chromium and runs `GetGameAPI` + `Init`.
  3. `scripts/build-native.sh --addons` produces each addon's `game.so`.
  4. The page offers an addon only when its data is present; with stand-in
     data the right `+set game <name>` reaches the engine and its
     `game.wasm` is the one loaded (log line). Hosting an addon room sets the
     joiner's game directory; a joiner without the data gets the D14 message.
  5. Play-test steps for retail owners written into the chunk notes
     (automated play needs retail data, which is not available here).
- **Depends on:** C7 (C2 for the build part). **Risk:** low-medium.
  **Tier:** standard — build plumbing proven by the spike, plus page wiring.

- **Implementation notes (C8, as built):**
  - **Pinned addons** (git only, lightweight release tags; the commit is
    what is checked out and verified, the tag is for people):

    | addon | repository | tag | commit |
    |---|---|---|---|
    | ctf | yquake2/ctf | `CTF_1_13` | `a0d8b16730769464ec121de628304db0073886c0` |
    | xatrix | yquake2/xatrix | `XATRIX_2_17` | `d368a5ebd8faf154e2403436ecf3a87c28f7ace3` |
    | rogue | yquake2/rogue | `ROGUE_2_16` | `9ebe99cc16219f7652f98c153c66d0f94d8b1483` |

    All three are GPL-2.0 (each repository's `LICENSE` is "GNU General Public
    License, version 2"; the sources carry the usual "version 2 of the License,
    or (at your option) any later version"), the same as the engine. They are
    fetched into `$DEPS_DIR/addons/<name>` (`build-deps/`, git-ignored) and
    never committed. The spike (section 5) had used the then-current `master`
    heads; the tags are the pinned versions now.
  - **`scripts/fetch-addons.sh [name...]`.** `git init` + `fetch --depth 1
    origin <commit>` (the tag if the server will not serve a bare commit), then
    `checkout --detach`, `reset --hard`, then `git apply` of
    `patches/addons/<name>-*.patch`. A stamp in the checkout's `.git`
    (commit, hash of the patches, hash of the resulting diff) makes a second
    run do nothing at all (no network, nothing touched, so builds are not
    redone). Review fix: the stamp covers the whole state of the tree (`git
    status --porcelain --untracked-files=all`, `git diff HEAD`, the hashes of
    untracked files), so an untracked file or a staged edit counts too; another
    commit, any edit or a changed patch is reset to the pin (`reset --hard`,
    `clean -fd`, ignored build output kept) and patched again. The remote is
    only changed when its URL differs. `tests/addons/fetch.sh` checks it on a copy: untracked file, staged edit,
    unstaged edit, ignored output kept, second run touches nothing (the old
    stamp failed the three repairs).
    `ADDONS_GIT_URL` names a mirror. The fetched trees are never edited by hand.
  - **Patches** (`patches/addons/`, each with a header comment):
    `xatrix-coop-spawn.patch`, `rogue-coop-spawn.patch` (see co-op below) and
    `xatrix-no-getgameapi-entry.patch`, `rogue-no-getgameapi-entry.patch` (ABI
    finding below). No addon uses `setjmp`/`longjmp`, and none imports anything
    outside `scripts/game-abi.txt` (31, 37 and 40 imported functions for ctf,
    xatrix, rogue; baseq2 has 33).
  - **Browser build.** `CMakeLists.txt`: with `YQ2_ADDONS_DIR` set (the
    `scripts/build-wasm.sh` default: `$DEPS_DIR/addons`, after running
    `fetch-addons.sh`, with a hint to use `NO_ADDONS=1` when that fails;
    `NO_ADDONS=1` skips both and passes `-DYQ2_ADDONS_DIR=` so a cached
    value is cleared, and the configure step deletes `release/<addon>/` of
    every addon not built, so no stale `game.wasm` is deployed; the targets
    follow the baseq2 target's multi-config output directories) each addon whose sources are
    there becomes a `game_<name>` MODULE target compiled from
    `file(GLOB_RECURSE src/*.c)` (checked: exactly the files of each addon's
    own Makefile, 26, 52 and 62) with the flags of baseq2 (the global flags:
    `-fvisibility=hidden`, `-fwasm-exceptions`, `-sSIDE_MODULE=1`), output
    `release/<name>/game.wasm`, and a `check-game-abi-<name>` target (part of
    `all`) running `scripts/check-game-abi.sh`. Outside Emscripten the same
    targets build native `game.so` files (optional: the native build of
    record is the addons' own Makefiles below). The addons compile with a few
    `-Wunused-but-set` warnings of their own (upstream code, not ours).
  - **One ABI finding (fixed with patches).** `xatrix` and `rogue` list
    `GetGameAPI` in their generated savegame function tables, so their modules
    imported `GOT.func.GetGameAPI`, the address of a function they export
    themselves; `check-game-abi.sh` and the engine's pre-load check in
    `Sys_GetGameAPI` (`web_missing_imports`, found when the page first started
    rogue) refused it. Review fix: instead of allowing a module to import its
    own functions (an allowance first used, then removed), the patches
    `patches/addons/{xatrix,rogue}-no-getgameapi-entry.patch` delete that entry
    from `savegame/tables/gamefunc_list.h` and `gamefunc_decs.h` (baseq2
    upstream has none; the entry is never an entity callback and saves go by
    name). No module may import a `GOT.func` of its own now; the check
    passes on all four modules (31, 37, 40 and 33 imported functions). The
    engine's lookups in `web_missing_imports` also use own properties only
    (`constructor` and `toString` are not exports).
  - **Native.** `scripts/build-native.sh --addons` (and `--addons-only`)
    fetches, runs each addon's own `make -C $DEPS_DIR/addons/<name>` and copies
    `game.so` to `release/<name>/game.so`; no warnings from the engine's flags,
    none from the addons' own. A native `q2ded` plays them (below).
  - **Co-op spawn.** The pinned tags of xatrix and rogue already keep
    `coopspot` outside the loop (upstream fixed the endless loop after the
    spike's snapshot), so the hang C6 found in baseq2 is not in them; ctf has
    no such code (deathmatch only). What the tags still have is the
    index compared with the counter as in the original code: player 1 got the
    second spot in range, player 2 the third, player 3 none (it stayed on the
    start spot, on player 0). The patches make it `index - 1 == counter`, as
    in baseq2 after C6. Verified: `tests/addons/coopspawn.sh` cuts
    `SelectSpawnPoint` out of the fetched `client.c`, builds it with the
    addon's own headers and a made-up map (start spot, one coop spot 1000
    units away like demo2's, three in range) and checks players 0 to 3 and the
    ending of the loop when nothing is in range; with
    `COOPSPAWN_PRISTINE=1` (the unpatched file) it fails for players 1 to 3
    (3 checks, both addons). Also run, natively: `q2ded` with the patched
    `xatrix` and `rogue` `game.so`, `+set coop 1 +map demo2`, three
    `q2probe --connect --load` clients (build/net/q2probe, plain UDP): all
    three in the game, no hang. In the browser: `lobby.js addon-coop` hosts
    The Reckoning in co-op on demo2 and a second page joins and spawns.
    **Not verified:** the addons' own maps (retail data), so coop spots that
    really are within 550 units of a start spot in an addon's maps, and
    xship's 2500 limit, only through the unit test's made-up map.
  - **Page.** `web/page.js` fetches `<addon>/game.wasm` next to the page
    (a 404, an error or something that is not WebAssembly just means "not
    offered": a build without addons works as before) into
    `/q2/<name>/game.wasm`, only for an addon directory that has a pak,
    after the data is installed and again when data is added (a demo-only
    page requests none of the 1.5 MB; `data.js` and `lobby.js` check it).
    The lobby's console lines for hosting from a running game use the plain
    `game "<dir>"` command, not `set game`: the client's disconnect inside
    `map` puts back the game the page started with (`userGivenGame`,
    `cvar.c`), which dropped a switch from Quake II to The Reckoning
    (`lobby.js addon-switch`, found in the review pass). The Host panel's
    game follows the choice under Play.
    `web/lobby.js` offers a game in "Host an online game" when its game
    directory has a pak and, for an official addon, its module; ctf's one mode
    is "Capture the Flag" (deathmatch 1, coop 0), the others have deathmatch and
    co-op. New **Play** choice on the landing (`#startgame`) with Quake II and
    each of The Reckoning and Ground Zero the page can play (ctf is hosted
    only, being multiplayer): the start button then says "Click to play Ground
    Zero" and the game starts with `+set game rogue`, at the game's menu (New
    Game). Not offered with `?host`/`?join`. Hosting passes `+set game <name>`
    as before; a joiner's game directory is set by the host's server (nothing
    new in the engine), a joiner without the data gets the C6 "no-data"
    words (`The host plays Capture the Flag, and this page has no game data for
    it...`). The engine prints `Loaded game module: /q2/<name>/game.wasm`
    (C2), which the tests read.
  - **Content markers (web/data.js `CONTENT`).** Checked against the pinned
    sources, which name these maps: ctf `q2ctf1` (`g_ctf.c`'s `warp_list`);
    xatrix `xintell` (`stuff/mapfixes/xintell.ent`), `xware`, `xsewer1`,
    `xcompnd2`, `xship` (`g_spawn.c`, `g_phys.c`, `player/client.c`); rogue
    `rmine1`, `rbase1` (`stuff/mapfixes/*.ent`) and `rhangar1` (named by
    `rhangar2.ent`). `xswamp`, a name C7 gave from memory, appears nowhere in
    the sources: dropped (the C7 test pak now uses `xware`). `rmine1` and
    `xintell` were right. `tests/web/gamedata-table.js` now checks every marker
    name against the fetched addon sources.
  - **id-pak tables.** Nothing to add: `src/common/filesystem.c` and
    `web/gamedata.js` already hold the MD5 sums (doc/020_installation.md) and
    the names of xatrix/pak0 and rogue/pak0, and no SHA-256 of them (or of the
    retail pak0) is documented anywhere reliable, including the addons'
    READMEs and changelogs, so none was added (comment updated).
  - **Deviations.** The addon tags are the latest releases rather than the
    spike's `master` heads. `gameload.c`'s stubs grew (`cvar_set`,
    `cvar_forceset`, `AddCommandString`, model/sound/image index,
    `configstring`) because the addons' `Init` uses them; for a deathmatch-only
    game (ctf skips `ReadGame` in multiplayer) the `gi.error()` longjmp check
    uses a broken entity string instead. `tests/web/data.js` and `lobby.js` lost
    their "an addon is never offered yet" expectations. `tests/web/gameload.js`
    takes `--games=a,b` and a build directory and runs each module in a node
    child and in a Chromium page of its own.
  - **Tests added.** `tests/web/gameload.js`: baseq2, ctf, xatrix and rogue
    in node and in Chromium (8 passes). `tests/web/lobby.js`: `addons-offered`
    (no addon data: only the base game and no choice; all three offered with
    stand-in paks from `standins.js` and the build's modules; ctf's one mode and
    its maps; modules blocked by a 404 or replaced by an HTML page: not offered;
    single player Ground Zero: `game` is `rogue`, the log line names
    `/q2/rogue/game.wasm`, not baseq2's, and a demo map runs; the default still
    loads baseq2's), `addon-ctf` and `addon-coop` (host ctf deathmatch on
    demo1 / The Reckoning co-op on demo2; the module loaded and `game` and the
    mode set; a joiner with the data has `game` set to the host's and loads no
    module; a second joiner without the data gets "The host plays Capture the
    Flag, and this page has no game data for it..." and downloads nothing; the
    co-op one also shows two players in the game, i.e. the spawn path of the
    patched code in the real module). Because the addons need retail maps, the
    stand-in paks prove the choice, the module and the game directory, not
    play: the stand-in maps are never loaded, the demo's maps are used for
    the game itself. `tests/addons/coopspawn.sh` (also run by
    `scripts/test-native-unit.sh` when the addons are fetched).
    `tests/web/gamedata-table.js` checks the content markers against the
    fetched sources. `tests/web/data.js` and `point320.js` were adjusted to
    the build's four game modules being in the data directory (modules are
    not data; ctf is now offered).
  - **Failure proofs (broken, saw red, restored).** The `+set game` for a
    single-player mission pack removed from the page's `lobby.js`: 3
    `addons-offered` checks fail (game directory, module loaded, "baseq2's
    is not"). The host's `+set game` removed: 6 of `addon-ctf` fail. The page
    not writing the addons' modules: 3 `addons-offered` checks and the
    `addon-coop` scenario fail (nothing offered). The engine's `GOT.func`
    allowance taken out of `web_missing_imports` (rebuilt): rogue refused
    with "needs 1 symbol ... GetGameAPI", 3 checks fail. The checker's own
    allowance removed: `check-game-abi.sh` refuses xatrix. A truncated
    `xatrix/game.wasm`: `gameload.js` fails both xatrix runs. The unpatched
    `client.c`: `coopspawn.sh` fails 3 checks per addon. A made-up marker
    (`xswamp`) back in `CONTENT`: `gamedata-table.js` fails. `fetch-addons.sh`
    against an edited tree and a tree at another commit: both put back.
  - **Results (this tree).** `lobby.js` x3: 229 passed, 0 failed each (the
    three new scenarios included); `netplay.js` 158; `smoke.js` 30;
    `gameload.js` 8 of 8; `missing-import.sh` 5; `data.js` 113;
    `gamedata-table.js` 37; `persist.js` 19; `keys.js` 29; `point320.js` 42;
    `test-relay.sh`, `test-relay-errors.sh`, `test-native-unit.sh` pass;
    `check-game-abi.sh` OK on the four modules; `make -j4 WITH_SDL3=no` with
    and without `WITH_VNET` builds with no warnings; CMake 3.31.10 (venv)
    native configure with `-DYQ2_BUILD_CLIENT=OFF -DYQ2_ADDONS_DIR=...` builds
    q2ded, baseq2 and the three addon `game.so` files, and `ctest` runs 5 of 5.
  - **Not verified (needs retail data or a person).** Any addon map: the real
    CTF, Reckoning and Ground Zero levels, monsters, items and weapons of the
    addons running in the browser; the real MD5s of the retail paks against a
    real file; co-op with the addons' own coop spawn points. The page's "Play"
    choice only starts the game in the addon's directory; that New Game then
    starts the mission pack's first level is the game's own behaviour, seen
    only on retail data.
  - **Play-test steps for a retail owner.** Build and serve:
    `scripts/setup-emsdk.sh`, `scripts/build-wasm.sh` (fetches the addons and
    checks each module), `scripts/serve-wasm.sh`; for online play set `relay`
    in `build-web/release/config.js`'s deployed copy, as `deploy.md` (C9) will
    say, and run the relay.
    1. Open the page, "Game data", "Choose a folder" and pick the Quake II
       install (the folder that holds `baseq2`, `ctf`, `xatrix`, `rogue`).
       The page says what it took; each of the folders it finds should be
       listed under "Kept in this browser" (pak0.pak of `xatrix` and `rogue`
       are recognised by name and MD5, a bare pak by its maps).
    2. The start screen's **Play** choice now has The Reckoning and Ground
       Zero (only if both its pak and this build's module are there). Choose
       The Reckoning, "Click to play The Reckoning": the console (`~`) says
       `Loaded game module: /q2/xatrix/game.wasm` once you start a game, the
       menu's New Game starts the first level, with the mission pack's own
       monsters, weapons and items. Repeat for Ground Zero.
    3. Online (relay set): **Host an online game**, Game "Capture the Flag
       (ctf)", map `q2ctf1`, Host. Others join with the code. Check on the
       console `Loaded game module: /q2/ctf/game.wasm`, the red and blue
       teams, picking up the enemy flag and scoring a capture. A page that
       has no `ctf` data and tries to join is told "The host plays Capture
       the Flag, and this page has no game data for it".
    4. Host **The Reckoning** or **Ground Zero** in co-op (a first map such as
       the pack's first level) with a second player: both spawn (the second
       and third take coop spots; this is where the old endless loop hung
       the host) and the room panel names the game. Then deathmatch in each
       pack.
    5. A native player: `scripts/build-native.sh --addons`, copy or link
       `release/<name>/game.so` next to the pak in the game directory, set
       `net_relay_udp` and `connect room:CODE`: the same game directory
       follows the host's.
    6. Report anything where the module loads and the level does not: the
       console's `Loading library:` and `Loaded game module:` lines say which
       module the engine used.

### C8b. Custom mod game modules (the user's decision "Upload to play or host")

- **Goal:** a player can upload a third-party mod's `game.wasm` with its
  paks and files, play it alone or host it; before that code first runs the
  page warns and runs it only on an explicit yes; joiners never download or
  run game code.
- **Files:** `src/backends/unix/system.c` (the engine's gate in
  `Sys_GetGameAPI`), `CMakeLists.txt` (`generated/game-abi-list.h` from
  `scripts/game-abi.txt`), `src/server/sv_user.c` (program code never sent to
  relay players), `src/client/cl_download.c` (the client refuses `.wasm`,
  any case), `web/mods.js` (new: the question, the permissions),
  `web/data.js`, `web/dataui.js`, `web/page.js`, `web/lobby.js`,
  `web/index.html`, `web/page.css`, `tests/web/mods.js` (new),
  `tests/web/standins.js`, `tests/web/missing-import.sh`,
  `tests/net/test-relay.sh`, `doc/browser-port/playing-online.md`.
- **Implementation notes (C8b, as built):**
  - **The engine decides (no time-of-check gap).** In the browser
    `Sys_GetGameAPI` reads the module file once into memory, hashes it
    (SHA-256), checks those bytes and writes them to
    `/q2games/<sha256>.wasm` (outside the game's search paths), and
    `dlopen`s that file in the same synchronous call. So the bytes checked
    are the bytes loaded, and Emscripten's library cache (by name) can only
    hold those bytes under that name. The checks: size (8 bytes to 8 MB:
    Chromium compiles at most 8 MB of WebAssembly synchronously on the page
    thread, measured: 7.9 MB loads, 8.1 MB does not; the official modules
    are 0.2 to 0.7 MB), the imports (below), then trust: the SHA-256 must be
    one of this site's modules (`Module.q2OfficialGames`, recorded by
    `page.js` from the bytes it fetched itself: `baseq2/game.wasm` and the
    addons') or one the player allowed (`Module.q2TrustedGames`, from
    `web/mods.js`). Anything else (an upload not yet allowed, `game mymod`
    on the console, a game directory from a menu) is refused before any of
    its code runs: "Loading library: X was not run: it is program code from a
    mod, not from this site (SHA-256 ...), and you have not allowed it to
    run. The page asks you; if you allow it, start the map again." and the
    page is told (`Module.q2GameRefused`), which then asks. An exact copy of
    an official module's bytes counts as official (same code).
  - **Imports: the game ABI only.** The old `web_missing_imports` accepted
    any name the dynamic linker could resolve, and under `MAIN_MODULE=2`
    `wasmImports` holds every JS library and `EM_JS` function too (SDL's and
    WebGL's glue, the page's own `web_*` functions). Now an `env` function or
    `GOT.func` global must be in `scripts/game-abi.txt` (compiled in as
    `YQ2_GAME_ABI_LIST`) and linkable; the linker's own five imports
    (`memory`, `__indirect_function_table`, `__stack_pointer`,
    `__memory_base`, `__table_base`) are allowed with their kinds only; any
    other import (`GOT.mem`, a tag, another module) is refused. The module
    must export `GetGameAPI` and have a `dylink.0` section. A module failing
    this is refused in plain words, with the names, and the player is not
    asked (it could not run).
  - **One file (review fix).** Emscripten's loader (`libdylink.js`,
    `getDylinkMetadata`/`loadDynamicLibrary`) loads every library a module's
    `dylink.0` "needed" subsection (type 2) names, from wherever its "runtime
    path" (type 5) says or the game's files, with no hash or ABI check: a
    consented mod could have run a `.bsp` of its own or a joiner download.
    The check (engine and upload alike) reads `dylink.0` as the loader reads
    it from the file (the first section) and refuses a module unless it has
    exactly one `dylink.0`, first, with only memory info (1), export info
    (3), import info (4) and the target `wasm32` (6): needed libraries,
    runtime paths, unknown types and a damaged section are refused ("it asks
    the loader to load other files with it (...)"). The official modules
    have types 1 and 6.
  - **Games another computer asked for (review fix).** A server can make a
    client run console commands (`svc_stufftext`), so a host could make a
    joiner's page run `game mymod; map x`. The client marks the command
    buffer while it holds text from a server on another computer
    (`cmd_text_remote`, set in `cl_parse.c` when `CL_ConnectedToRemote()`,
    cleared once the buffer is empty, so `disconnect` or `wait` first does
    not help); `SV_InitGame` copies it to `sys_game_remote`, and then
    `Sys_GetGameAPI` runs only the site's own modules: a mod's code is
    refused even when allowed, kind `remote`, and the page says so in words
    without asking. Keys and aliases a server bound earlier and the player
    then uses count as the player's own commands (not covered). The same check is `Module.q2CheckGameModule`
    (installed by a constructor), which the data panel uses on upload.
  - **Uploads (`web/data.js`).** Only `<moddir>/game.wasm` with `moddir`
    matching `^[a-z0-9_]{1,32}$` (lower-cased, as the game names game
    directories) and not `baseq2`, `ctf`, `xatrix`, `rogue` (nor under one);
    a bare `game.wasm` (no folder) is refused ("a mod's program code must be
    in the mod's own folder ... drop that folder, or a zip with the folder in
    it"), as the page cannot tell which mod it belongs to. It must start
    `\0asm` version 1, compile, be a side module with `GetGameAPI` and pass
    the import check; at most 8 MB. Its SHA-256 is stored with it. Every
    other program file (`.wasm` elsewhere, `.so`, `.so.N`, `.dll`, `.dylib`,
    `.exe` in a folder, scripts, `.js`, `.html` ...) is never kept (the file
    chooser no longer offers `.wasm`: pick the mod's folder); a desktop
    game library in a mod folder is named in the message ("program code for
    a desktop computer"). `install()` checks again (`installable`), so a
    stored record that slipped past could not reach `/q2/<official>/`. A
    mod's loose files in the game's content folders (maps, models, sound,
    pics, textures, env, sprites, players) are kept with its paks.
  - **The question (`web/mods.js`, `<dialog id="consent">`).** A modal
    `<dialog>` (`showModal`, so the rest of the page is inert) in the C7
    design: "Run the mod X?", "This mod includes program code from
    `X/game.wasm`, SHA-256 `<all 64 digits>`, not from this site. It runs
    inside this page and can do anything this page can, including reading
    your stored game data and talking to the network. Only continue if you
    trust where it came from." Buttons **Cancel** (focused, and Escape) and
    **Run this mod**; "Remember my choice for this exact file (you can take it
    back under Game data)". Pointer lock is released when it opens, and keys
    inside it never reach the game. Permission is per SHA-256: a session yes
    is kept in memory for the visit, a remembered one in `localStorage`
    (`yq2-allowed-games`: `{ sha256: { name, at } }`). The page publishes the
    list the engine reads again before each check, and on the `storage`
    event (another tab remembered or took back a yes); a yes taken back in
    another tab is dropped from this tab's visit too. Routes: **Play**
    (`start()` asks before the game starts), **Host** (asks before the game
    starts, or before the commands are sent to a running game), and the
    console (the engine refuses, the page asks, and on a yes says "Start the
    map again (for example: map demo1)"). A module the page refuses for its
    imports or size is not asked about.
  - **Data panel.** "Mods with their own program code": each mod with its
    file count and size, `game.wasm` size and the first 12 digits of its
    SHA-256, whether it runs without asking, **Ask again** and **Remove**
    (removes its files and its permission); remembered permissions for code
    no longer kept are listed apart. **Forget my game data** removes the mods
    and all permissions too.
  - **Lobby.** A custom directory with a `game.wasm` is a game (even without
    paks), "X (a mod with its own code)", under **Play** and **Host**; its
    maps include the base game's. Hosting sets `game "<dir>"` as for the
    addons. A joiner gets the game directory from the host's server and loads
    no module (the server runs the game).
  - **Downloads.** The server (`SV_BeginDownload_f`) refuses `*.wasm`,
    `*.so`, `*.so.N`, `*.dll`, `*.dylib` (by the last path component, any
    case, any folder, loose or in any pak) to relay players (`NA_VNET`;
    always in the browser): "Not sending X to P: program code (game
    modules, libraries) is never sent to relay players." Review fix: the
    extensions count anywhere among the dot-separated parts of the name's
    last part (`game.dll.bak`, `.so`), and a name a Windows host would read
    as another file is refused too (a part ending in a dot or a space, an
    empty part such as a trailing slash, a `~` for 8.3 short names; `:` was
    refused already). In the browser, loose files of a mod's own folder in
    the data directory are sent (`FS_LastFileFromModDir`); those of the
    official folders and of the home directory are not. Plain UDP is
    unchanged. The client's own filter (`CL_DownloadFilter`) gained `.wasm`;
    its old substring rule stays case-sensitive as upstream, and an
    extension match in any case was added (so `x.AIFF` is not refused for
    `.a`).
  - **Security notes.** A side module shares the engine's linear memory and
    indirect function table, so the import restriction is hygiene, not a
    sandbox: a module that runs can call any table entry and read or write
    anything, including the stored game data (IDBFS, MEMFS) and the relay
    connection, and through them reach whatever the page can. The warning
    says so. Within the ABI itself, the concerning exports are the file
    functions (`fopen`, `fwrite`, `remove`, `rename`, `stat`: the game's
    whole virtual file system, saves included), `getenv`, and `exit`/`abort`
    (ends the page's game); the export list is otherwise the ABI plus
    `main`. Consent cannot be granted by a mod or a link: only the page's
    dialog writes it. No relay or third-party host is contacted for mods.
  - **Tests added.** `tests/web/mods.js` (112 checks, four scenarios; the
    stand-in mods are the build's own `baseq2/game.wasm` with a custom
    section added, i.e. another SHA-256 and the same code, and one with its
    `strtok` import renamed to the engine's JavaScript `web_exit_message`,
    and ones whose `dylink.0` has a needed library, a runtime path or an
    unknown subsection; `standins.js` gained `withSection`, `renameImport`,
    `withDylink` and `withNeeded`). `upload`: a mod's
    folder as a zip is kept with its SHA-256 (another `.wasm` in it and a
    text file are not), listed with name, size and short hash, offered by
    Play; `baseq2/` and `ctf/` `game.wasm`, `.so`/`.dll`, a bare `game.wasm`,
    a non-wasm file, a 9 MB module, a bad import, a needed library, a runtime
    path, an unknown `dylink.0` part and a folder name with a space are
    refused in words; Remove. `play`: the question first, focus on
    Cancel, the exact text with the full hash, Enter on Cancel and Escape run
    nothing, Tab order, Run starts the mod (`game` is the mod's, the engine's
    line names it), not remembered without the box, remembered with it
    (next visit runs unasked), Ask again, a changed file asked again with its
    hash, the old permission listed apart, Forget my game data clears both;
    "Ask again" in one tab takes the permission back in another open tab.
    `console`: `game mymod` + `map demo1`: the engine refuses and says why,
    the page asks (focus on Cancel), Escape keeps the game running, the next
    `map` asks again, Run then "Start the map again" and the map plays; the
    bad-import module is refused with its name and not asked about; a module
    naming a needed library (another module, as a `.bsp` of the mod) is
    refused by the engine even when allowed, nothing loaded or asked; a
    refusal of kind `remote` is said, not asked; a changed module asked
    about; an exact copy of the site's module runs unasked. `host`: Host offers the mod, asks first (Cancel: no room), Run:
    the room is up with the mod's module and `game`; a joiner without the
    mod plays in the mod's directory, loads no module and is asked nothing,
    gets a file of the mod's pak from the host, its own game refuses a
    `.wasm` and a `.dll`, `cmd download` of `code/evil.wasm`, `code/LIB.DLL`,
    `mymod/game.wasm` and `game.wasm` is refused by the host (with the
    reason), no program file on the joiner; the joiner gets the mod's loose
    `maps/extra.bsp` (kept by the host's data panel) from the browser host,
    while a loose base-game file, a loose `.so` in the mod's folder, a name
    with a trailing dot and one with `~` are refused with their reasons;
    hosting from a running game asks first too. `tests/net/test-relay.sh` `downloads`: in a second room (a
    room has 8 members and a probe that left keeps its place a while)
    `mymod/game.wasm`, `code/LIBX.DyLib`, `code/libq.so.1` from a third
    party's pak and loose `bin/game.so`, `code/GAMEX86.DLL` are refused to a
    relay player, with the reason; plain UDP players still get them; in a
    third room `mymod/game.wasm.`, `mymod/GAME~1.WAS`, `mymod/game.wasm/`
    (names), `code/game.dll.bak` and `code/.so` (extensions inside the name)
    are refused with their reasons, and an ordinary loose file is sent.
  - **Failure proofs (broken in a copy, saw red, restored).** Engine gate
    disabled (`web_game_trust` taken as "allowed", rebuilt): `mods.js
    console` fails 8 (the module runs without the engine refusing; `play`
    still passes because the page asks first, which is why the console
    route is the engine's proof). The old import check (any name the linker
    resolves): `upload` and `console` fail 6 (the `web_exit_message` module
    is kept and loaded). `data.js`'s official-directory rule removed: 2
    `upload` checks fail (`baseq2/game.wasm` and `ctf/game.wasm` are taken,
    but `install()`'s second check still keeps them out of `/q2`); with that
    check removed too, 4 fail (the base game's module is replaced). The
    server's program-code refusal disabled: `test-relay.sh --only
    downloads` fails 7, `mods.js host` fails 2 (the client's own filter and
    the page still keep the joiner clean). Focus on Cancel removed (no
    `autofocus`, no `focus()`): `play` fails 3 (focus on the checkbox).
    Remembered permissions not loaded: `play` fails (the remembered mod asks
    again and does not start). Review fixes: the engine's `dylink.0` check
    off (rebuilt): `console` fails 3 (the needed-library module and its
    `.bsp` are loaded); with `data.js`'s check off too, `upload` fails 4
    (the three modules are kept). The browser's old rule for loose files
    (rebuilt): `host` fails ("the joiner gets a loose file of the mod").
    The odd-name refusal off (native q2ded): `test-relay.sh --only
    downloads` fails 3; the old last-extension-only rule: it fails 5
    (`code/game.dll.bak`, `code/.so`, and `libq.so.1`). The `storage`
    listener off: `play` fails 1 (the other tab still lets its engine run
    the mod).
  - **Results (this tree, after the review fixes).** `mods.js` 112;
    `lobby.js` x3: 240 each; `netplay.js` 158; `smoke.js` 30; `gameload.js`
    8 of 8; `missing-import.sh` 5; `data.js` 114; `gamedata-table.js` 37;
    `persist.js` 19; `keys.js` 29; `point320.js` 42; `test-relay.sh` (103
    checks), `test-relay-errors.sh` (22), `test-native-unit.sh` (coopspawn,
    fetch) pass; `check-game-abi.sh` OK on the four modules; `make -j4
    WITH_SDL3=no` with and without `WITH_VNET`, from clean, builds with no
    warnings; CMake 3.31.10 (venv) native with `-DYQ2_BUILD_CLIENT=OFF`
    builds without warnings and `ctest` runs 5 of 5; `scripts/build-wasm.sh`
    has no new warnings (a full rebuild shows upstream's three
    `-Wunused-but-set-global` warnings for the curl-only globals of
    `cl_download.c`, untouched).
  - **Not verified.** The `remote` rule end to end (no server here sends a
    joiner `game`/`map`; the page's side is tested, the engine's flag by
    review only). A real third-party mod built for this engine (none
    exists yet; the stand-ins run the base game's code), screen readers on
    the dialog, Firefox and Safari (Chromium only; their synchronous compile
    limits may differ from Chromium's 8 MB).

### C9. Deployment guide, docs, release packaging, one-shot test runner

- **Goal:** the user can deploy the page and their own relay (reachable only
  from their domain) and native players can join, from the docs alone.
- **Consult:** `DL:doco/browser/deploy.md` (Apache + TLS, relay under
  systemd, `-origins`, WebTransport certificate, desktop players, "Check
  it", troubleshooting), `DL:doco/browser/06-deployment-guide.md`,
  `DL:doco/browser/data-hosting.md`, `DL:doco/browser/playing-online.md`,
  `DL:doco/browser/building.md`, `DL:doco/browser/README.md` (status table,
  settled decisions), `DL:tests/deploy/`.
- **Files:** `doc/browser-port/README.md`, `building.md`, `deploy.md`,
  `data-hosting.md`, `playing-online.md` (from C6), `code-facts.md`,
  `bugs.md`; `doc/060_multiplayer.md`, `doc/040_cvarlist.md` (new cvars);
  `scripts/test-all.sh`; `tests/deploy/` (a check of the deployed layout as
  `DL` has); release packaging script (deploy directory with
  `index.html`, page files, `quake2.{js,wasm}`, `*/game.wasm`, `config.js`
  template; data not included).
- **Acceptance:**
  1. `scripts/test-all.sh` runs green from a clean `--recurse-submodules`
     clone here (with `EMSDK_DIR` set).
  2. Following `deploy.md` in the container (as `DL` 06 did): web server with
     correct MIME types and caching, relay with `-origins` set to the site,
     page with `relay` in `config.js`, `testMode: false`; a browser host and
     a browser joiner and a native joiner play through it; `?test=1` does
     nothing on that page.
  3. No relay URL, model names, machine-specific `/tmp` paths or secrets in
     the repo; `config.js` ships with `relay: ''`.
- **Depends on:** C1–C8. **Risk:** low. **Tier:** standard — writing and
  scripting against finished behaviour.

- **Implementation notes (C9, as built):**
  - **Docs** (`doc/browser-port/`): `README.md` (what it is, the document
    index, settled decisions), `building.md` (all builds, the Playwright
    pin, every test with its command and time), `deploy.md`, `data-hosting.md`,
    `code-facts.md`, `bugs.md`; `playing-online.md` links to the deploy guide;
    the repository `README.md`, `doc/010_index.md`, `doc/040_cvarlist.md`
    (the `net_relay*` cvars, `net_room`, `net_status`) and
    `doc/060_multiplayer.md` (rooms) have the browser port and vnet sections.
  - **`deploy.md`** is distribution-neutral (Caddy and nginx for TLS and the
    `/vnet` proxy, a systemd unit for the relay, Python's `http.server` for a
    local trial) instead of `DL`'s Arch/Apache guide, because only what a
    container can run was checked. The relay's flags are the ones in
    `ext/vnet/relay/cmd/vnet-relay/main.go`. The origin restriction is
    described as it is in the relay's code: `-origins` compares the `Origin`
    header's `host[:port]` exactly (a request with no `Origin` passes, and the
    UDP port has none), so it keeps other sites' pages out and is not
    authentication; the guide says so.
  - **`scripts/package-release.sh`**: a reproducible tarball (GNU tar sorted,
    owner 0, mtime `SOURCE_DATE_EPOCH` = the commit's time, `gzip -n`) of the
    files of `web/`, `quake2.{js,wasm}`, every `*/game.wasm` the build has,
    `LICENSE`, `MANIFEST.txt` and `SHA256SUMS`; `--with-demo` /
    `--demo-exe FILE` add the unmodified demo archive and `license.txt`
    through `scripts/fetch-demo-for-deploy.sh`. `LICENSE.vnet` (MIT) is
    shipped too. It packs a fixed list of page files and refuses anything
    else in `web/` (strays, dotfiles, directories, symlinks), a stale build
    (a page file that differs from `web/`), a `config.js` that, run in
    `node:vm`, has a relay or `testMode` on, a symlink, a file named
    `.pak/.pkz/.pk3/.wad/.bsp`, and any file that starts with `PACK`, `PK`
    or `MZ` (except the verified demo archive). `-dirty` comes from
    `git status --porcelain`.
  - **`scripts/test-all.sh`**: builds (incrementally) what the chosen steps
    need, runs the 17 test steps, one process group each, prints one line per
    step and a summary, exits 0 only if all passed, writes logs to
    `build/test-all/`, and fails on a leftover relay, server, client or
    browser process: only processes that carry this run's marker variable
    (`YQ2_TEST_ALL`, in their environment, inherited by everything a step
    starts) are looked at and killed, so other users' and other runs'
    processes are never touched. `--only` that matches no step exits 2 before
    it touches the logs. Options `--skip-slow` (web-lobby, web-netplay), `--skip-browser`,
    `--no-build`, `--only REGEX`, `--fail-fast`, `--list`, `--verbose`. A full
    run is about 22 minutes here.
  - **`tests/deploy/`**: `check-deploy.sh` takes the fenced blocks marked
    `<!-- check-deploy: NAME -->` out of `deploy.md` (`block.py`) and runs
    them (placeholders, ports and `sudo` replaced), `deploy.js` is the
    browser half. It found three things in the first drafts of the guide: `go
    build -C` must be the first flag; the start screen's player limit defaults
    to 4, not 8; and a proxy variable in the environment (`https_proxy`)
    answers a WebSocket to a host name that `--host-resolver-rules` maps (the
    test launches Chromium without proxy variables).
  - **Playwright** is pinned in `package.json` (`playwright` 1.63.0, the
    version installed here) with `package-lock.json` (`npm ci
    --ignore-scripts`; `node_modules/` is git-ignored); the tests load it
    through `tests/tools/playwright.js`, which refuses another version
    (only `PW_ANY_VERSION=1` skips the check).
  - **Review fixes** (C9 fix pass): the sweep above; the package refusals;
    the guide's WebTransport/HTTP-3 port clash (Caddy `protocols h1 h2`, no
    nginx `quic`, or a separate address), a hardened unit, the nginx port-80
    redirect, `LICENSE.vnet`, the console messages, the cvar descriptions
    (`net_relay` natively, `net_relay_wt`), the `-origins` comma rule; the
    deploy test now runs the guide's unpack block as written, its trial
    line and a second config edit, writes its tarball and relay binary into
    its scratch directory, and prints the native client's output when the
    join fails.
  - **Failure proofs** (broken in a copy, saw red, restored): the guide's
    `config.js` `sed` not matching: 4 checks fail (no relay in the served
    copy, no Host button); the guide's `-origins` naming another host: the
    command-line check, the 101 check and the host's room fail; the package
    script with its game-data refusal removed and a pak added: "the package
    has no game data" fails; a relay or `testMode: true` in `web/config.js`,
    a stale build copy and a `.pak` in `web/` are refused by the script;
    `test-all.sh` with a failing step exits 1, and with a step that leaves a
    `quake2` process behind reports "leftover" and fails; `package.json`
    pinning another Playwright makes the tests refuse to start.
  - **Apache section** (added after the user, on Arch Linux, asked for one;
    modelled on the Doom Legacy port's Arch/Apache guide): `deploy.md` has
    "Apache (Arch Linux)": the `apache` package, `/etc/httpd/conf/`, the
    module lines, a port-80 file (redirect, ACME path excepted) and an HTTPS
    file (certbot webroot for the certificate; `upgrade=websocket` proxy,
    `Options -Indexes`, `AddType` for wasm, js and exe, DEFLATE, `no-cache`,
    no COOP/COEP), Debian/Ubuntu equivalents in a sentence, and the UDP 443
    note (Apache 2.4 has no HTTP/3; the test shows no UDP socket in its
    processes). `check-deploy.sh --server apache` / `test-all.sh` step
    `deploy-apache` runs the three blocks for real in an unprivileged
    Ubuntu `apache2` laid out like Arch (exit 77 and a SKIP, never a PASS,
    without Apache); Apache's X-Forwarded-For appends, and the relay reads the
    last entry, so the guide needs no `RequestHeader` line. Found by the
    test: a `curl` run in the container needs `--noproxy '*'` (the agent's
    proxy variables), the stock `mime.types` may or may not map `.exe`, so
    the guide states `AddType` for it. Failure proofs: no
    `upgrade=websocket` (101 check, hosting and the config check red), no
    wasm `AddType`, no `Options -Indexes`, another `Cache-Control`: red each.
    Not verified: certbot, Arch's actual package layout and default
    `httpd.conf`, a real certificate, `systemctl`.
  - **Not verified.** A real domain and TLS certificate (Caddy's and nginx's
    configurations were not run: neither is installed here; WebTransport
    with a CA certificate), systemd (no `systemd-analyze`, the unit's flags
    are run by hand), a native player on another machine, browsers other
    than Chromium.

### C10. Wrap-up: the native Windows build (MinGW-w64 cross-compile)

- **Goal (Q9, the user's "MinGW cross-compile as final wrap-up step"):** build
  the Windows client, server and game modules with and without `WITH_VNET`,
  fix what the browser-port changes break there, run what can be run, and
  package it. **Tier:** standard.
- **Implementation notes (C10, as built):**
  - Toolchain: Ubuntu 24.04's `mingw-w64` (GCC 13, win32 thread model,
    mingw-w64 11.0.1) and `wine64` 9.0, installed in the container with apt
    (nothing in the repository assumes them). SDL 3 `release-3.4.2` (the
    browser build's tag) is cross-built from git with SDL's own MinGW
    toolchain file into `build-deps/windows/`. cURL and OpenAL are off
    (`WITH_CURL=no WITH_OPENAL=no`; both optional, loaded at run time on
    Windows; a compile with them on was clean, nothing ships them).
  - `scripts/build-windows.sh` (`--no-vnet`, `--both`, `--server`,
    `--addons`, `--no-zip`, `--dev`, `--clean`;
    `MINGW_CHOST=i686-w64-mingw32` for 32 bit) runs the Makefile as
    upstream's MinGW build, from trees of links in
    `build-windows/<chost>/{vnet,novnet}/` so the Linux `release/` is never
    touched, builds the addons with their own Makefiles, and packs
    `build-windows/<chost>/dist/yquake2-windows-VERSION-ARCH[-novnet].zip`
    (programs, `SDL3.dll`, `LICENSE`, `LICENSE.SDL3.txt`, `LICENSE.vnet`
    when vnet is linked, `README.txt`, `SHA256SUMS`; the addons' DLLs only
    when `--addons` was given in that run; no game data, refused by name and
    header). Next to the zips it writes the GPL's corresponding source,
    `yquake2-windows-VERSION-src.tar.gz` (`git archive HEAD`, `ext/vnet`'s
    sources, the addons' patched trees with `--addons`), which `README.txt`
    names, with `SOURCE_URL` (empty by default) when set. A tree with
    uncommitted changes is refused unless `--dev`, which marks the names and
    `README.txt` "dev". SDL's checkout must be at the pinned commit of its
    tag. Offline, without SDL or the addons, the script exits 77 (a SKIP in
    `test-all.sh`); a failed build stays a failure. CMake with SDL's
    toolchain file builds it too.
  - Source changes for Windows: none were needed in the engine, the server, the client,
    the file system, the hashes, the shim or `windows/network.c` (the C4
    mirror compiled and ran as reviewed), and none in `ext/vnet`, whose C
    client builds for Windows as it is (Winsock, `rand_s`, `QueryPerformanceCounter`), clean
    with `-Wall -Wextra`. The Makefile got `WINDRES ?= windres` (the icon's
    resource compiler was a fixed `windres`) and a GCC version check that
    drops a `-win32` suffix (Debian's MinGW says `13-win32`, which made
    `test` print "Illegal number"). That only silences the error: the check
    still takes GCC 13 (`-dumpversion` says `13`) for older than 8.0, as
    upstream's does with Linux's GCC, so `-Wno-format-truncation` stays off
    there as here.
  - Fix to upstream behaviour (found while reviewing the Windows server,
    not Windows-only): `SV_BeginDownload_f` compared the `players/`,
    `models/`, `sound/` and `maps/` folder names with case (`strncmp`),
    while pak lookups ignore it, so `MAPS/x.bsp` got past
    `allow_download_maps 0` and the rule that never sends a map from a
    numbered pak. They now use `Q_strncasecmp`; the `downloads` case of
    `tests/net/test-relay.sh` asks for `MAPS/...` in both situations and is
    refused (both checks failed before the fix).
  - Warnings: none from any of it (Makefile and CMake, both variants, the
    32-bit Makefile build, the addons; the unit tests with `-Wextra
    -Werror`). The programs need `SDL3.dll` and Windows' own DLLs only.
  - `tests/net/test-windows.sh` (the `test-all.sh` step `windows`, which
    builds with `build-windows.sh --both --addons --no-zip` first and is a
    SKIP without MinGW-w64 or Wine; about 45 s): the unit tests under Wine;
    `q2ded.exe` on `demo1` joined by `q2probe` over UDP and through a relay
    room (connect, configstrings, baselines, a frame, a fragmented 1304-byte
    rcon packet reassembled by the Windows server) and quitting with status
    0 on `rcon quit`; the `WITH_VNET=no` build; the addons' `game.dll`;
    `yquake2.exe` (software renderer, under Xvfb) joining the Linux
    `q2ded`'s room. By hand: `ref_gl1`/`ref_gl3` render `demo1` under Wine
    with llvmpipe; `ref_gles3` has no GLES there.
  - Found under Wine (upstream behaviour, left alone): Windows' `q2ded`
    stops without a console (the test gives it a pseudo terminal), and its
    IPv6 socket fails (`getaddrinfo` of `::/128`). Wine 9.0's `wineserver`
    aborts without `/run/user/UID` (the test creates it as root, and
    removes its server's socket directory at the end); a `wineserver`
    started without `DISPLAY` made the client case fail now and then, so
    that case restarts it first.
  - Not verified: Windows itself, real GPUs and sound, the launcher, the
    firewall, a Windows host on a real network, the 32-bit build at run time.

---

### C11. Game data from a link (`?data=URL`; the user's decision)

- **Decision (user):** URL parameter, repeatable, zip or single files, LAN-restricted by the host's web server. The
  user hosts a private copy on their LAN and serves their registered files from the same web server; Apache limits that
  path to the LAN. The page link makes the visitor's browser fetch them.
- **Opt-in (review of C11).** Same-origin alone let a crafted link on a public site install any file the site serves
  (an upload folder: it replaced a player's pak0, a planted pak can override `default.cfg`, run a mod and raise the
  consent prompt unasked, fill storage, reach the C parsers). So `config.js` has `dataLinks: []` (off; the shipped
  template keeps it, and `scripts/package-release.sh` refuses a package whose template sets it, as it does a relay).
  A private copy lists path prefixes (`['/files/']`: start and end with `/`, a folder, not `/`); the normalised
  `u.pathname` must start with one as written, and `%2e`, `%2f`, `%5c` in it are refused. With none, `data=` is ignored:
  no request, one console note, a quiet status note.
- **As built:** `web/data.js` `loadLinks` / `resolveLink` / `linkPrefixes`, called from `web/page.js` `linkStep` after the
  demo (or the `files=` hook's files) and before the kept files are written into the game's data directory;
  `web/dataui.js` `links()` shows progress and the notice. Same origin only (resolved against the page; `fetch` with
  `credentials: 'same-origin'` and `redirect: 'error'`, then `response.url` is checked again), http(s) only, at most 16
  values, one cap (2 GB) over all files (`readBody` also cuts a body with no Content-Length while it streams). The
  bytes go through `collect` and `addFiles` (zip-bomb limits, pak checks, placement, the C8b consent for a mod's
  `game.wasm`), source `'link'`; the id-pak rules are untouched. **A link never replaces a record whose source is
  `upload` or `point320`** (any path, zips with folders included): refused with a message naming Forget or Remove; the
  demo's and an earlier link's records may be replaced. Every value is checked before anything is fetched. **The install
  is all or nothing:** `addFiles` records each write (`undo`); on any failure (quota, no pak0.pak, storage) the call's
  records are deleted and a replaced demo or link record is put back, and the message ends "Nothing from the data link
  was kept." (An earlier version left the files stored with no meta record and said "The other files you picked were
  kept"; a `?data=pak1.pak` on an upload-only site refetched and failed on every load.) The `meta 'links'` record keeps
  per address the size, ETag, Last-Modified and per stored path the size and SHA-256; a reload makes only a HEAD and
  skips the download when the validators agree and every kept file still matches; anything else (a 405 for HEAD
  included) fetches again. "Forget my game data" and Remove (a mod) reload without `data=`. Entries with `..` are skipped
  and named in the notice. Not done: `data=URL=PATH` (a `=` can be part of a URL's query, so it is ambiguous; a zip with
  folders places files already), and no confirmation dialog (the opt-in folder is the owner's own; a mod's code keeps its
  C8b question).
- **Restricting the path is the host's job** (`data-hosting.md`, "A private copy with your own registered files": Apache
  top-level `<Directory>` with `Require ip`, nginx `^~` `allow`/`deny`; the Apache 403 from a non-allowed address was
  checked by hand). Registered data must never be served publicly.
- **Tests:** `tests/web/datalink.js` (`scripts/test-all.sh` step `web-datalink`).

## 4. Testing resources and conventions

- **Demo data is downloadable here** (HTTP 200, MD5 matches; the
  self-extracting exe reads as a plain ZIP with `unzip`). Never commit data.
  The id licence allows free electronic redistribution for non-commercial use
  with the licence attached.
- **Root:** this environment runs as root and `unix/main.c` refuses to, so
  native tests start `q2ded`/`quake2` with `setpriv --reuid=nobody
  --regid="$(id -gn nobody)" --clear-groups` (`nogroup` on Debian, `nobody`
  on Arch) and a writable `HOME`. Upstream's check
  stays.
- **Native client:** no SDL dev packages are installed; after `apt-get
  update`, `apt-get install libsdl2-dev libgl-dev` resolves (dry run), and
  Mesa's GLX is present, so a native SDL2 client under `xvfb-run` is
  possible (C4, C5). Installing packages changes the container; the
  coordinator decides. Without it native tests use `q2ded` and `q2probe`.
- **Browser:** Playwright + Chromium installed; headless Chromium has WebGL2
  but never really hides a page (imitate as `DL` does); `xvfb-run` exists for
  a headed run with a minimized window. Avoid ports Chromium marks unsafe.
- **Relay:** Go is installed; `scripts/build-relay.sh` builds
  `ext/vnet/relay/cmd/vnet-relay`; it prints `LISTEN udp=... http=...`.
- **Determinism:** a different `VNET_IMPAIR` seed per process.
- **Retail and addon data are not available here:** addon gameplay is a
  user play-test; automated tests use the demo and generated stand-ins.

---

## 5. Spike results (throwaway code in the session scratchpad, not in this repo)

1. **Game as SIDE_MODULE (D3).** baseq2 → `game.wasm` 450 KB exporting only
   `GetGameAPI`; loaded with `dlopen` from MEMFS by a main module that
   defines colliding globals; `GetGameAPI` and `Init` ran; a `gi.error`
   longjmp back into the engine was caught (both longjmp modes); node and
   headless Chromium. Needs `ALLOW_MEMORY_GROWTH`.
2. **SDL3 port in PIC mode** links with `MAIN_MODULE=2` (local port clone).
3. **vnet in a MAIN_MODULE** links (41 KB) and runs in Chromium (CONNECTING,
   `relay-ws`); its `EM_JS` WebTransport glue is fine.
4. **`getuid()` is 0 under Emscripten** → skip the root check in the browser.
5. **Addons (revision 2):** ctf (28 sources), xatrix (52) and rogue (62) at
   the pinned commits compile with the C1 side-module flags with no source
   change; `game.wasm` sizes 214 KB, 551 KB, 631 KB; `check-game-abi.sh`
   passes on all three (29, 33, 36 imported functions, all in
   `game-abi.txt`).

---

## 6. Decisions from the user, and open questions

Answered (9 Dec 2026), see section 0: relay from deploy configuration only;
demo served by default plus retail upload; ctf/xatrix/rogue built; native
Makefile gets vnet (primary); browser-tab hosting has priority; consistency
with the Doom Legacy port, with a more distinctive design.

Coordinator decisions (9 Dec 2026, during C2):

- **Q6:** only the official demo data (and data the player uploads, C7) is
  offered; no download of the 3.20 point release until the user confirms
  its redistribution terms.
- **Q7:** player-uploaded third-party `game.wasm` modules are not
  supported for now: only game modules built from this repository load.
  (Superseded by the user's decision "Upload to play or host", C8b.)
- **Q8:** packages may be installed in the (disposable) development
  container for tests; `scripts/setup.sh` records what the native build
  and its tests need, nothing assumes them.

Still open:

- **Q6. The 3.20 point release** (no download offered until the user
  confirms, above). `q2-3.20-x86-full-ctf.exe` (Yamagi mirror)
  contains `baseq2/pak1.pak`, `pak2.pak` and `ctf/pak0.pak`, which retail
  owners need for CTF and the 3.20 content. May the page offer it for
  download (like the demo), or must retail owners upload it too? Its
  redistribution terms need checking either way.
- **Q7, Q8:** decided, see above (Q7 by the user: "Upload to play or
  host", below and C8b).
- **Q9. Windows native.** Resolved (C10): a MinGW-w64 cross toolchain was
  installed; the Windows build compiles cleanly with and without vnet and
  runs under Wine in the tests (`scripts/build-windows.sh`,
  `tests/net/test-windows.sh`); it was not run on Windows itself.

### User decisions after C2 (apply in C7/C8 and the wrap-up)

- Never host 3.20 point release (pak1/pak2/ctf pak0); licence forbids 3rd-party redistribution (id LUSLA 1997 s3(e), s4). Demo: allowed free, unmodified, with license.txt (demo LA 1998 s3, s2(g)(k)).
- User: allow loading CTF (and pak1/pak2) from a trusted redistributor.
- Finding: no source sends CORS -> direct in-browser fetch impossible. Fallback flow: config.js lists trusted sources (URL + sha256); page shows link + licence, user downloads, drops .exe onto page; page verifies whole-file SHA-256 and reads paks with a zip reader (the .exe is a zip).
- Sources: https://deponie.yamagi.org/quake2/idstuff/q2-3.20-x86-full-ctf.exe ; https://archive.org/download/q2-3.20-x86-full-ctf_202003/q2-3.20-x86-full-ctf.exe
- File: 19,267,584 bytes, SHA-256 f82197c8c8089202a4b3a85d8833b0c2e827a709d205c760369407c212488baa
- Contents: baseq2/pak1.pak 12,992,754; baseq2/pak2.pak 45,055; ctf/pak0.pak 12,101,005
- Third-party game.wasm uploads: off for now (user). Replaced by the next decision.
- Upload to play or host (user, C8b). A player may upload a third-party mod's `game.wasm` with its paks and files, to play it alone or host it. Before that custom code first runs, a warning asks, and the player must explicitly choose to continue (Cancel is the default). Joiners never download or run game code.
- Windows: code review only; MinGW cross-compile as final wrap-up step (user). Done in C10.
- Hosts refuse only id's paks (user, during C7). A relay player (`NA_VNET`; in the browser always) is refused a file only when it comes from an id pak: (a) a pak whose SHA-256 is in the engine's list (`fs_id_hashes` in `src/common/filesystem.c`), or (b) a pak with an id name in an id game directory (baseq2/pak0-2, ctf/pak0, xatrix/pak0, rogue/pak0). Hashing is lazy (first download request from a relay player) and cached per pak. Third-party paks' files and loose files are sent; plain UDP is unchanged. What a host shares is the host's responsibility (`doc/browser-port/playing-online.md`). The hash table is marked for extension: xatrix and rogue hashes are added in C8; no hashes are invented (retail pak0, xatrix, rogue are name-only for now).
  Refinement (review of C7): `video/` and `music/` are never sent to relay players, and in the browser no loose file is (the page's loose files are the player's id data). The engine also knows the retail paks by their documented MD5.
  Refinement (review of C8b): in the browser the loose files of a mod the player added (a game directory of the data directory other than baseq2, ctf, xatrix, rogue) are sent, as a native host's are; program code and names another file system reads as other files (trailing dot, space or slash, `~`) never are.
